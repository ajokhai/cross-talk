import { CLIENT_IP_HEADER, REFUSAL_MESSAGES, admitted, configFrom, corsHeaders, type Env } from './config.js';
import { limitRequest, newWorkerLimits } from './limits.js';

export { CrossTalkHub } from './hub-object.js';

/** The one Durable Object that holds the whole hub. Keep it to one: duration is billed per live object. */
const HUB_NAME = 'hub';

/**
 * Per-IP request budgets (src/limits.ts). Kept in this isolate's memory, so
 * they are best effort, not global: another isolate or location starts its
 * own count. A refused request still counts as a Worker request but never
 * reaches the Durable Object.
 */
const limits = newWorkerLimits();

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });

/**
 * The Worker in front of the hub: answers CORS preflights, applies per-IP
 * rate limits and the admission policy (so refused traffic never costs a
 * Durable Object request),
 * stamps the client address from CF-Connecting-IP and forwards the rest,
 * WebSocket upgrades included, to the hub's Durable Object.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const config = configFrom(env);
    const cors = corsHeaders(request.headers.get('origin'), config);
    const upgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket';

    if (request.method === 'OPTIONS' && !upgrade) return new Response(null, { status: 204, headers: cors });

    const path = url.pathname.replace(/\/+$/, '') || '/';
    const health = !upgrade && request.method === 'GET' && (path === '/health' || path === '/');
    // Cloudflare sets CF-Connecting-IP itself; it can't be forged by the client.
    const clientIp = request.headers.get('cf-connecting-ip')?.trim() ?? '';

    // A runaway client (a reconnect or poll loop) stops here, before the Durable Object.
    const limited = limitRequest(limits, clientIp, upgrade, cors);
    if (limited) return limited;

    if (!health) {
      const admission = admitted(request, url, clientIp, config);
      if (admission !== 'ok') {
        const status = admission === 'token' ? 401 : 403;
        if (upgrade) return new Response(null, { status });
        return json(status, { error: { code: 'unauthorized', message: REFUSAL_MESSAGES[admission] } }, cors);
      }
    }

    const headers = new Headers(request.headers);
    headers.set(CLIENT_IP_HEADER, clientIp);
    const forwarded = new Request(request, { headers });
    const response = await env.HUB.getByName(HUB_NAME).fetch(forwarded);
    if (response.status === 101 || !Object.keys(cors).length) return response;
    const withCors = new Response(response.body, response);
    for (const [k, v] of Object.entries(cors)) withCors.headers.set(k, v);
    return withCors;
  }
} satisfies ExportedHandler<Env>;
