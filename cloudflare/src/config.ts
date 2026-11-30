import crypto from 'node:crypto';
import { SubnetGuard } from '../../src/server/subnet.js';
import type { CrossTalkHub } from './hub-object.js';

export interface Env {
  HUB: DurableObjectNamespace<CrossTalkHub>;
  /** Browser origins allowed without the token, comma-separated (the hosted cockpits). */
  CROSSTALK_ALLOWED_ORIGINS?: string;
  /** Shared secret every client must present (set with `wrangler secret put`). Empty: open hub. */
  CROSSTALK_AUTH_TOKEN?: string;
  /** The hub's public address (wss://…), put in wake payloads. */
  CROSSTALK_PUBLIC_URL?: string;
  /** Wake hooks: 'public' (default), 'any' or 'off'. */
  CROSSTALK_WEBHOOKS?: string;
  /** CIDR / preset allow-list, comma-separated (e.g. "10.0.0.0/8"). Empty: allow all. */
  CROSSTALK_ALLOWED_SUBNETS?: string;
}

/** Set by the Worker on every request it forwards; the Durable Object is only reachable through it. */
export const CLIENT_IP_HEADER = 'x-crosstalk-client-ip';

export interface HubConfig {
  token: string;
  origins: Set<string>;
  subnets: string[];
}

const list = (value: string | undefined): string[] => (value ?? '').split(',').map(v => v.trim()).filter(Boolean);

export function configFrom(env: Env): HubConfig {
  return {
    token: (env.CROSSTALK_AUTH_TOKEN ?? '').trim(),
    origins: new Set(list(env.CROSSTALK_ALLOWED_ORIGINS).map(o => o.replace(/\/+$/, ''))),
    subnets: list(env.CROSSTALK_ALLOWED_SUBNETS)
  };
}

const safeEqual = (a: string, b: string): boolean => {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
};

function presentedToken(request: Request, url: URL): string | undefined {
  const auth = request.headers.get('authorization');
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim();
  const header = request.headers.get('x-crosstalk-token');
  if (header !== null) return header.trim();
  return url.searchParams.get('token') ?? undefined;
}

/**
 * Non-browser clients such as Python's websocket-client send an Origin equal to
 * the hub URL. Safe to accept only on loopback (wrangler dev), as in the Node hub.
 */
function sameLoopbackOrigin(origin: string, request: Request): boolean {
  try {
    const o = new URL(origin);
    return o.host === request.headers.get('host') && SubnetGuard.isLoopbackHost(o.hostname.replace(/^\[|\]$/g, ''));
  } catch {
    return false;
  }
}

export type Admission = 'ok' | 'subnet' | 'token' | 'origin';

/**
 * The Node hub's admission policy (src/server/index.ts), minus the loopback
 * Host check, which only applies to a hub bound to 127.0.0.1:
 * - the client address must pass the subnet allow-list;
 * - if a token is configured it must be presented;
 * - a browser (any request with an Origin header) must be from an allowed
 *   origin, or present the token. Non-browser agents send no Origin.
 */
export function admitted(request: Request, url: URL, clientIp: string, config: HubConfig): Admission {
  if (!SubnetGuard.isAllowed(clientIp, config.subnets)) return 'subnet';
  const presented = presentedToken(request, url);
  const tokenOk = !!config.token && !!presented && safeEqual(presented, config.token);
  if (config.token && !tokenOk) return 'token';
  const origin = request.headers.get('origin');
  if (origin && !tokenOk && !config.origins.has(origin) && !sameLoopbackOrigin(origin, request)) return 'origin';
  return 'ok';
}

export const REFUSAL_MESSAGES: Record<Exclude<Admission, 'ok'>, string> = {
  token: 'Missing or invalid token',
  subnet: 'Address not allowed',
  origin: 'Origin not allowed'
};

/** CORS is only granted to allow-listed origins, or to any origin when a token is required. */
export function corsHeaders(origin: string | null, config: HubConfig): Record<string, string> {
  if (!origin || !(config.origins.has(origin) || config.token)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-CrossTalk-Token, X-CrossTalk-Session, Mcp-Session-Id, Mcp-Protocol-Version',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id'
  };
}
