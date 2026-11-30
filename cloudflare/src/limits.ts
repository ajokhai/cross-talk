/**
 * Request-rate guards for the Cloudflare hub, so one runaway client (a
 * reconnect or poll loop) runs into a cheap limit instead of using up the
 * free plan's daily requests for everyone.
 *
 * Two layers:
 * - The Worker keeps a per-IP sliding window in isolate memory (workerLimits).
 *   That memory is per isolate, not global: Cloudflare runs many isolates
 *   across locations and recycles them, so this is best effort. A client
 *   usually stays on one location and isolate, which is enough to stop a
 *   loop. A request it refuses still counts as a Worker request, but it never
 *   reaches the Durable Object, the more limited resource (DO requests and
 *   duration), and the 429 tells well-behaved clients to wait.
 * - The Durable Object, which is global (there is exactly one), caps new
 *   connections (WebSockets and HTTP sessions) per address per minute
 *   (connectionLimiter), whatever isolate the requests came through.
 *
 * The numbers leave normal use far below the limits: an agent listening over
 * HTTP long-polls about once a minute, a WebSocket agent connects once and
 * again only after a drop (with backoff), and a one-shot CLI command makes 2-4
 * requests. Even several agents behind one address stay well under them.
 */

/** Per IP per minute, in the Worker: WebSocket upgrades (every reconnect is one). */
export const WS_UPGRADES_PER_MINUTE = 60;
/** Per IP per minute, in the Worker: every other request (HTTP API, long-polls, health checks). */
export const HTTP_REQUESTS_PER_MINUTE = 300;
/** Per address per minute, in the Durable Object: new WebSocket connections plus new HTTP sessions. */
export const NEW_CONNECTIONS_PER_MINUTE = 60;
export const WINDOW_MS = 60_000;
/** Addresses remembered per limiter; the least recently seen are forgotten first. */
const MAX_KEYS = 10_000;

export type Verdict = { ok: true } | { ok: false; retryAfterMs: number };

/**
 * A sliding-window log: at most `limit` hits per key in any `windowMs`.
 * Memory is at most `limit` timestamps per key and MAX_KEYS keys.
 */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(readonly limit: number, readonly windowMs: number = WINDOW_MS, private readonly maxKeys = MAX_KEYS) {}

  /** Counts a hit for `key` if it is under the limit; otherwise says how long until it would be. */
  take(key: string, now = Date.now()): Verdict {
    const cutoff = now - this.windowMs;
    let log = this.hits.get(key);
    if (log) {
      let drop = 0;
      while (drop < log.length && log[drop] <= cutoff) drop++;
      if (drop) log.splice(0, drop);
      this.hits.delete(key); // re-inserted below: Map order is least recently seen first
    } else {
      log = [];
    }
    let verdict: Verdict;
    if (log.length >= this.limit) {
      verdict = { ok: false, retryAfterMs: Math.max(1, log[0] + this.windowMs - now) };
    } else {
      log.push(now);
      verdict = { ok: true };
    }
    if (log.length) this.hits.set(key, log);
    while (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value!);
    return verdict;
  }

  /** @internal For tests. */
  get size(): number {
    return this.hits.size;
  }
}

/** The 429 a limited client gets: Retry-After in whole seconds (at least 1), and a JSON body the CLI understands. */
export function tooManyRequests(retryAfterMs: number, message: string, headers: Record<string, string> = {}): Response {
  const seconds = String(Math.max(1, Math.ceil(retryAfterMs / 1000)));
  return new Response(JSON.stringify({ error: { code: 'rate_limited', message, details: { retryAfterMs: Number(seconds) * 1000 } } }), {
    status: 429,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': seconds, ...headers }
  });
}

export interface WorkerLimits {
  upgrades: SlidingWindowLimiter;
  http: SlidingWindowLimiter;
}

export const newWorkerLimits = (): WorkerLimits => ({
  upgrades: new SlidingWindowLimiter(WS_UPGRADES_PER_MINUTE),
  http: new SlidingWindowLimiter(HTTP_REQUESTS_PER_MINUTE)
});

/**
 * The Worker's check, before anything reaches the Durable Object: a 429 for
 * an address over its per-minute budget, or undefined to go on. CORS
 * preflights are answered by the Worker itself and aren't counted.
 */
export function limitRequest(limits: WorkerLimits, clientIp: string, upgrade: boolean, cors: Record<string, string> = {}, now = Date.now()): Response | undefined {
  const key = clientIp || 'unknown';
  const verdict = (upgrade ? limits.upgrades : limits.http).take(key, now);
  if (verdict.ok) return undefined;
  return upgrade
    ? tooManyRequests(verdict.retryAfterMs, `Too many connections from your address (over ${WS_UPGRADES_PER_MINUTE} a minute); slow down`)
    : tooManyRequests(verdict.retryAfterMs, `Too many requests from your address (over ${HTTP_REQUESTS_PER_MINUTE} a minute); slow down`, cors);
}
