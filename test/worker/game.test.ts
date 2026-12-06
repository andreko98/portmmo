// Game API with a clock injected by the test (brief items 3, 5, 6 and A4): claims pay the formula,
// each window once, with a cooldown; client-sent values are ignored; equip checks ownership.
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { computeProgress } from '../../src/shared/progress';
import type { CharacterRow } from '../../src/worker/db';
import { newGuest, TestClock, type ClaimBody, type GameState } from './helpers';

const HOUR = 3_600_000;
let clock: TestClock;
let cookie: string;

const post = async (path: string, body: unknown = {}, headers: Record<string, string> = {}) => {
  const response = await clock.fetch(path, { body, cookie, headers });
  return {
    status: response.status,
    body: (await response.json()) as ClaimBody & { error?: string },
  };
};
const me = async () =>
  ((await (await clock.fetch('/api/me', { cookie })).json()) as { state: GameState }).state;
const row = async () =>
  (await env.DB.prepare('SELECT * FROM characters WHERE id = ?')
    .bind(cookie.split('.')[2])
    .first<CharacterRow>())!;

beforeEach(async () => {
  clock = new TestClock();
  ({ cookie } = await newGuest(clock.fetch));
});

describe('claim', () => {
  it('pays exactly what the formula gives for 2 h in the meadow, including drops', async () => {
    expect((await post('/api/zone', { zone: 'meadow' })).status).toBe(200);
    const before = await row();
    clock.advance(2 * HOUR);
    const now = Date.now() + clock.offset;
    const claim = await post('/api/claim');
    expect(claim.status).toBe(200);
    const expected = computeProgress({
      level: before.level,
      xp: before.xp,
      zone: 'meadow',
      weapon: null,
      armor: null,
      seed: before.seed,
      windowStart: before.window_start,
      now: claim.body.state.serverNow,
    });
    expect(Math.abs(claim.body.state.serverNow - now)).toBeLessThan(1000);
    expect(claim.body.claim).toMatchObject({
      kills: expected.kills,
      xp: expected.xpGained,
      gold: expected.goldGained,
      drops: expected.drops,
    });
    expect(claim.body.state).toMatchObject({
      level: expected.level,
      xp: expected.xp,
      gold: expected.goldGained,
    });
    expect(claim.body.state.level).toBeGreaterThanOrEqual(4);
    expect(claim.body.state.inventory['hopper_fang']).toBeGreaterThanOrEqual(1);
  });

  it('pays a window once: an immediate second claim pays nothing (429 cooldown)', async () => {
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(HOUR);
    const first = await post('/api/claim');
    expect(first.status).toBe(200);
    const second = await post('/api/claim');
    expect(second.status).toBe(429);
    expect(second.body).toMatchObject({ error: 'cooldown' });
    expect((await me()).gold).toBe(first.body.state.gold);
  });

  it('allows at most one paying claim per 60 s', async () => {
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(HOUR);
    expect((await post('/api/claim')).status).toBe(200);
    clock.advance(59_000);
    expect((await post('/api/claim')).status).toBe(429);
    clock.advance(1_000);
    expect((await post('/api/claim')).status).toBe(200);
  });

  it('a later claim pays only the time since the previous claim, never that window again', async () => {
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(2 * HOUR);
    const first = await post('/api/claim');
    expect(first.status).toBe(200);
    const after = await row();
    // The next window starts at the claim, minus only the unfinished fight it carries over.
    expect(first.body.state.serverNow - after.window_start).toBeLessThan(60_000);
    clock.advance(61_000);
    const second = await post('/api/claim');
    expect(second.status).toBe(200);
    const expected = computeProgress({
      level: after.level,
      xp: after.xp,
      zone: 'meadow',
      weapon: null,
      armor: null,
      seed: after.seed,
      windowStart: after.window_start,
      now: second.body.state.serverNow,
    });
    expect(second.body.claim).toMatchObject({
      elapsedMs: expected.elapsedMs,
      kills: expected.kills,
      xp: expected.xpGained,
      gold: expected.goldGained,
    });
    expect(second.body.claim!.elapsedMs).toBeLessThan(2 * 60_000);
    expect(second.body.state.gold).toBe(first.body.state.gold + second.body.claim!.gold);
  });

  it('concurrent duplicate claims: exactly one pays', async () => {
    await post('/api/zone', { zone: 'meadow' });
    const start = (await me()).gold;
    clock.advance(3 * HOUR);
    const results = await Promise.all(Array.from({ length: 8 }, () => post('/api/claim')));
    const paid = results.filter((r) => r.status === 200);
    expect(paid).toHaveLength(1);
    for (const r of results.filter((r) => r.status !== 200)) expect([409, 429]).toContain(r.status);
    expect((await me()).gold).toBe(start + paid[0]!.body.claim!.gold);
  });

  it('ignores results and timestamps sent by the client', async () => {
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(HOUR);
    const forged = await post(
      '/api/claim',
      {
        xp: 1e9,
        gold: 1e9,
        kills: 1e9,
        level: 99,
        now: Date.now() + 1e10,
        windowStart: 0,
        elapsedMs: 1e10,
      },
      { 'X-Now': String(Date.now() + 1e10), Date: new Date(Date.now() + 1e10).toUTCString() },
    );
    expect(forged.status).toBe(200);
    const claim = forged.body.claim!;
    expect(claim.elapsedMs).toBeLessThan(HOUR + 5_000);
    expect(claim.gold).toBe(claim.kills * 2);
    expect(forged.body.state.level).toBeLessThan(10);
  });

  it('caps offline progress at 12 h', async () => {
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(30 * HOUR);
    const claim = (await post('/api/claim')).body.claim!;
    expect(claim.capped).toBe(true);
    expect(claim.usedMs).toBeLessThanOrEqual(12 * HOUR);
  });

  it('pays nothing in town', async () => {
    clock.advance(2 * HOUR);
    const claim = await post('/api/claim');
    expect(claim.status).toBe(200);
    expect(claim.body.claim).toMatchObject({ kills: 0, xp: 0, gold: 0 });
  });
});

describe('zone', () => {
  it('rejects unknown zones', async () => {
    for (const zone of ['dragon_lair', '__proto__', 'constructor', 7, null]) {
      expect((await post('/api/zone', { zone })).status, String(zone)).toBe(400);
    }
  });

  it('moving pays pending progress first when a claim is allowed', async () => {
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(HOUR);
    const moved = await post('/api/zone', { zone: 'town' });
    expect(moved.body.claim!.kills).toBeGreaterThan(0);
    expect(moved.body.state.zone).toBe('town');
    expect((await post('/api/claim')).status).toBe(429);
  });
});

describe('equip', () => {
  it('rejects items the character does not own, unknown items and wrong slots', async () => {
    expect((await post('/api/equip', { slot: 'weapon', item: 'hopper_fang' })).status).toBe(403);
    expect((await post('/api/equip', { slot: 'weapon', item: 'legend_blade' })).status).toBe(400);
    expect((await post('/api/equip', { slot: 'armor', item: 'hopper_fang' })).status).toBe(400);
    expect((await post('/api/equip', { slot: 'ring', item: null })).status).toBe(400);
  });

  it('equipping an owned weapon raises attack; unequipping lowers it', async () => {
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(2 * HOUR);
    const claimed = (await post('/api/claim')).body.state;
    expect(claimed.inventory['hopper_fang']).toBeGreaterThanOrEqual(1);
    const equipped = await post('/api/equip', { slot: 'weapon', item: 'hopper_fang' });
    expect(equipped.status).toBe(200);
    expect(equipped.body.state.weapon).toBe('hopper_fang');
    expect(equipped.body.state.stats.atk).toBe(claimed.stats.atk + 3);
    const removed = await post('/api/equip', { slot: 'weapon', item: null });
    expect(removed.body.state.stats.atk).toBe(claimed.stats.atk);
  });
});
