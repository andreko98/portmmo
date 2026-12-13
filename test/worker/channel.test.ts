// Channels and emotes (brief items 7 and 8, A1). The worker test config sets CHANNEL_CAP=2.
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it } from 'vitest';
import { MESSAGE_BURST, type ZoneChannel } from '../../src/worker/channel';
import { newGuest, ORIGIN, prod, TestClock } from './helpers';
import { channel, closeAll, connect, join, openSockets, sleep, WsClient, type Player } from './ws';

afterEach(closeAll);

const names = (p: Player) => p.welcome.players.map((x) => x.name).sort();

describe('channel admission (cap 2)', () => {
  it('third client lands in channel 2; channel 1 sees each other and not channel 2', async () => {
    const a = await join();
    const b = await join();
    const c = await join();
    expect([a.welcome.ch, b.welcome.ch, c.welcome.ch]).toEqual([1, 1, 2]);
    expect(names(b)).toEqual([a.name, b.name].sort());
    expect(names(c)).toEqual([c.name]);
    expect(await a.client.next((m) => m.t === 'join')).toMatchObject({ p: { name: b.name } });

    a.client.send({ t: 'emote', id: 'wave' });
    const seen = await b.client.next((m) => m.t === 'emote');
    expect(seen).toEqual({ t: 'emote', from: a.welcome.you, id: 'wave' });
    await sleep(200);
    expect(c.client.of('emote')).toEqual([]);
    expect(c.client.of('join')).toEqual([]);
    expect(a.client.of('join').map((m) => (m['p'] as { name: string }).name)).toEqual([b.name]);
  });

  it('leaving updates presence and frees the place for the next join', async () => {
    const a = await join();
    const b = await join();
    b.client.close();
    expect(await a.client.next((m) => m.t === 'leave')).toEqual({ t: 'leave', pid: b.welcome.you });
    const d = await join();
    expect(d.welcome.ch).toBe(1);
    expect(names(d)).toEqual([a.name, d.name].sort());
  });

  it('concurrent joins for the last place: exactly one gets it, nobody exceeds the cap', async () => {
    await join(); // channel 1 now has one free place
    const racers = await Promise.all([join(), join(), join()]);
    const channels = racers.map((p) => p.welcome.ch).sort();
    expect(channels).toEqual([1, 2, 2]);
    expect(await openSockets('meadow', 1)).toBe(2);
    expect(await openSockets('meadow', 2)).toBe(2);
  });

  it('zones never share a channel', async () => {
    const meadow = await join('meadow');
    const town = await join('town');
    expect(town.welcome).toMatchObject({ zone: 'town', ch: 1 });
    expect(names(town)).toEqual([town.name]);
    await sleep(100);
    expect(meadow.client.of('join')).toEqual([]);
  });

  it('an interrupted join (client gone at once) converges: no ghost, place freed', async () => {
    const a = await join();
    const ghost = await join();
    ghost.client.close();
    await a.client.next((m) => m.t === 'leave');
    const b = await join();
    expect(b.welcome.ch).toBe(1);
    expect(names(b)).toEqual([a.name, b.name].sort());
    expect(await openSockets('meadow', 1)).toBe(2);
  });

  it('the same character reconnecting replaces its old socket instead of taking a second place', async () => {
    const a = await join();
    const again = await connect(a.cookie, a.name);
    expect(again.welcome.ch).toBe(1);
    expect(names(again)).toEqual([a.name]);
    // The public id is stable per character (others can match a returning player), and it is not
    // a piece of the secret guest id.
    expect(again.welcome.you).toBe(a.welcome.you);
    expect(a.cookie.split('.')[2]).not.toContain(a.welcome.you);
    await sleep(100);
    expect(a.client.closed).toBe(true);
    expect(a.client.closeCode).toBe(4001);
    expect(await openSockets('meadow', 1)).toBe(1);
  });
});

describe('hibernation and eviction', () => {
  it('after a forced eviction, presence is rebuilt from the sockets and emotes still flow', async () => {
    const a = await join();
    const b = await join();
    a.client.send({ t: 'emote', id: 'smile' });
    await b.client.next((m) => m.t === 'emote');
    await evictDurableObject(channel('meadow', 1)); // in-memory state dropped, sockets kept

    a.client.send({ t: 'emote', id: 'smile' });
    expect(await a.client.next((m) => m.t === 'error')).toMatchObject({ code: 'rate_limited' });
    b.client.send({ t: 'emote', id: 'heart' });
    expect(await a.client.next((m) => m.t === 'emote' && m['id'] === 'heart')).toMatchObject({
      from: b.welcome.you,
    });
    b.client.close();
    expect(await a.client.next((m) => m.t === 'leave')).toEqual({ t: 'leave', pid: b.welcome.you });
    const c = await join();
    expect(c.welcome.ch).toBe(1);
    expect(names(c)).toEqual([a.name, c.name].sort());
  });
});

describe('emotes', () => {
  it('rejects unknown ids and free text, and broadcasts none of it', async () => {
    const a = await join();
    const b = await join();
    const bad: [unknown, string][] = [
      ['hello everyone', 'bad_message'],
      [{ t: 'emote', id: 'dance' }, 'bad_emote'],
      [{ t: 'emote', id: 'wave', text: 'hi' }, 'bad_emote'],
      [{ t: 'chat', id: 'wave' }, 'bad_emote'],
      [{ t: 'emote', id: 'x'.repeat(70) }, 'bad_message'],
      [new TextEncoder().encode('{"t":"emote","id":"wave"}').buffer, 'bad_message'],
    ];
    for (const [message, code] of bad) {
      const before = a.client.of('error').length;
      a.client.send(message);
      await a.client.next((m) => m.t === 'error' && a.client.of('error').length > before);
      expect(a.client.of('error').at(-1), JSON.stringify(message)).toMatchObject({ code });
    }
    await sleep(100);
    expect(b.client.of('emote')).toEqual([]);
  });

  it('allows one emote per 3 s per player', async () => {
    const a = await join();
    const b = await join();
    a.client.send({ t: 'emote', id: 'wave' });
    a.client.send({ t: 'emote', id: 'laugh' });
    const error = await a.client.next((m) => m.t === 'error');
    expect(error).toMatchObject({ code: 'rate_limited' });
    expect(error['retryAfterMs']).toBeGreaterThan(2000);
    await sleep(100);
    expect(b.client.of('emote').map((m) => m['id'])).toEqual(['wave']);
    await sleep(3000);
    a.client.send({ t: 'emote', id: 'laugh' });
    expect(await b.client.next((m) => m.t === 'emote' && m['id'] === 'laugh')).toBeTruthy();
  }, 10_000);

  it('the rate limit survives a reconnect, also after the channel object was evicted', async () => {
    const a = await join();
    a.client.send({ t: 'emote', id: 'wave' });
    await a.client.next((m) => m.t === 'emote');
    a.client.close();
    await sleep(100);
    await evictDurableObject(channel('meadow', 1));
    const back = await connect(a.cookie, a.name);
    back.client.send({ t: 'emote', id: 'wave' });
    expect(await back.client.next((m) => m.t === 'error')).toMatchObject({ code: 'rate_limited' });
  });

  it('the emote path writes nothing to D1 or to the channel object storage', async () => {
    // Town has seen no emotes in this file, so its object storage must start (and stay) empty.
    const a = await join('town');
    const b = await join('town');
    const d1 = () =>
      env.DB.batch([
        env.DB.prepare('SELECT * FROM characters ORDER BY id'),
        env.DB.prepare('SELECT * FROM guest_quota ORDER BY bucket'),
      ]);
    const objectStorage = () =>
      runInDurableObject(channel('town', a.welcome.ch), async (_instance, state) => ({
        tables: state.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
          .toArray(),
        size: state.storage.sql.databaseSize,
        kv: [...(await state.storage.list())],
        alarm: await state.storage.getAlarm(),
      }));
    expect(b.welcome.ch).toBe(a.welcome.ch);
    const beforeD1 = (await d1()).map((r) => r.results);
    const beforeObject = await objectStorage();
    expect(beforeObject.tables).toEqual([]);

    a.client.send({ t: 'emote', id: 'thanks' });
    a.client.send({ t: 'emote', id: 'thanks' }); // rate limited
    a.client.send({ t: 'emote', id: 'nope' }); // unknown
    a.client.send('free text'); // rejected
    b.client.send({ t: 'emote', id: 'good_hunt' });
    await a.client.next((m) => m.t === 'emote' && m['id'] === 'good_hunt');
    await sleep(100);

    expect((await d1()).map((r) => r.results)).toEqual(beforeD1);
    const afterObject = await objectStorage();
    expect(afterObject).toEqual(beforeObject);
    expect(afterObject.alarm).toBeNull();
    expect(afterObject.kv).toEqual([]);
  });
});

// Last in the file: these leave emote rows in channel storage, which the test above must not see.
describe('zone change', () => {
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 40 && !condition(); i++) await sleep(50);
    return condition();
  };
  // These moves leave a hunting zone right after entering it: confirmed (P4 would_forfeit rule).
  const moveTo = (p: Player, zone: string) =>
    prod('/api/zone', { cookie: p.cookie, body: { zone, forfeit: true } });

  it('the old channel drops the player at once: others see it leave, later joins see no ghost', async () => {
    const a = await join('meadow');
    const b = await join('meadow');
    expect(b.welcome.ch).toBe(a.welcome.ch);
    expect((await moveTo(a, 'town')).status).toBe(200);
    expect(await b.client.next((m) => m.t === 'leave')).toEqual({ t: 'leave', pid: a.welcome.you });
    expect(await until(() => a.client.closed)).toBe(true);
    expect(a.client.closeCode).toBe(4002);
    expect(await openSockets('meadow', a.welcome.ch)).toBe(1);
    const c = await join('meadow');
    expect(c.welcome.ch).toBe(a.welcome.ch);
    expect(names(c)).toEqual([b.name, c.name].sort());
    expect((await connect(a.cookie, a.name)).welcome).toMatchObject({ zone: 'town' });
  });

  it('the old channel drops the player also after that channel object was evicted', async () => {
    const a = await join('meadow');
    const b = await join('meadow');
    await evictDurableObject(channel('meadow', a.welcome.ch));
    expect((await moveTo(a, 'town')).status).toBe(200);
    expect(await b.client.next((m) => m.t === 'leave')).toEqual({ t: 'leave', pid: a.welcome.you });
    expect(await until(() => a.client.closed)).toBe(true);
    expect(await openSockets('meadow', a.welcome.ch)).toBe(1);
  });
});

// Cost of a zone change (P0): the zone change drops the old channel and forgets it, so the next join
// does not drop it a second time. Counted with the usage counters the test clock reports.
describe('zone change cost', () => {
  type Usage = { d1RowsRead: number; d1RowsWritten: number; doRequests: number };
  const zoneChange = async (clock: TestClock, cookie: string, zone: string) => {
    const response = await clock.fetch('/api/zone', { cookie, body: { zone, forfeit: true } });
    expect(response.status).toBe(200);
    return JSON.parse(response.headers.get('x-portmmo-usage')!) as Usage;
  };
  const clockJoin = async (clock: TestClock, cookie: string) => {
    const response = await clock.fetch('/api/ws', { cookie, headers: { Upgrade: 'websocket' } });
    expect(response.status).toBe(101);
    const client = new WsClient(response.webSocket!);
    const welcome = await client.next((m) => m.t === 'welcome');
    return { client, usage: welcome['usage'] as Usage };
  };
  const storedChannel = async (cookie: string) =>
    (await env.DB.prepare('SELECT channel FROM characters WHERE id = ?')
      .bind(cookie.split('.')[2])
      .first<{ channel: string | null }>())!.channel;

  it('a zone change and the next join cost 2 Durable Object requests, not 3', async () => {
    const clock = new TestClock();
    const { cookie } = await newGuest(clock.fetch);
    await zoneChange(clock, cookie, 'meadow');
    const first = await clockJoin(clock, cookie);
    expect(await storedChannel(cookie)).toBe('meadow:1');

    const moved = await zoneChange(clock, cookie, 'town');
    const cleared = await storedChannel(cookie);
    const second = await clockJoin(clock, cookie);
    console.log(`zone-change-cost ${JSON.stringify({ moved, join: second.usage })}`);
    // Zone change: the drop and the save. Join: the join only, no second drop.
    expect({ zoneChange: moved.doRequests, join: second.usage.doRequests }).toEqual({
      zoneChange: 1,
      join: 1,
    });
    expect(moved.d1RowsWritten).toBe(1); // no extra write: cleared in the zone change's UPDATE
    expect(cleared).toBeNull();
    first.client.close();
    second.client.close();
  });

  it('right after an emote, the record stays so the next join carries the emote time', async () => {
    const clock = new TestClock();
    const { cookie } = await newGuest(clock.fetch);
    await zoneChange(clock, cookie, 'meadow');
    const first = await clockJoin(clock, cookie);
    first.client.send({ t: 'emote', id: 'wave' });
    await first.client.next((m) => m.t === 'emote');
    const moved = await zoneChange(clock, cookie, 'town');
    expect(moved).toMatchObject({ doRequests: 1, d1RowsWritten: 2 }); // the save and the restore
    expect(await storedChannel(cookie)).toBe('meadow:1');
    const second = await clockJoin(clock, cookie);
    expect(second.usage).toMatchObject({ doRequests: 2 }); // drop (carries the time) + join
    second.client.send({ t: 'emote', id: 'wave' });
    expect(await second.client.next((m) => m.t === 'error' || m.t === 'emote')).toMatchObject({
      t: 'error',
      code: 'rate_limited',
    });
    first.client.close();
    second.client.close();
  });

  it('when the drop fails, the channel stays recorded and the next join drops it again', async () => {
    const clock = new TestClock();
    const { cookie } = await newGuest(clock.fetch);
    await zoneChange(clock, cookie, 'meadow');
    const first = await clockJoin(clock, cookie);
    let original: unknown;
    await runInDurableObject(channel('meadow', 1), (instance) => {
      const proto = Object.getPrototypeOf(instance) as { drop: unknown };
      original = proto.drop;
      proto.drop = () => {
        throw new Error('injected drop failure');
      };
    });
    try {
      await zoneChange(clock, cookie, 'town');
      expect(await storedChannel(cookie)).toBe('meadow:1');
      const second = await clockJoin(clock, cookie); // the lobby's drop fails too; the join works
      expect(second.usage).toMatchObject({ doRequests: 2 });
      expect(await storedChannel(cookie)).toBe('town:1');
      second.client.close();
    } finally {
      await runInDurableObject(channel('meadow', 1), (instance) => {
        (Object.getPrototypeOf(instance) as { drop: unknown }).drop = original;
      });
    }
    first.client.close();
  });
});

// Also last: the emote rows these leave behind are what they test.
describe('emote limit per player across channels', () => {
  const emoted = async (p: Player) => {
    p.client.send({ t: 'emote', id: 'wave' });
    await p.client.next((m) => m.t === 'emote');
  };
  const limited = async (p: Player) => {
    p.client.send({ t: 'emote', id: 'wave' });
    return p.client.next((m) => m.t === 'error' || m.t === 'emote');
  };
  const moveTo = (p: Player, zone: string) =>
    prod('/api/zone', { cookie: p.cookie, body: { zone, forfeit: true } });

  it('holds across a zone change', async () => {
    const a = await join('meadow');
    await emoted(a);
    expect((await moveTo(a, 'town')).status).toBe(200);
    const moved = await connect(a.cookie, a.name);
    expect(moved.welcome).toMatchObject({ zone: 'town' });
    expect(await limited(moved)).toMatchObject({ t: 'error', code: 'rate_limited' });
  });

  it('holds across a zone change after the old channel object was evicted', async () => {
    const a = await join('meadow');
    await emoted(a);
    await evictDurableObject(channel('meadow', a.welcome.ch));
    expect((await moveTo(a, 'town')).status).toBe(200);
    const moved = await connect(a.cookie, a.name);
    expect(await limited(moved)).toMatchObject({ t: 'error', code: 'rate_limited' });
  });

  it('holds when a reconnect lands in another channel of the same zone (old one evicted)', async () => {
    const a = await join('meadow');
    const b = await join('meadow');
    expect(b.welcome.ch).toBe(a.welcome.ch);
    await emoted(a);
    a.client.close();
    await b.client.next((m) => m.t === 'leave');
    await evictDurableObject(channel('meadow', a.welcome.ch));
    const c = await join('meadow'); // takes the free place: a's old channel is full again
    expect(c.welcome.ch).toBe(a.welcome.ch);
    const back = await connect(a.cookie, a.name);
    expect(back.welcome.ch).not.toBe(a.welcome.ch);
    expect(await limited(back)).toMatchObject({ t: 'error', code: 'rate_limited' });
  });
});

// Fault injection, test only: drop() of every channel object throws until restored.
describe('old channel failing during a zone change', () => {
  const breakDrop = async (zone: string, n: number) => {
    let original: unknown;
    await runInDurableObject(channel(zone, n), (instance) => {
      const proto = Object.getPrototypeOf(instance) as { drop: unknown };
      original = proto.drop;
      proto.drop = () => {
        throw new Error('injected drop failure');
      };
    });
    return () =>
      runInDurableObject(channel(zone, n), (instance) => {
        (Object.getPrototypeOf(instance) as { drop: unknown }).drop = original;
      });
  };

  it('the join into the new zone still works, and the ghost clears when the old socket closes', async () => {
    const a = await join('meadow');
    const b = await join('meadow');
    expect(b.welcome.ch).toBe(a.welcome.ch);
    const restore = await breakDrop('meadow', a.welcome.ch);
    try {
      expect(
        (await prod('/api/zone', { cookie: a.cookie, body: { zone: 'town', forfeit: true } }))
          .status,
      ).toBe(200);
      const moved = await connect(a.cookie, a.name);
      expect(moved.welcome).toMatchObject({ zone: 'town' });
      // The old channel could not report the last emote time, so the limit assumes one just now.
      moved.client.send({ t: 'emote', id: 'wave' });
      expect(await moved.client.next((m) => m.t === 'error' || m.t === 'emote')).toMatchObject({
        t: 'error',
        code: 'rate_limited',
      });
      expect(b.client.of('leave')).toEqual([]); // still a ghost: the failed drop removed nothing
      a.client.close(); // the old tab closes its socket when it reconnects
      expect(await b.client.next((m) => m.t === 'leave')).toEqual({
        t: 'leave',
        pid: a.welcome.you,
      });
    } finally {
      await restore();
    }
  });
});

// Message flood (fix round 2, G1): after a short burst over the 1-per-3 s rate the channel closes the
// socket with 4003, the character cannot join any channel for a while (D1 blocked_until), and the
// channel object resets, so nothing more from that socket is delivered.
describe('message flood', () => {
  const guestId = (p: Player) => p.cookie.split('.')[2]!;
  const blockedUntil = async (p: Player) =>
    (await env.DB.prepare('SELECT blocked_until AS t FROM characters WHERE id = ?')
      .bind(guestId(p))
      .first<{ t: number }>())!.t;
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 40 && !condition(); i++) await sleep(50);
    return condition();
  };

  it('closes a flooding socket with 4003 after the burst; the others see it leave', async () => {
    const a = await join('meadow');
    const b = await join('meadow');
    const started = Date.now();
    for (let i = 0; i < 50; i++) a.client.send({ t: 'emote', id: 'wave' });
    expect(await until(() => a.client.closed)).toBe(true);
    expect(a.client.closeCode).toBe(4003);
    expect(await b.client.next((m) => m.t === 'leave')).toEqual({ t: 'leave', pid: a.welcome.you });
    // Answered before the cut: 1 accepted emote + 5 refused (a burst of 6 messages).
    expect(a.client.of('emote').length + a.client.of('error').length).toBe(6);
    expect(b.client.of('emote').filter((m) => m['from'] === a.welcome.you)).toHaveLength(1);
    const until5min = (await blockedUntil(a)) - started;
    expect(until5min).toBeGreaterThanOrEqual(5 * 60_000);
    expect(until5min).toBeLessThan(5 * 60_000 + 5_000);
  });

  it('the block holds across reconnects and zone changes and costs no channel request', async () => {
    const a = await join('meadow');
    for (let i = 0; i < 50; i++) a.client.send({ t: 'emote', id: 'wave' });
    expect(await until(() => a.client.closeCode === 4003)).toBe(true);
    await expect(connect(a.cookie, a.name)).rejects.toThrow(/ws: 429 .*"error":"blocked"/);
    expect(
      (await prod('/api/zone', { cookie: a.cookie, body: { zone: 'town', forfeit: true } })).status,
    ).toBe(200);
    const clock = new TestClock();
    const refused = await clock.fetch('/api/ws', {
      cookie: a.cookie,
      headers: { Upgrade: 'websocket' },
    });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(290);
    expect(JSON.parse(refused.headers.get('x-portmmo-usage')!)).toMatchObject({
      d1RowsWritten: 0,
      doRequests: 0,
    });
    await env.DB.prepare('UPDATE characters SET blocked_until = 0 WHERE id = ?')
      .bind(guestId(a))
      .run(); // the block has run out
    expect((await connect(a.cookie, a.name)).welcome).toMatchObject({ zone: 'town' });
  });

  /** Counts the channel handler's calls while `run` floods it (prototype patch, test only). */
  const countHandled = async (zone: string, n: number, run: () => Promise<void>) => {
    let handled = 0;
    type Proto = { webSocketMessage: (...args: unknown[]) => unknown; restore?: () => void };
    await runInDurableObject(channel(zone, n), (instance) => {
      const proto = Object.getPrototypeOf(instance) as Proto;
      const original = proto.webSocketMessage;
      proto.webSocketMessage = function (this: unknown, ...args: unknown[]) {
        handled++;
        return original.apply(this, args);
      };
      proto.restore = () => (proto.webSocketMessage = original);
    });
    try {
      await run();
      await sleep(500);
    } finally {
      await runInDurableObject(channel(zone, n), (instance) =>
        (Object.getPrototypeOf(instance) as Proto).restore!(),
      );
    }
    return handled;
  };

  it('messages queued before the cut are dropped by the reset, not delivered', async () => {
    const a = await join('meadow');
    const b = await join('meadow');
    const handled = await countHandled('meadow', a.welcome.ch, async () => {
      for (let i = 0; i < 3000; i++) a.client.send({ t: 'emote', id: 'wave' });
      expect(await until(() => a.client.closed)).toBe(true);
    });
    console.log(`flood-queued ${JSON.stringify({ sent: 3000, handled })}`);
    expect(handled).toBeLessThan(50); // without the reset: 3000 of 3000 (measured)
    expect(a.client.of('emote').length + a.client.of('error').length).toBeLessThanOrEqual(6);
    expect(b.client.of('emote').length).toBeLessThanOrEqual(1);
  });

  it('the other players get 4004 (channel reset) and join again at once with the same pid', async () => {
    const a = await join('meadow');
    const b = await join('meadow');
    for (let i = 0; i < 50; i++) a.client.send({ t: 'emote', id: 'wave' });
    expect(await until(() => b.client.closed)).toBe(true);
    // A distinct code tells the client that the server reset the channel: rejoin quietly.
    expect({ flooder: a.client.closeCode, other: b.client.closeCode }).toEqual({
      flooder: 4003,
      other: 4004,
    });
    // The rejoin costs what any join costs: 1 Worker request, 1 channel request, 1 D1 row read and
    // no write. The welcome's usage is taken before the lobby records the channel, so a trigger
    // counts the writes.
    await env.DB.prepare('CREATE TABLE rejoin_writes (n INTEGER)').run();
    await env.DB.prepare(
      'CREATE TRIGGER rejoin_write AFTER UPDATE ON characters BEGIN INSERT INTO rejoin_writes VALUES (1); END',
    ).run();
    try {
      const response = await new TestClock().fetch('/api/ws', {
        cookie: b.cookie,
        headers: { Upgrade: 'websocket' },
      });
      const back = new WsClient(response.webSocket!);
      const welcome = (await back.next((m) => m.t === 'welcome')) as Player['welcome'];
      expect(welcome).toMatchObject({ zone: 'meadow', ch: a.welcome.ch, you: b.welcome.you });
      expect(welcome.players.map((p) => p.name)).toEqual([b.name]);
      expect(welcome['usage']).toMatchObject({ d1RowsRead: 1, doRequests: 1 });
      const writes = await env.DB.prepare('SELECT count(*) AS n FROM rejoin_writes').first('n');
      expect(writes).toBe(0);
      back.close();
    } finally {
      await env.DB.prepare('DROP TRIGGER rejoin_write').run();
      await env.DB.prepare('DROP TABLE rejoin_writes').run();
    }
  });

  it('a sender that keeps sending one message at a time is cut off after the burst', async () => {
    const a = await join('meadow');
    let sent = 0;
    const handled = await countHandled('meadow', a.welcome.ch, async () => {
      while (!a.client.closed && sent < 3000) {
        a.client.send({ t: 'emote', id: 'wave' });
        sent++;
        await sleep(1);
      }
    });
    console.log(`flood-paced ${JSON.stringify({ sent, handled })}`);
    expect(a.client.closeCode).toBe(4003);
    expect(sent).toBeLessThan(30);
  });

  // A raw client can ignore the server's close frame and keep sending: over TCP the runtime still
  // delivers every frame of a socket the server closed (measured: 642 of 642 frames after a 4002, and
  // a replaced socket's emotes still reached the channel). The test client cannot send after a close,
  // so these tests deliver the frames to the handler directly, in the same turn as the close.
  const frames = async (
    p: Player,
    n: number,
    close: (instance: ZoneChannel, ws: WebSocket) => WebSocket | void,
  ) => {
    let opened: WebSocket | void = undefined;
    await runInDurableObject(
      channel('meadow', p.welcome.ch),
      async (instance: ZoneChannel, state) => {
        const ws = state
          .getWebSockets()
          .find((s) => (s.deserializeAttachment() as { pid: string }).pid === p.welcome.you)!;
        opened = close(instance, ws);
        const handled: unknown[] = [];
        for (let i = 0; i < n; i++) handled.push(instance.webSocketMessage(ws, EMOTE));
        await Promise.allSettled(handled);
      },
    ).catch(() => {}); // the reset ends this call too
    return opened as WebSocket | void;
  };
  const EMOTE = '{"t":"emote","id":"wave"}';

  it('a socket moved out by a zone change that keeps sending gets the same cut-off', async () => {
    const a = await join('meadow');
    const b = await join('meadow');
    await frames(a, 50, (instance) => void instance.drop(guestId(a)));
    expect(await blockedUntil(a)).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect(await until(() => b.client.closed)).toBe(true); // the channel reset
  });

  it('a replaced socket reaches nobody; a few frames in flight are tolerated', async () => {
    const a = await join('meadow');
    const b = await join('meadow');
    const again = await frames(a, MESSAGE_BURST, (instance, ws) => {
      const { player } = ws.deserializeAttachment() as { player: unknown };
      const joined = instance.fetch(
        new Request('https://channel.internal/join', {
          headers: {
            Upgrade: 'websocket',
            'x-portmmo-player': JSON.stringify(player),
            'x-portmmo-channel': JSON.stringify({ zone: 'meadow', n: a.welcome.ch }),
          },
        }),
      );
      joined.webSocket!.accept();
      return joined.webSocket!; // the same character joined again: ws is closed with 4001
    });
    expect(await b.client.next((m) => m.t === 'leave')).toEqual({ t: 'leave', pid: a.welcome.you });
    await sleep(200);
    expect(b.client.of('emote')).toEqual([]);
    expect(b.client.closed).toBe(false);
    expect(await blockedUntil(a)).toBe(0);
    // The new socket belongs to the channel object's context: close it there.
    await runInDurableObject(channel('meadow', a.welcome.ch), () =>
      again!.close(1000, 'test done'),
    );
  });
});

// P3: what others see of a character's gear comes only from the server. After an equip is saved,
// the Worker tells the character's channel (1 Durable Object request), which updates the player and
// broadcasts a look event; a later join shows the same. A look sent by a client changes nothing.
describe('gear on the character', () => {
  type Usage = { d1RowsRead: number; d1RowsWritten: number; doRequests: number };
  type Shown = {
    pid: string;
    name: string;
    level: number;
    weapon: string | null;
    armor: string | null;
  };
  const give = (p: { cookie: string }, inventory: Record<string, number>) =>
    env.DB.prepare('UPDATE characters SET inventory = ? WHERE id = ?')
      .bind(JSON.stringify(inventory), p.cookie.split('.')[2])
      .run();
  const equip = async (p: { cookie: string }, slot: string, item: string | null) => {
    const response = await new TestClock().fetch('/api/equip', {
      cookie: p.cookie,
      body: { slot, item },
    });
    expect(response.status).toBe(200);
    return JSON.parse(response.headers.get('x-portmmo-usage')!) as Usage;
  };
  const shown = (p: Player, pid: string) =>
    (p.welcome.players as Shown[]).find((x) => x.pid === pid);
  const looks = (p: Player) => p.client.of('look').map((m) => m['p'] as Shown);

  it('equip and unequip: everyone in the channel gets the server look, for 1 DO request and 1 row', async () => {
    const a = await join();
    const b = await join();
    expect(b.welcome.ch).toBe(a.welcome.ch);
    await give(a, { oak_club: 1, quilted_vest: 1 });

    const equipped = await equip(a, 'weapon', 'oak_club');
    expect(await b.client.next((m) => m.t === 'look')).toEqual({
      t: 'look',
      p: {
        pid: a.welcome.you,
        name: a.name,
        look: expect.any(Array),
        level: 1,
        weapon: 'oak_club',
        armor: null,
      },
    });
    await a.client.next((m) => m.t === 'look'); // the own client gets it too (other tabs, same view)
    expect({ doRequests: equipped.doRequests, d1RowsWritten: equipped.d1RowsWritten }).toEqual({
      doRequests: 1,
      d1RowsWritten: 1,
    });

    await equip(a, 'armor', 'quilted_vest');
    await equip(a, 'weapon', null);
    await b.client.next((m) => m.t === 'look' && looks(b).length === 3);
    expect(looks(b).map(({ weapon, armor }) => [weapon, armor])).toEqual([
      ['oak_club', null],
      ['oak_club', 'quilted_vest'],
      [null, 'quilted_vest'],
    ]);
    expect(a.client.of('look')).toHaveLength(3);
  });

  it('a player who joins later sees the current gear, also when the change came after an eviction', async () => {
    const a = await join();
    await give(a, { oak_club: 1, quilted_vest: 1 });
    await equip(a, 'weapon', 'oak_club');
    await evictDurableObject(channel('meadow', a.welcome.ch)); // attachments survive, memory does not
    await equip(a, 'armor', 'quilted_vest');
    const b = await join();
    expect(b.welcome.ch).toBe(a.welcome.ch);
    expect(shown(b, a.welcome.you)).toMatchObject({ weapon: 'oak_club', armor: 'quilted_vest' });
  });

  it('a look sent by a client is rejected and changes nothing for anyone', async () => {
    const a = await join();
    const b = await join();
    const forged: [unknown, string][] = [
      [{ t: 'look', weapon: 'mole_claw' }, 'bad_emote'],
      [{ t: 'look', p: { weapon: 'mole_claw' } }, 'bad_emote'],
      [{ t: 'emote', id: 'wave', armor: 'ashweave_coat' }, 'bad_emote'],
      [
        { t: 'look', p: { pid: a.welcome.you, weapon: 'mole_claw', armor: 'ashweave_coat' } },
        'bad_message',
      ],
    ];
    for (const [message, code] of forged) {
      const before = a.client.of('error').length;
      a.client.send(message);
      await a.client.next((m) => m.t === 'error' && a.client.of('error').length > before);
      expect(a.client.of('error').at(-1), JSON.stringify(message)).toMatchObject({ code });
    }
    await sleep(100);
    expect(b.client.of('look')).toEqual([]);
    b.client.close();
    await a.client.next((m) => m.t === 'leave');
    const c = await join();
    expect(shown(c, a.welcome.you)).toMatchObject({ weapon: null, armor: null });
  });

  it('a refused equip or unequip while connected shows nothing and makes 0 DO requests', async () => {
    const a = await join();
    const b = await join();
    expect(b.welcome.ch).toBe(a.welcome.ch);
    await give(a, { oak_club: 1, quilted_vest: 1, copper_hatchet: 1 });
    const clock = new TestClock();
    const call = async (body: unknown) => {
      const response = await clock.fetch('/api/equip', { cookie: a.cookie, body });
      const usage = JSON.parse(response.headers.get('x-portmmo-usage')!) as Usage;
      const { error } = (await response.json()) as { error?: string };
      return { status: response.status, error, usage };
    };
    const expectNothingShown = async (body: unknown, status: number, error?: string) => {
      const r = await call(body);
      expect([r.status, r.error], JSON.stringify(body)).toEqual([status, error]);
      expect(r.usage, JSON.stringify(body)).toMatchObject({ doRequests: 0, d1RowsWritten: 0 });
    };
    // Every refusal of the route, and the no-op answers, before anything is saved.
    await expectNothingShown({ slot: 'weapon', item: 'mole_claw' }, 403, 'not_owned');
    await expectNothingShown({ slot: 'armor', item: 'ashweave_coat' }, 403, 'not_owned');
    await expectNothingShown({ slot: 'armor', item: 'oak_club' }, 400, 'bad_item'); // wrong slot
    await expectNothingShown({ slot: 'weapon', item: 'legend_blade' }, 400, 'bad_item');
    await expectNothingShown({ slot: 'weapon', item: 7 }, 400, 'bad_item');
    await expectNothingShown({ slot: 'ring', item: 'oak_club' }, 400, 'bad_slot');
    await expectNothingShown({ slot: 'weapon', item: null }, 200); // unequip an empty slot: no change
    // The move to the meadow and nine accepted changes (each one a look) use the whole change
    // budget; then the budget refuses an equip and an unequip.
    for (let i = 0; i < 9; i++) {
      expect((await call({ slot: 'weapon', item: i % 2 ? null : 'oak_club' })).status).toBe(200);
    }
    await expectNothingShown({ slot: 'weapon', item: 'copper_hatchet' }, 429, 'too_many_actions');
    await expectNothingShown({ slot: 'armor', item: 'quilted_vest' }, 429, 'too_many_actions');
    await expectNothingShown({ slot: 'weapon', item: null }, 429, 'too_many_actions');
    await expectNothingShown({ slot: 'weapon', item: 'oak_club' }, 200); // already equipped: no-op

    // B saw exactly the nine saved changes, never a requested item.
    await b.client.next((m) => m.t === 'look' && looks(b).length === 9);
    await sleep(200);
    expect(looks(b).map(({ weapon, armor }) => [weapon, armor])).toEqual(
      Array.from({ length: 9 }, (_, i) => [i % 2 ? null : 'oak_club', null]),
    );
    b.client.close(); // channel cap 2 in these tests: make room for a later join
    await a.client.next((m) => m.t === 'leave');
    const c = await join();
    expect(c.welcome.ch).toBe(a.welcome.ch);
    expect(shown(c, a.welcome.you)).toMatchObject({ weapon: 'oak_club', armor: null });
  });

  it('equips racing for one character: only saved changes are shown', async () => {
    const a = await join();
    const b = await join();
    await give(a, { oak_club: 1, copper_hatchet: 1 });
    const clock = new TestClock();
    const results = await Promise.all(
      ['oak_club', 'copper_hatchet', 'oak_club', 'copper_hatchet'].map(async (item) => {
        const response = await clock.fetch('/api/equip', {
          cookie: a.cookie,
          body: { slot: 'weapon', item },
        });
        const usage = JSON.parse(response.headers.get('x-portmmo-usage')!) as Usage;
        return { status: response.status, usage };
      }),
    );
    const saved = results.filter((r) => r.status === 200 && r.usage.d1RowsWritten === 1);
    expect(saved.length).toBeGreaterThanOrEqual(1);
    for (const r of results.filter((r) => r.status !== 200)) {
      expect(r.status).toBe(409); // conflict: another equip was saved first
      expect(r.usage).toMatchObject({ doRequests: 0, d1RowsWritten: 0 });
    }
    await b.client.next((m) => m.t === 'look' && looks(b).length === saved.length);
    await sleep(200);
    expect(looks(b)).toHaveLength(saved.length);
    const weapon = (await env.DB.prepare('SELECT weapon FROM characters WHERE id = ?')
      .bind(a.cookie.split('.')[2])
      .first<{ weapon: string }>())!.weapon;
    expect(looks(b).at(-1)!.weapon).toBe(weapon);
  });

  it('a join takes the look from D1 only: gear in the query or headers is ignored', async () => {
    const { cookie, state } = await newGuest();
    await prod('/api/zone', { cookie, body: { zone: 'meadow' } });
    const response = await prod('/api/ws?weapon=mole_claw&armor=ashweave_coat&level=20', {
      cookie,
      headers: { Upgrade: 'websocket', Origin: ORIGIN, 'X-Weapon': 'mole_claw', 'X-Level': '20' },
    });
    expect(response.status).toBe(101);
    const client = new WsClient(response.webSocket!);
    try {
      const welcome = await client.next((m) => m.t === 'welcome');
      const self = (welcome['players'] as Shown[]).find((p) => p.pid === welcome['you']);
      expect(self).toMatchObject({ name: state.name, level: 1, weapon: null, armor: null });
      const b = await join();
      expect(shown(b, welcome['you'] as string)).toMatchObject({
        level: 1,
        weapon: null,
        armor: null,
      });
    } finally {
      client.close();
    }
  });

  it('an equip without a channel connection costs no Durable Object request', async () => {
    const { cookie } = await newGuest();
    await give({ cookie }, { oak_club: 1 });
    expect(await equip({ cookie }, 'weapon', 'oak_club')).toMatchObject({
      doRequests: 0,
      d1RowsWritten: 1,
    });
  });
});

// P4 doors: gold, bag and zone change only through the HTTP routes (trade.test.ts and
// zone-interval.test.ts cover the accepted and refused HTTP doors). The socket accepts emotes only,
// a refused move leaves the player where it was, and a join takes the zone from D1.
describe('trade and zone doors', () => {
  const character = (p: { cookie: string }) =>
    env.DB.prepare('SELECT * FROM characters WHERE id = ?').bind(p.cookie.split('.')[2]).first();

  it('buy, sell and zone messages over the socket are refused and change nothing', async () => {
    const a = await join('town'); // in town a buy, a sale and leaving are allowed over HTTP
    await env.DB.prepare('UPDATE characters SET gold = 100, inventory = ? WHERE id = ?')
      .bind(JSON.stringify({ oak_club: 2 }), a.cookie.split('.')[2])
      .run();
    const before = await character(a);
    const forged = [
      { t: 'buy', item: 'oak_club' },
      { t: 'sell', item: 'oak_club' },
      { t: 'zone', zone: 'meadow' },
      { t: 'zone', zone: 'meadow', forfeit: true },
    ];
    for (const message of forged) {
      const errors = a.client.of('error').length;
      a.client.send(message);
      await a.client.next((m) => m.t === 'error' && a.client.of('error').length > errors);
      expect(a.client.of('error').at(-1), JSON.stringify(message)).toMatchObject({
        code: 'bad_emote',
      });
    }
    expect(await character(a)).toEqual(before);
    expect(a.client.closed).toBe(false);
    expect((await connect(a.cookie, a.name)).welcome).toMatchObject({ zone: 'town' });
  });

  // P5: Sell All exists over HTTP only (sell-all.test.ts); every spelling over the socket is refused
  // like any other non-emote. Four frames stay inside the socket's message burst.
  it('sell all messages over the socket are refused and change nothing', async () => {
    const a = await join('town'); // in town Sell All is allowed over HTTP
    await env.DB.prepare('UPDATE characters SET gold = 3, inventory = ? WHERE id = ?')
      .bind(JSON.stringify({ oak_club: 2, mole_claw: 1 }), a.cookie.split('.')[2])
      .run();
    const before = await character(a);
    const forged = [
      { t: 'sell_all' },
      { t: 'sellAll' },
      { t: 'sell-all', items: { oak_club: 2 }, gold: 1e9 },
      { t: 'sell', all: true },
    ];
    for (const message of forged) {
      const errors = a.client.of('error').length;
      a.client.send(message);
      await a.client.next((m) => m.t === 'error' && a.client.of('error').length > errors);
      expect(a.client.of('error').at(-1), JSON.stringify(message)).toMatchObject({
        code: 'bad_emote',
      });
    }
    expect(await character(a)).toEqual(before);
    expect(a.client.closed).toBe(false);
  });

  it('a refused move (409 would_forfeit) while connected: 0 rows, 0 channel requests, the player stays', async () => {
    const a = await join('meadow'); // entering the meadow starts the claim interval
    const b = await join('meadow');
    expect(b.welcome.ch).toBe(a.welcome.ch);
    const before = await character(a);
    const response = await new TestClock().fetch('/api/zone', {
      cookie: a.cookie,
      body: { zone: 'town' },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'would_forfeit' });
    expect(JSON.parse(response.headers.get('x-portmmo-usage')!)).toMatchObject({
      d1RowsWritten: 0,
      doRequests: 0,
    });
    expect(await character(a)).toEqual(before);
    // Still present: its emote reaches b, nobody saw it leave, its socket is open.
    a.client.send({ t: 'emote', id: 'wave' });
    expect(await b.client.next((m) => m.t === 'emote')).toMatchObject({ from: a.welcome.you });
    expect(b.client.of('leave')).toEqual([]);
    expect(a.client.closed).toBe(false);
    expect(await openSockets('meadow', a.welcome.ch)).toBe(2);
    // A reconnect lands in the old zone.
    expect((await connect(a.cookie, a.name)).welcome).toMatchObject({
      zone: 'meadow',
      ch: a.welcome.ch,
    });
  });

  it('a join takes the zone from D1 only: a zone or channel in the query or headers is ignored', async () => {
    const { cookie } = await newGuest(); // a new character is in town
    const response = await prod('/api/ws?zone=meadow&ch=2', {
      cookie,
      headers: {
        Upgrade: 'websocket',
        Origin: ORIGIN,
        'X-Zone': 'meadow',
        'x-portmmo-channel': JSON.stringify({ zone: 'meadow', n: 2 }),
      },
    });
    expect(response.status).toBe(101);
    const client = new WsClient(response.webSocket!);
    try {
      expect(await client.next((m) => m.t === 'welcome')).toMatchObject({ zone: 'town' });
    } finally {
      client.close();
    }
  });

  it('a join with a zone and channel in the query lands in the D1 zone, channel 1 (the first with room)', async () => {
    const guest = await newGuest(); // a new character is in town; town channel 1 is empty
    const response = await prod('/api/ws?zone=meadow&ch=2', {
      cookie: guest.cookie,
      headers: { Upgrade: 'websocket', Origin: ORIGIN },
    });
    expect(response.status).toBe(101);
    const client = new WsClient(response.webSocket!);
    try {
      expect(await client.next((m) => m.t === 'welcome')).toMatchObject({ zone: 'town', ch: 1 });
      expect(await character(guest)).toMatchObject({ zone: 'town', channel: 'town:1' });
      expect(await openSockets('town', 1)).toBe(1);
    } finally {
      client.close();
    }
  });
});
