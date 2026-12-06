import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { newGuest, prod } from './helpers';

export type Message = Record<string, unknown> & { t: string };

/** A test WebSocket client that records every message and can wait for one. */
export class WsClient {
  readonly messages: Message[] = [];
  private waiters: { match: (m: Message) => boolean; done: (m: Message) => void }[] = [];
  closed = false;
  closeCode = 0;

  constructor(readonly ws: WebSocket) {
    ws.accept();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data as string) as Message;
      this.messages.push(message);
      this.waiters = this.waiters.filter((w) => !(w.match(message) && (w.done(message), true)));
    });
    ws.addEventListener('close', (event) => {
      this.closed = true;
      this.closeCode = event.code;
    });
  }

  /** Resolves with the first message (already received or future) that matches. */
  next(match: (m: Message) => boolean, timeoutMs = 3000): Promise<Message> {
    const found = this.messages.find(match);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for a message')),
        timeoutMs,
      );
      this.waiters.push({
        match,
        done: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }

  of(type: string): Message[] {
    return this.messages.filter((m) => m.t === type);
  }

  send(data: unknown): void {
    this.ws.send(
      typeof data === 'string' || data instanceof ArrayBuffer ? data : JSON.stringify(data),
    );
  }

  close(): void {
    if (!this.closed) this.ws.close(1000, 'test done');
  }
}

export interface Player {
  cookie: string;
  name: string;
  client: WsClient;
  welcome: Message & { ch: number; you: string; players: { pid: string; name: string }[] };
}

const open: WsClient[] = [];

/** Connects an existing guest (cookie) to its zone's channel through the production Worker. */
export async function connect(cookie: string, name = ''): Promise<Player> {
  const response = await prod('/api/ws', { cookie, headers: { Upgrade: 'websocket' } });
  if (response.status !== 101 || !response.webSocket) {
    throw new Error(`ws: ${response.status} ${await response.text()}`);
  }
  const client = new WsClient(response.webSocket);
  open.push(client);
  const welcome = (await client.next((m) => m.t === 'welcome')) as Player['welcome'];
  return { cookie, name, client, welcome };
}

/** New guest moved to `zone`, connected. */
export async function join(zone = 'meadow'): Promise<Player> {
  const { cookie, state } = await newGuest();
  if (zone !== 'town') await prod('/api/zone', { cookie, body: { zone } });
  return connect(cookie, state.name);
}

export function channel(zone: string, n: number) {
  return env.CHANNEL.get(env.CHANNEL.idFromName(`${zone}:${n}`));
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Open sockets that a channel object itself counts (its source of truth for admission). */
export function openSockets(zone: string, n: number): Promise<number> {
  return runInDurableObject(
    channel(zone, n),
    (_instance, state) =>
      state.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN).length,
  );
}

/** Closes every client opened by connect() and waits until every channel has seen it. */
export async function closeAll(): Promise<void> {
  for (const client of open.splice(0)) client.close();
  const channels = [
    ...['town', 'meadow'].flatMap((zone) => [1, 2, 3].map((n) => [zone, n] as const)),
  ];
  for (let i = 0; i < 40; i++) {
    const counts = await Promise.all(channels.map(([zone, n]) => openSockets(zone, n)));
    if (counts.every((c) => c === 0)) return;
    await sleep(50);
  }
  throw new Error('channels still have open sockets after the test');
}
