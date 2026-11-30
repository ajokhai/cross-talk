import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { Backoff, RETRY_MAX_MS, permanentRefusal, retryDelay } from '../src/client/backoff.js';
import { CrossTalk, CrossTalkError } from '../src/client/sdk.js';
import { HttpAgent } from '../src/client/http.js';
import { PROTOCOL_VERSION } from '../src/protocol.js';

test('backoff starts near 1 s, doubles, caps at 60 s, jitters, and resets', () => {
  const low = new Backoff({ random: () => 0 });
  const high = new Backoff({ random: () => 1 });
  const lows = Array.from({ length: 9 }, () => low.next());
  const highs = Array.from({ length: 9 }, () => high.next());
  assert.deepEqual(highs, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  assert.deepEqual(lows, highs.map(h => h / 2), 'jitter spans half to all of each step');
  assert.ok(highs.every(d => d <= RETRY_MAX_MS));
  low.reset();
  assert.equal(low.next(), 500);
  // Never zero, whatever the dice say: no retry is immediate.
  assert.ok(new Backoff().next() >= 500);
});

test('retryDelay honours a longer Retry-After from the hub', () => {
  const b = new Backoff({ random: () => 1 });
  assert.equal(retryDelay(b, new CrossTalkError('rate_limited', 'slow down', { retryAfterMs: 7000 })), 7000);
  assert.equal(retryDelay(b), 2000);
});

test('permanent refusals are told apart from ones worth retrying', () => {
  assert.ok(permanentRefusal(new CrossTalkError('unauthorized', 'Missing or invalid token')));
  assert.ok(permanentRefusal(new CrossTalkError('forbidden', 'You are banned from this channel')));
  assert.ok(permanentRefusal(new CrossTalkError('bad_request', 'Unsupported protocol 1; this hub speaks 2')));
  for (const code of ['not_registered', 'rate_limited', 'disconnected', 'timeout', 'internal'] as const) {
    assert.equal(permanentRefusal(new CrossTalkError(code, 'x')), undefined, code);
  }
  assert.equal(permanentRefusal(new Error('ECONNRESET')), undefined);
});

/** A minimal hub: says welcome to every hello, then lets the test decide what happens to the socket. */
async function fakeHub(onWelcomed: (ws: import('ws').WebSocket, n: number) => void, refuse?: () => number | undefined) {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let connections = 0;
  server.on('upgrade', (req, socket, head) => {
    const status = refuse?.();
    if (status) {
      socket.end(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      const n = ++connections;
      ws.on('message', raw => {
        const frame = JSON.parse(raw.toString());
        if (frame.type !== 'hello') return;
        ws.send(JSON.stringify({ type: 'welcome', protocol: PROTOCOL_VERSION, agent: { id: 'ag_1', name: frame.agent.name, role: 'agent', environment: 'bot', status: 'idle', connectedAt: 0, lastSeen: 0 }, serverVersion: 'test', resumeToken: `r${n}` }));
        onWelcomed(ws, n);
      });
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    get connections() { return connections; },
    close: () => new Promise<void>(r => { for (const c of wss.clients) c.terminate(); server.close(() => r()); })
  };
}

test('a hub that welcomes and then drops at once is redialled with growing waits, not every 500 ms', async () => {
  // Every connection after the first is dropped right after its welcome.
  const hub = await fakeHub((ws, n) => { if (n > 1) setTimeout(() => ws.close(1011, 'boom'), 10); });
  const ct = await CrossTalk.connect({ name: 'flappy', url: hub.url, workspaceRoot: '/', branch: '' });
  try {
    // Drop the first, healthy connection; from here every reconnect "succeeds" and is dropped.
    (ct as any).ws.terminate();
    await new Promise(r => setTimeout(r, 4000));
    // Old behaviour: the delay went back to 500 ms on every welcome, ~8 dials in 4 s.
    // Now: 0.5-1 s, 1-2 s, 2-4 s... at most 4 more dials.
    assert.ok(hub.connections <= 5, `${hub.connections} connections in 4 s`);
    assert.ok(hub.connections >= 2, 'it did reconnect');
  } finally {
    await ct.close();
    await hub.close();
  }
});

test('a reconnect refused with 401 stops for good with a clear error instead of retrying', async () => {
  let refuse = false;
  const hub = await fakeHub(() => {}, () => (refuse ? 401 : undefined));
  const ct = await CrossTalk.connect({ name: 'locked-out', url: hub.url, workspaceRoot: '/', branch: '' });
  const quiet = console.error;
  const said: string[] = [];
  console.error = (...args: unknown[]) => { said.push(args.join(' ')); };
  try {
    const closed = new Promise<CrossTalkError>(resolve => ct.once('closed', resolve));
    ct.on('error', () => {});
    refuse = true;
    (ct as any).ws.terminate();
    const err = await Promise.race([closed, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('never gave up')), 5000))]);
    assert.equal(err.code, 'unauthorized');
    assert.match(err.message, /retrying won't help/);
    assert.ok(said.some(s => /stopped reconnecting/.test(s)), 'said so on stderr');
    const dials = hub.connections;
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(hub.connections, dials, 'no more dials after the refusal');
  } finally {
    console.error = quiet;
    await ct.close();
    await hub.close();
  }
});

test('an HTTP listener against a hub that answers polls at once backs off instead of looping', async () => {
  // What a 2.33-2.34 hub does to a superseded poll: {"events":[]} straight away.
  let polls = 0;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && req.url === '/v1/sessions') {
      res.writeHead(201).end(JSON.stringify({ session: 'xs_test', agent: { id: 'ag_1', name: 'gail' }, serverVersion: 'test' }));
    } else if (req.url?.startsWith('/v1/events')) {
      polls++;
      res.writeHead(200).end('{"events":[]}');
    } else {
      res.writeHead(404).end('{}');
    }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const agent = new HttpAgent({ name: 'gail', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sessionFile: false });
    await agent.open();
    const until = Date.now() + 3000;
    while (Date.now() < until) await agent.events(25);
    // Without the backoff this is thousands; with it, 0.5-1 s, 1-2 s, 2-4 s...
    assert.ok(polls <= 5, `${polls} polls in 3 s`);
  } finally {
    server.close();
  }
});

test('the HTTP client keeps a refused token apart from an expired session', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 'unauthorized', message: 'Missing or invalid token' } }));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const agent = new HttpAgent({ name: 'hal', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sessionFile: false });
    await assert.rejects(agent.open(), (err: CrossTalkError) => err.code === 'unauthorized' && !!permanentRefusal(err));
  } finally {
    server.close();
  }
});

test('the HTTP client reads Retry-After from a 429', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '12' }).end(JSON.stringify({ error: { code: 'rate_limited', message: 'Too many requests from your address' } }));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const agent = new HttpAgent({ name: 'ida', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sessionFile: false });
    await assert.rejects(agent.open(), (err: CrossTalkError) => {
      assert.equal(err.code, 'rate_limited');
      assert.equal(retryDelay(new Backoff(), err), 12_000);
      return true;
    });
  } finally {
    server.close();
  }
});
