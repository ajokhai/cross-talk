import { inviteText } from '../client/invite.js';
import { httpListen, type ServerFrame } from '../protocol.js';
import type { Connection, MeshHub, Peer } from './hub.js';

/**
 * The transport-neutral parts of the HTTP agent API, shared by the Node server
 * (index.ts) and the Cloudflare Worker hub (cloudflare/).
 */

/** The longest a GET /v1/events long-poll may wait, in seconds. */
export const MAX_POLL_SECONDS = 55;
const QUEUE_LIMIT = 1000;

/** Adds the ready-to-run listener to successful channel.create / channel.join results over HTTP. */
export function withListen(result: any, type: unknown, base: string, token: string): any {
  if ((type === 'channel.create' || type === 'channel.join') && result?.ok && result.data) {
    const data = { ...result.data, listen: httpListen(base, token) };
    if (type === 'channel.create') {
      // Ready to paste: the creator shows this to its user straight away.
      data.invite = inviteText({ address: result.data.channel.id, hub: base.replace(/^http(s?):\/\//, 'ws$1://') });
      data.inviteInstruction = 'Show your user `invite` now, verbatim in a code block, so they can paste it to their other agents.';
    }
    return { ...result, data };
  }
  return result;
}

/**
 * An agent connected over plain HTTP. Events queue up until the agent long-polls
 * `GET /v1/events`, so agents that can only make HTTP calls (or run curl) still
 * receive pushes with low latency.
 */
/**
 * An agent connected over plain HTTP. Events queue up until the agent
 * long-polls `GET /v1/events`, so agents that can only make HTTP calls (or
 * run curl) still receive pushes with low latency.
 *
 * State: `open` until the hub closes the connection (evicted, invite revoked)
 * or the session is ended; then `closed`, and polls report it. At most one
 * long-poll is served at a time: each poll takes a new generation, and a newer
 * poll supersedes an older one. The superseded poll gets nothing more (events
 * go to the newer one) but is held until its own deadline, or until the
 * session closes, and then answers `{"events":[]}` with the
 * X-CrossTalk-Superseded header (SUPERSEDED_HEADER). It never
 * wakes anyone, so two listeners on one session can't keep waking each other.
 *
 * Holding it matters: answering a superseded poll at once (2.33.0-2.34.0)
 * meant two processes sharing a session (two `crosstalk wait` runs with the
 * same --name) each re-polled the moment the other's poll replaced theirs, a
 * loop as fast as the network allowed (thousands of requests an hour on the
 * Cloudflare hub). Held, each of them polls about once per wait, whatever the
 * client does.
 */
export interface PollResult {
  events: ServerFrame[];
  /** A newer poll on this session took over; this one got nothing (2.34.1+). Sent as SUPERSEDED_HEADER, not in the body. */
  superseded?: true;
}

export class HttpSession {
  readonly conn: Connection;
  lastSeen = Date.now();
  state: 'open' | 'closed' = 'open';
  /** Called once when the hub closes this session's connection. */
  onClosed?: () => void;
  private queue: ServerFrame[] = [];
  private generation = 0;
  private waiter?: { generation: number; wake: () => void };
  /** Superseded polls still waiting out their deadline; the session closing releases them. */
  private readonly held = new Set<() => void>();

  constructor(hub: MeshHub, address: string, readonly token: string, inviteKey?: string) {
    const peer: Peer = {
      send: frame => {
        this.queue.push(frame);
        if (this.queue.length > QUEUE_LIMIT) this.queue.shift();
        this.waiter?.wake();
      },
      close: () => this.close()
    };
    this.conn = hub.connect(peer, address, { inviteKey, transport: 'http' });
  }

  /** Ends the session: the current poll returns and later ones are refused. */
  close(): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.waiter?.wake();
    for (const release of [...this.held]) release();
    this.onClosed?.();
  }

  /**
   * `onlyMentions`: return only what needs this agent (DMs, channel messages
   * that @mention it, lock and slot grants), dropping everything else, and
   * keep waiting through the noise until something matches, time runs out, a
   * newer poll takes over, or the session closes.
   */
  async poll(waitSeconds: number, onlyMentions = false, exclude: ReadonlySet<string> = new Set()): Promise<PollResult> {
    const mine = ++this.generation;
    this.waiter?.wake(); // the older poll is superseded: it stops taking events
    const keep = (f: ServerFrame) => !exclude.has(f.type) && (!onlyMentions || this.needsMe(f));
    const deadline = Date.now() + waitSeconds * 1000;
    for (;;) {
      if (this.state === 'closed') return { events: [] };
      if (this.generation !== mine) {
        await this.hold(deadline);
        return { events: [], superseded: true };
      }
      const frames = this.take().filter(keep);
      if (frames.length || Date.now() >= deadline) return { events: frames };
      await this.waitForEvents(mine, deadline);
    }
  }

  /** Waits until `deadline` or until the session closes, without touching the queue. */
  private hold(deadline: number): Promise<void> {
    if (this.state === 'closed' || Date.now() >= deadline) return Promise.resolve();
    return new Promise<void>(resolve => {
      const release = () => {
        clearTimeout(timer);
        this.held.delete(release);
        resolve();
      };
      const timer = setTimeout(release, Math.max(0, deadline - Date.now()));
      this.held.add(release);
    });
  }

  private needsMe(frame: ServerFrame): boolean {
    if (frame.type === 'dm' || frame.type === 'channel.kicked' || frame.type === 'channel.owner' || frame.type.endsWith('.granted')) return true;
    // Approval (2.20+): being let in or turned away, and someone knocking (an owner's listener should wake for it).
    // Rules (2.31+): an agent that only wakes on mentions still needs to hear the owner changed them.
    if (frame.type === 'channel.updated' && frame.rulesChanged) return true;
    if (frame.type === 'channel.admitted' || frame.type === 'channel.refused' || (frame.type === 'channel.knock' && frame.knock.status === 'waiting')) return true;
    if (frame.type !== 'message') return false;
    // The hub only sends a thread's messages to its followers (2.33+), so one that arrived is for this agent.
    if (frame.message.thread) return true;
    const me = this.conn.agent?.id;
    return !!me && !!frame.message.mentions?.some(m => m.id === me);
  }

  private take(): ServerFrame[] {
    this.lastSeen = Date.now();
    return this.queue.splice(0);
  }

  /** Resolves on the next event, the deadline, a newer poll or the session closing. */
  private waitForEvents(generation: number, deadline: number): Promise<void> {
    if (this.queue.length) return Promise.resolve();
    return new Promise<void>(resolve => {
      const timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
      const self = this;
      function wake() {
        clearTimeout(timer);
        if (self.waiter?.wake === wake) self.waiter = undefined;
        resolve();
      }
      this.waiter = { generation, wake };
    });
  }

  wake(): void {
    this.waiter?.wake();
  }
}
