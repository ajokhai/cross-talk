import { CrossTalkError } from './sdk.js';

/**
 * Retry timing for every reconnect and retry loop in the clients: capped
 * exponential backoff with jitter. The first wait is about 1 s, each failure
 * doubles it, it never exceeds 60 s, and `reset()` (called once a connection
 * or poll has proved stable) starts again from the bottom. No loop retries
 * without waiting: a hub that keeps refusing, closing or answering at once
 * sees a few requests a minute from each client, not a storm.
 */
export const RETRY_INITIAL_MS = 1000;
export const RETRY_MAX_MS = 60_000;
/** A connection that stays up this long counts as stable, and resets the backoff. */
export const STABLE_AFTER_MS = 30_000;

export interface BackoffOptions {
  initialMs?: number;
  maxMs?: number;
  /** 0..1; defaults to Math.random. Injectable for tests. */
  random?: () => number;
}

export class Backoff {
  /** Failures since the last reset. */
  attempts = 0;
  private readonly initialMs: number;
  private readonly maxMs: number;
  private readonly random: () => number;

  constructor(options: BackoffOptions = {}) {
    this.initialMs = options.initialMs ?? RETRY_INITIAL_MS;
    this.maxMs = options.maxMs ?? RETRY_MAX_MS;
    this.random = options.random ?? Math.random;
  }

  /**
   * The wait before the next attempt, and counts this failure. "Equal jitter":
   * between half and all of the capped exponential step, so clients that
   * failed together don't come back together.
   */
  next(): number {
    const step = Math.min(this.maxMs, this.initialMs * 2 ** Math.min(this.attempts, 30));
    this.attempts++;
    return Math.round(step / 2 + this.random() * (step / 2));
  }

  reset(): void {
    this.attempts = 0;
  }
}

export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** How long the hub asked us to wait (HTTP 429 Retry-After), if it said. */
export function retryAfterMs(err: unknown): number | undefined {
  const details = err instanceof CrossTalkError ? (err.details as { retryAfterMs?: unknown } | undefined) : undefined;
  const ms = details?.retryAfterMs;
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.min(ms, 10 * RETRY_MAX_MS) : undefined;
}

/** The wait before retrying after `err`: the backoff step, or longer if the hub asked for longer. */
export function retryDelay(backoff: Backoff, err?: unknown): number {
  return Math.max(backoff.next(), retryAfterMs(err) ?? 0);
}

/**
 * Why retrying can't help, or undefined if it might: a missing or wrong token
 * (401), an origin or address the hub doesn't allow (403), a ban, an invite
 * that was revoked, or a protocol the hub doesn't speak. Expired sessions
 * (`not_registered`), rate limits and network errors are not permanent.
 */
export function permanentRefusal(err: unknown): string | undefined {
  if (!(err instanceof CrossTalkError)) return undefined;
  if (err.code === 'unauthorized') return `the hub refused this client: ${err.message}. Check CROSSTALK_AUTH_TOKEN and the hub URL; retrying won't help.`;
  if (err.code === 'forbidden') return `the hub won't let this agent in: ${err.message}`;
  if (err.code === 'bad_request' && /unsupported protocol/i.test(err.message)) return `${err.message}. Update CrossTalk (crosstalk update) or use a hub of the same version.`;
  return undefined;
}
