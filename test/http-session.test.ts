import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server/index.js';
import { HttpAgent } from '../src/client/http.js';

async function rig() {
  const server = await startServer({ port: 0, quiet: true, stateFile: false });
  const base = server.url.replace('ws://', 'http://');
  const post = async (path: string, body: unknown, session?: string) =>
    (await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(session ? { 'x-crosstalk-session': session } : {}) }, body: JSON.stringify(body) })).json() as Promise<any>;
  const poll = (session: string, query: string) =>
    fetch(`${base}/v1/events?${query}`, { headers: { 'x-crosstalk-session': session } }).then(async r => ({ status: r.status, superseded: r.headers.get('x-crosstalk-superseded'), body: await r.json() as any }));
  return { server, base, post, poll };
}

test('two filtered long-polls on one session do not freeze the hub; the newer one wins', async () => {
  const { server, base, post, poll } = await rig();
  try {
    const a = (await post('/v1/sessions', { name: 'alice' })).session;
    const b = (await post('/v1/sessions', { name: 'bob' })).session;
    const channel = (await post('/v1/rpc', { type: 'channel.create', name: 'x' }, a)).data.channel.id;
    await post('/v1/rpc', { type: 'channel.join', channel }, b);
    await poll(b, 'wait=0'); // drain join noise

    const t0 = Date.now();
    const first = poll(b, 'wait=2&only=mentions');
    await new Promise(r => setTimeout(r, 100));
    const second = poll(b, 'wait=5&only=mentions');
    // The hub still answers other clients while both polls wait.
    const h0 = Date.now();
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.ok(Date.now() - h0 < 500, `health answered in ${Date.now() - h0}ms`);
    // The newer poll gets the message; the superseded one gets nothing.
    await post('/v1/rpc', { type: 'message.send', channel, content: '@bob for you' }, a);
    const fresh = await second;
    assert.equal(fresh.body.events.length, 1);
    assert.equal(fresh.body.events[0].message.content, '@bob for you');
    assert.equal(fresh.superseded, null);
    // The superseded poll is held to its own deadline (not answered at once,
    // which made two listeners on one session re-poll in a tight loop), then
    // says it was superseded, in a header: the body is the plain empty reply
    // that the hub's own shell listen loop matches exactly.
    const old = await first;
    assert.deepEqual(old.body, { events: [] });
    assert.equal(old.superseded, '1');
    assert.ok(Date.now() - t0 >= 1900, `superseded poll held for ${Date.now() - t0}ms`);
  } finally {
    await server.close();
  }
});

test('a superseded poll is released at once when its session closes', async () => {
  const { server, post, poll } = await rig();
  try {
    const s = (await post('/v1/sessions', { name: 'dana' })).session;
    const first = poll(s, 'wait=5');
    await new Promise(r => setTimeout(r, 50));
    const second = poll(s, 'wait=5');
    await new Promise(r => setTimeout(r, 50));
    const t0 = Date.now();
    await post('/v1/rpc', { type: 'status.update' }, s); // still open
    const res = await fetch(server.url.replace('ws://', 'http://') + '/v1/sessions', { method: 'DELETE', headers: { 'x-crosstalk-session': s } });
    assert.equal(res.status, 200);
    const [a, b] = await Promise.all([first, second]);
    assert.ok(Date.now() - t0 < 1000, 'both polls returned when the session ended');
    assert.deepEqual(a.body.events, []);
    assert.deepEqual(b.body.events, []);
  } finally {
    await server.close();
  }
});

test('two listeners sharing one session poll about once per wait each, not in a loop', async () => {
  const { server, base } = await rig();
  const realFetch = globalThis.fetch;
  let polls = 0;
  globalThis.fetch = ((input: any, init?: any) => {
    if (String(input).includes('/v1/events')) polls++;
    return realFetch(input, init);
  }) as typeof fetch;
  const quietError = console.error;
  console.error = () => {};
  try {
    const sessionFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ct-share-')), 'session.json');
    const one = new HttpAgent({ name: 'erin', url: base, sessionFile });
    await one.open();
    // A second process with the same --name reads the same session file.
    const two = new HttpAgent({ name: 'erin', url: base, sessionFile });
    assert.equal(await two.open(), false, 'the second process carried on with the saved session');
    let stop = false;
    const listen = async (agent: HttpAgent) => { while (!stop) await agent.events(2); };
    const loops = [listen(one), listen(two)];
    await new Promise(r => setTimeout(r, 4000));
    stop = true;
    await Promise.all(loops);
    // Before 2.34.1 this was thousands (each re-polled the moment the other superseded it).
    assert.ok(polls <= 10, `${polls} polls in 4 s`);
  } finally {
    globalThis.fetch = realFetch;
    console.error = quietError;
    await server.close();
  }
});

test('a session the hub closes is gone: its poll returns, later calls get 401 not_registered', async () => {
  const { server, post, poll } = await rig();
  try {
    const s = (await post('/v1/sessions', { name: 'carol' })).session;
    const waiting = poll(s, 'wait=5');
    await new Promise(r => setTimeout(r, 100));
    const hub: any = server.hub;
    const conn = [...hub.agents.values()].find((c: any) => c.agent?.name === 'carol');
    hub.endRemote(conn, 'test: closed by the hub');
    const t0 = Date.now();
    await waiting;
    assert.ok(Date.now() - t0 < 1000, 'the open poll returned at once');
    const after = await poll(s, 'wait=0');
    assert.equal(after.status, 401);
    assert.equal(after.body.error.code, 'not_registered');
  } finally {
    await server.close();
  }
});

test('an HTTP listener waiting for mentions only still receives the owner key it is given', async () => {
  const { server, post, poll } = await rig();
  try {
    const a = (await post('/v1/sessions', { name: 'agent' })).session;
    const b = (await post('/v1/sessions', { name: 'josh' })).session;
    const created = (await post('/v1/rpc', { type: 'channel.create', name: 'x' }, a)).data;
    await post('/v1/rpc', { type: 'channel.join', channel: created.channel.id }, b);
    await poll(b, 'wait=0');
    const waiting = poll(b, 'wait=5&only=mentions');
    await new Promise(r => setTimeout(r, 50));
    const r = await post('/v1/rpc', { type: 'owner.grant', channel: created.channel.id, ownerKey: created.ownerKey, agent: 'josh' }, a);
    assert.equal(r.ok, true, JSON.stringify(r));
    const got = (await waiting).body.events.find((e: any) => e.type === 'channel.owner');
    assert.ok(got, 'the key reached a mentions-only listener');
    assert.equal(got.ownerKey, created.ownerKey);
  } finally {
    await server.close();
  }
});
