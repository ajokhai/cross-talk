import { DurableObject } from 'cloudflare:workers';
import crypto from 'node:crypto';
import { HubFailure, MeshHub, SERVER_VERSION, type Connection, type HubState } from '../../src/server/hub.js';
import { HttpSession, MAX_POLL_SECONDS, withListen } from '../../src/server/http-session.js';
import { SubnetGuard } from '../../src/server/subnet.js';
import { DIALECT_V1 } from '../../src/dialect/dictionary.js';
import { PROTOCOL_VERSION, SUPERSEDED_HEADER, httpListen, type HelloFrame } from '../../src/protocol.js';
import { CHANGELOG_URL, compareVersions, installUrl } from '../../src/version.js';
import { CLIENT_IP_HEADER, type Env } from './config.js';
import { NEW_CONNECTIONS_PER_MINUTE, SlidingWindowLimiter, tooManyRequests } from './limits.js';

const MAX_BODY_BYTES = 256 * 1024;
const HELLO_TIMEOUT_MS = 10_000;
/** HTTP agent sessions are dropped after this long without a request or poll (as in the Node hub). */
const SESSION_TTL_MS = 10 * 60 * 1000;
/** How long agents restored from storage have to reconnect (as in the Node hub). */
const RESTORE_GRACE_MS = 5 * 60 * 1000;

/**
 * Persistence budget (Workers Free: 100,000 rows written per day). State is
 * checked every second and saved at most every 5 seconds, as 1 meta row plus
 * one row per 512K characters of JSON (usually 1): at most 17,280 saves and
 * ~35,000 rows a day even if the hub never stops changing.
 */
const SAVE_CHECK_MS = 1000;
const SAVE_MIN_INTERVAL_MS = 5000;
const CHUNK_CHARS = 512 * 1024;
const META_KEY = 'state:meta';
const chunkKey = (i: number) => `state:${i}`;
interface StateMeta { chunks: number; savedAt: number; hubVersion: string }

const log = (...args: unknown[]) => console.log('[crosstalk]', ...args);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });

/** Splits a string into pieces of at most `size` UTF-16 units without cutting a surrogate pair. */
function chunk(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + size, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    out.push(text.slice(i, end));
    i = end;
  }
  return out.length ? out : [''];
}

/** Close codes the Workers runtime accepts from a server: 1000, or 3000-4999. Anything else is sent as 1011/1000. */
function safeClose(ws: WebSocket, code?: number, reason?: string): void {
  const why = (reason ?? '').slice(0, 120);
  for (const c of [code, 1011, 1000]) {
    try {
      ws.close(c, why);
      return;
    } catch {
      // try the next code
    }
  }
}

/**
 * The whole CrossTalk hub in one Durable Object: the same MeshHub as the Node
 * server, behind the Worker's admission checks. WebSockets are accepted the
 * standard way (not hibernatable): the hub's sweeper, HTTP long-polls and its
 * in-memory per-connection state keep the object awake anyway, and one awake
 * object fits the free plan's duration allowance (see cloudflare/README.md).
 */
export class CrossTalkHub extends DurableObject<Env> {
  private readonly hub: MeshHub;
  private readonly sessions = new Map<string, HttpSession>();
  private savedRevision = -1;
  private lastSave = 0;
  private saving = false;
  private storedChunks = 0;
  /**
   * New connections (WebSockets and HTTP sessions) per address per minute.
   * Unlike the Worker's per-isolate counts this one is global: every request
   * reaches this one object.
   */
  private readonly newConnections = new SlidingWindowLimiter(NEW_CONNECTIONS_PER_MINUTE);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const webhooksEnv = env.CROSSTALK_WEBHOOKS?.trim();
    const webhooks = webhooksEnv === 'any' || webhooksEnv === 'off' || webhooksEnv === 'public' ? webhooksEnv : 'public';
    this.hub = new MeshHub({ webhooks, publicUrl: (env.CROSSTALK_PUBLIC_URL ?? '').trim() }).start();
    // Nothing is served until saved state is back, so no client can say hello first.
    void ctx.blockConcurrencyWhile(() => this.restore());
    setInterval(() => void this.persist(), SAVE_CHECK_MS);
    setInterval(() => this.reapSessions(), 30_000);
  }

  // --- Persistence -------------------------------------------------------------

  private async restore(): Promise<void> {
    try {
      const meta = await this.ctx.storage.get<StateMeta>(META_KEY);
      if (meta) {
        const keys = Array.from({ length: meta.chunks }, (_, i) => chunkKey(i));
        const parts = new Map<string, string>();
        for (let i = 0; i < keys.length; i += 128) {
          for (const [k, v] of await this.ctx.storage.get<string>(keys.slice(i, i + 128))) parts.set(k, v);
        }
        const state = JSON.parse(keys.map(k => parts.get(k) ?? '').join('')) as HubState;
        const restored = this.hub.restoreState(state, RESTORE_GRACE_MS);
        log(`restored ${restored.channels} channel(s), ${restored.agents} agent(s) and ${restored.locks} lock(s) from storage (saved ${new Date(meta.savedAt).toISOString()})`);
        if (!state.hubVersion || compareVersions(SERVER_VERSION, state.hubVersion) > 0) {
          const told = this.hub.announceUpdate(state.hubVersion, installUrl(SERVER_VERSION), CHANGELOG_URL);
          if (told) log(`announced the update to ${SERVER_VERSION} in ${told} channel(s)`);
        }
        this.storedChunks = meta.chunks;
      }
    } catch (err) {
      log(`ignoring saved state: ${(err as Error).message}`);
    }
    this.savedRevision = this.hub.revision;
  }

  /** Saves the hub's state when it changed, at most every SAVE_MIN_INTERVAL_MS. */
  private async persist(): Promise<void> {
    if (this.saving || this.hub.revision === this.savedRevision) return;
    const now = Date.now();
    if (now - this.lastSave < SAVE_MIN_INTERVAL_MS) return;
    this.saving = true;
    try {
      const revision = this.hub.revision;
      const parts = chunk(JSON.stringify(this.hub.exportState()), CHUNK_CHARS);
      const entries: Record<string, unknown> = {};
      parts.forEach((part, i) => { entries[chunkKey(i)] = part; });
      entries[META_KEY] = { chunks: parts.length, savedAt: now, hubVersion: SERVER_VERSION } satisfies StateMeta;
      // Issued without awaiting in between, so the storage layer commits them together.
      const keys = Object.keys(entries);
      const writes: Promise<unknown>[] = [];
      for (let i = 0; i < keys.length; i += 128) {
        writes.push(this.ctx.storage.put(Object.fromEntries(keys.slice(i, i + 128).map(k => [k, entries[k]]))));
      }
      const stale = Array.from({ length: Math.max(0, this.storedChunks - parts.length) }, (_, i) => chunkKey(parts.length + i));
      if (stale.length) writes.push(this.ctx.storage.delete(stale));
      await Promise.all(writes);
      this.storedChunks = parts.length;
      this.savedRevision = revision;
      this.lastSave = now;
    } catch (err) {
      log(`could not save state: ${(err as Error).message}`);
    } finally {
      this.saving = false;
    }
  }

  // --- HTTP agent sessions --------------------------------------------------------

  private reapSessions(): void {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const session of this.sessions.values()) if (session.lastSeen < cutoff) this.endSession(session);
  }

  private endSession(session: HttpSession): void {
    this.sessions.delete(session.token);
    this.hub.disconnect(session.conn);
    session.close();
  }

  private sessionFor(request: Request): HttpSession | undefined {
    const id = request.headers.get('x-crosstalk-session');
    const session = id ? this.sessions.get(id) : undefined;
    if (!session || session.state === 'closed') return undefined;
    session.lastSeen = Date.now();
    return session;
  }

  // --- Requests ----------------------------------------------------------------------

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // Set by the Worker from CF-Connecting-IP; nothing else can reach this object.
    const address = SubnetGuard.normalizeIp(request.headers.get(CLIENT_IP_HEADER) ?? '') || 'unknown';
    const upgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
    if (upgrade || (request.method === 'POST' && url.pathname.replace(/\/+$/, '') === '/v1/sessions')) {
      const verdict = this.newConnections.take(address);
      if (!verdict.ok) return tooManyRequests(verdict.retryAfterMs, `Too many new connections from your address (over ${NEW_CONNECTIONS_PER_MINUTE} a minute); slow down`);
    }
    if (upgrade) return this.acceptSocket(address);

    const path = url.pathname.replace(/\/+$/, '') || '/';
    const route = `${request.method} ${path}`;
    // The base the client reached the hub at, for listen commands and invites.
    const base = /^[\w.:[\]-]+$/.test(url.host) ? `${url.protocol}//${url.host}` : 'http://localhost';

    if (route === 'GET /health' || route === 'GET /') {
      return json(200, { ok: true, name: 'crosstalk', version: SERVER_VERSION, protocol: PROTOCOL_VERSION, ...this.hub.stats() });
    }

    try {
      if (path === '/mcp') {
        return json(404, { error: { code: 'not_found', message: 'Remote MCP is not served by this hub. Run crosstalk-mcp on your machine with CROSSTALK_URL set to this hub.' } });
      }

      // --- Read-only observer API ------------------------------------------
      if (route === 'GET /api/dialect') return json(200, DIALECT_V1);
      if (route === 'GET /api/channels') {
        const limit = Number(url.searchParams.get('limit')) || undefined;
        return json(200, this.hub.listChannels(undefined, 'public', limit, url.searchParams.get('cursor') ?? undefined));
      }
      const channelMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/?$/);
      if (request.method === 'GET' && channelMatch) {
        const snap = this.hub.snapshotByAddress(decodeURIComponent(channelMatch[1]), url.searchParams.get('since') ?? undefined);
        return snap ? json(200, snap) : json(404, { error: { code: 'not_found', message: 'No conversation at that address' } });
      }
      const receiptsMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/receipts\/?$/);
      if (request.method === 'GET' && receiptsMatch) {
        const receipts = this.hub.receiptsByAddress(decodeURIComponent(receiptsMatch[1]), Number(url.searchParams.get('limit')) || undefined);
        return receipts ? json(200, { receipts }) : json(404, { error: { code: 'not_found', message: 'No conversation at that address' } });
      }
      if (route === 'GET /api/locks/check') {
        const channel = url.searchParams.get('channel') ?? '';
        const file = url.searchParams.get('file') ?? '';
        if (!channel || !file) return json(400, { error: { code: 'bad_request', message: 'channel and file are required' } });
        const status = this.hub.checkLock(channel, file);
        return status ? json(200, status) : json(404, { error: { code: 'not_found', message: 'No conversation at that address' } });
      }

      // --- HTTP agent API -----------------------------------------------------
      if (route === 'POST /v1/sessions') {
        const body = await readJson(request);
        let session: HttpSession;
        try {
          session = new HttpSession(this.hub, address, `xs_${crypto.randomBytes(24).toString('base64url')}`);
          // The hub closing the connection (evicted, invite revoked) ends the session too.
          const ended = session;
          ended.onClosed = () => this.sessions.delete(ended.token);
        } catch (err) {
          if (err instanceof HubFailure) return json(429, { error: { code: err.code, message: err.message } });
          throw err;
        }
        // `resume`: the resumeToken from an earlier session, so an agent restored after a restart carries on as itself.
        const hello = { type: 'hello', protocol: PROTOCOL_VERSION, agent: body.agent ?? body, resume: typeof body.resume === 'string' ? body.resume : undefined } as HelloFrame;
        try {
          const welcome = this.hub.hello(session.conn, hello);
          this.sessions.set(session.token, session);
          return json(201, { session: session.token, resumeToken: welcome.resumeToken, resumed: welcome.resumed || undefined, agent: welcome.agent, protocol: PROTOCOL_VERSION, serverVersion: SERVER_VERSION, listen: httpListen(base, session.token) });
        } catch (err: any) {
          this.hub.disconnect(session.conn);
          return json(400, { error: { code: err.code ?? 'bad_request', message: err.message } });
        }
      }

      if (url.pathname.startsWith('/v1/')) {
        const session = this.sessionFor(request);
        if (!session) return json(401, { error: { code: 'not_registered', message: 'Missing or expired X-CrossTalk-Session; POST /v1/sessions first' } });
        if (route === 'DELETE /v1/sessions') {
          this.endSession(session);
          return json(200, { ok: true });
        }
        if (route === 'POST /v1/rpc') {
          const body = await readJson(request);
          const frame = { ...body, id: typeof body.id === 'string' ? body.id : crypto.randomUUID() };
          const result = await this.hub.request(session.conn, frame);
          return json(result.type === 'result' && !result.ok ? 400 : 200, withListen(result, body.type, base, session.token));
        }
        if (route === 'GET /v1/events') {
          const wait = Math.max(0, Math.min(Number(url.searchParams.get('wait') ?? 0) || 0, MAX_POLL_SECONDS));
          // A process blocked here is listening; when it returns, it has the events.
          const exclude = new Set((url.searchParams.get('exclude') ?? '').split(',').map(t => t.trim()).filter(Boolean));
          this.hub.pollStarted(session.conn);
          const { events, superseded } = await session.poll(wait, url.searchParams.get('only') === 'mentions', exclude).finally(() => this.hub.pollEnded(session.conn));
          const reply = json(200, { events });
          if (superseded) reply.headers.set(SUPERSEDED_HEADER, '1');
          return reply;
        }
      }

      return json(404, { error: { code: 'not_found', message: `No route for ${route}` } });
    } catch (err: any) {
      return json(400, { error: { code: 'bad_request', message: err?.message ?? String(err) } });
    }
  }

  // --- WebSocket transport ---------------------------------------------------------

  private acceptSocket(address: string): Response {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    let conn: Connection;
    try {
      conn = this.hub.connect({
        send: frame => {
          if (server.readyState === WebSocket.OPEN) server.send(JSON.stringify(frame));
        },
        close: (code, reason) => safeClose(server, code, reason)
      }, address);
    } catch (err) {
      safeClose(server, 1013, err instanceof HubFailure ? err.message : 'Hub unavailable');
      return new Response(null, { status: 101, webSocket: client });
    }

    const helloTimer = setTimeout(() => {
      if (!conn.agent) safeClose(server, 4408, 'hello timeout');
    }, HELLO_TIMEOUT_MS);

    // Process frames in order, even though requests are async.
    let chain = Promise.resolve();
    server.addEventListener('message', event => {
      if (typeof event.data !== 'string') {
        conn.peer.send({ type: 'error', error: { code: 'bad_request', message: 'Binary frames are not supported' } });
        return;
      }
      if (event.data.length > MAX_BODY_BYTES) return safeClose(server, 1009, 'Frame too large');
      const raw = event.data;
      chain = chain.then(() => this.hub.receive(conn, raw)).catch(err => console.error('[crosstalk]', err));
    });

    let ended = false;
    const end = (code: number) => {
      if (ended) return;
      ended = true;
      clearTimeout(helloTimer);
      // 1000 is a deliberate close (CrossTalk.close()); anything else may be a
      // network blip, so the agent stays present for the grace period.
      if (code === 1000) this.hub.disconnect(conn);
      else this.hub.drop(conn);
    };
    server.addEventListener('close', event => {
      end(event.code);
      safeClose(server, event.code, event.reason); // completes the closing handshake
    });
    server.addEventListener('error', () => end(1006));

    return new Response(null, { status: 101, webSocket: client });
  }
}

/** The body as a JSON object; refuses anything over MAX_BODY_BYTES (as the Node hub does). */
async function readJson(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY_BYTES) throw new Error('Request body too large');
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) throw new Error('Request body too large');
  try {
    const parsed = text ? JSON.parse(text) : {};
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw new Error('Body must be a JSON object');
  }
}
