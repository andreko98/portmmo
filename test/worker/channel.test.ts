// Channels and emotes (brief items 7 and 8, A1). The worker test config sets CHANNEL_CAP=2.
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it } from 'vitest';
import { prod } from './helpers';
import { channel, closeAll, connect, join, openSockets, sleep, type Player } from './ws';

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
  const moveTo = (p: Player, zone: string) =>
    prod('/api/zone', { cookie: p.cookie, body: { zone } });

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
    prod('/api/zone', { cookie: p.cookie, body: { zone } });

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
      expect((await prod('/api/zone', { cookie: a.cookie, body: { zone: 'town' } })).status).toBe(
        200,
      );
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
