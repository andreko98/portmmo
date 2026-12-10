// P4: a zone change respects the claim interval. After it, the move pays the previous zone at its
// rates. Before it, the server refuses (409 would_forfeit, 0 rows) unless the request carries an
// explicit `forfeit: true` (the client's confirmation dialog); then it moves and the time since the
// last claim is lost. Leaving town never needs a confirmation: town has no monsters, nothing to lose.
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { computeProgress, CLAIM_COOLDOWN_MS } from '../../src/shared/progress';
import type { CharacterRow } from '../../src/worker/db';
import { newGuest, TestClock, type ClaimBody } from './helpers';

const HOUR = 3_600_000;
let clock: TestClock;
let cookie: string;

type Lost = { elapsedMs: number; kills: number; xp: number; gold: number };
type Body = ClaimBody & { error?: string; retryAfterMs?: number; lost?: Lost };

const post = async (path: string, body: unknown = {}) => {
  const response = await clock.fetch(path, { body, cookie });
  const usage = JSON.parse(response.headers.get('x-portmmo-usage') ?? 'null') as {
    d1RowsWritten: number;
  };
  return {
    status: response.status,
    body: (await response.json()) as Body,
    written: usage.d1RowsWritten,
  };
};
const row = async () =>
  (await env.DB.prepare('SELECT * FROM characters WHERE id = ?')
    .bind(cookie.split('.')[2])
    .first<CharacterRow>())!;
const setRow = async (fields: Partial<CharacterRow>) => {
  const names = Object.keys(fields);
  await env.DB.prepare(
    `UPDATE characters SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE id = ?`,
  )
    .bind(...Object.values(fields), cookie.split('.')[2])
    .run();
};
const progress = (before: CharacterRow, zone: string, now: number) =>
  computeProgress({
    level: before.level,
    xp: before.xp,
    zone,
    weapon: before.weapon,
    armor: before.armor,
    seed: before.seed,
    windowStart: before.window_start,
    now,
  });

beforeEach(async () => {
  clock = new TestClock();
  ({ cookie } = await newGuest(clock.fetch));
});

describe('zone change after the claim interval', () => {
  it('pays the previous zone at its rates, then moves; the answer carries the payout', async () => {
    expect((await post('/api/zone', { zone: 'meadow' })).status).toBe(200);
    const before = await row();
    clock.advance(2 * HOUR);
    const moved = await post('/api/zone', { zone: 'town' });
    expect(moved.status).toBe(200);
    const expected = progress(before, 'meadow', moved.body.state.serverNow);
    expect(expected.kills).toBeGreaterThan(0);
    expect(moved.body.claim).toMatchObject({
      kills: expected.kills,
      xp: expected.xpGained,
      gold: expected.goldGained,
      drops: expected.drops,
    });
    expect(moved.body.state).toMatchObject({ zone: 'town', gold: expected.goldGained });
    const after = await row();
    expect([after.zone, after.gold, after.last_claim_at]).toEqual([
      'town',
      expected.goldGained,
      moved.body.state.serverNow,
    ]);
  });

  it('pays the ridge at the ridge rates when moving from the ridge to the meadow', async () => {
    await setRow({ level: 6 });
    expect((await post('/api/zone', { zone: 'ridge' })).status).toBe(200);
    const before = await row();
    clock.advance(HOUR);
    const moved = await post('/api/zone', { zone: 'meadow' });
    expect(moved.status).toBe(200);
    const expected = progress(before, 'ridge', moved.body.state.serverNow);
    expect(moved.body.claim).toMatchObject({ kills: expected.kills, gold: expected.goldGained });
    expect(moved.body.state.zone).toBe('meadow');
  });

  it('a move then a claim does not pay twice', async () => {
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(2 * HOUR);
    const moved = await post('/api/zone', { zone: 'town' });
    expect(moved.body.claim!.gold).toBeGreaterThan(0);
    expect((await post('/api/claim')).status).toBe(429);
    clock.advance(CLAIM_COOLDOWN_MS);
    const later = await post('/api/claim');
    expect(later.status).toBe(200);
    expect(later.body.claim).toMatchObject({ kills: 0, gold: 0 }); // town pays nothing
    expect((await row()).gold).toBe(moved.body.state.gold);
  });

  it('caps the payout at 12 h of progress', async () => {
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(30 * HOUR);
    const moved = await post('/api/zone', { zone: 'town' });
    expect(moved.body.claim).toMatchObject({ capped: true });
    expect(moved.body.claim!.usedMs).toBeLessThanOrEqual(12 * HOUR);
  });

  it('forfeit: true after the interval still pays (the flag only allows a loss)', async () => {
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(HOUR);
    const moved = await post('/api/zone', { zone: 'town', forfeit: true });
    expect(moved.status).toBe(200);
    expect(moved.body.claim!.kills).toBeGreaterThan(0);
  });
});

describe('zone change before the claim interval', () => {
  it('without a confirmation: 409 would_forfeit with the time left and the loss, 0 rows', async () => {
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(40_000);
    const before = await row();
    const refused = await post('/api/zone', { zone: 'town' });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('would_forfeit');
    const now = refused.body.state.serverNow;
    expect(refused.body.retryAfterMs).toBe(before.last_claim_at + CLAIM_COOLDOWN_MS - now);
    expect(refused.body.retryAfterMs).toBeGreaterThan(19_000);
    expect(refused.body.retryAfterMs).toBeLessThanOrEqual(20_000);
    const expected = progress(before, 'meadow', now);
    expect(expected.kills).toBeGreaterThan(0); // 40 s in the meadow is a few kills
    expect(refused.body.lost).toEqual({
      elapsedMs: expected.elapsedMs,
      capped: false,
      kills: expected.kills,
      xp: expected.xpGained,
      gold: expected.goldGained,
    });
    expect(refused.written).toBe(0);
    expect(await row()).toEqual(before);
  });

  it('refuses every move out of a hunting zone, also to another hunting zone', async () => {
    await setRow({ level: 6 });
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(10_000);
    const before = await row();
    for (const zone of ['ridge', 'town']) {
      const refused = await post('/api/zone', { zone });
      expect(refused.status, zone).toBe(409);
      expect(refused.written, zone).toBe(0);
    }
    expect(await row()).toEqual(before);
  });

  it('only the boolean true confirms', async () => {
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(10_000);
    for (const forfeit of ['true', 1, {}, [true], null, false]) {
      const refused = await post('/api/zone', { zone: 'town', forfeit });
      expect(refused.status, JSON.stringify(forfeit)).toBe(409);
    }
    expect((await row()).zone).toBe('meadow');
  });

  it('with forfeit: true it moves and loses the time since the last claim', async () => {
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(40_000);
    const before = await row();
    const moved = await post('/api/zone', { zone: 'town', forfeit: true });
    expect(moved.status).toBe(200);
    expect(moved.body.claim).toBeNull();
    const after = await row();
    expect(after).toMatchObject({
      zone: 'town',
      gold: before.gold,
      xp: before.xp,
      level: before.level,
      inventory: before.inventory,
      last_claim_at: before.last_claim_at,
      window_start: moved.body.state.serverNow,
    });
    // Nothing of the forfeited meadow time is paid later.
    clock.advance(CLAIM_COOLDOWN_MS);
    const claim = await post('/api/claim');
    expect(claim.body.claim).toMatchObject({ kills: 0, gold: 0 });
  });

  it('leaving town needs no confirmation: nothing is farmed there', async () => {
    expect((await post('/api/claim')).status).toBe(200); // starts the claim interval in town
    clock.advance(5_000);
    expect((await row()).zone).toBe('town');
    const moved = await post('/api/zone', { zone: 'meadow' });
    expect(moved.status).toBe(200);
    expect(moved.body.claim).toBeNull();
    expect(moved.body.state.zone).toBe('meadow');
  });

  it('a refused move spends no change budget', async () => {
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(10_000);
    for (let i = 0; i < 15; i++)
      expect((await post('/api/zone', { zone: 'town' })).status).toBe(409);
    const moved = await post('/api/zone', { zone: 'town', forfeit: true });
    expect(moved.status).toBe(200);
    expect(moved.written).toBe(1);
  });

  it('a gear change keeps its rule: no confirmation, the window restarts', async () => {
    await setRow({ inventory: JSON.stringify({ oak_club: 1 }) });
    await post('/api/zone', { zone: 'meadow' });
    clock.advance(30_000);
    const equipped = await post('/api/equip', { slot: 'weapon', item: 'oak_club' });
    expect(equipped.status).toBe(200);
    expect(equipped.body.claim).toBeNull();
    expect((await row()).window_start).toBe(equipped.body.state.serverNow);
  });
});

describe('the 60 s edge (a fixed server clock)', () => {
  let t0: number;
  let before: CharacterRow;
  beforeEach(async () => {
    t0 = Date.now();
    clock.at = t0;
    expect((await post('/api/zone', { zone: 'meadow' })).status).toBe(200); // last claim at t0
    before = await row();
    expect(before.last_claim_at).toBe(t0);
  });

  it('a forfeit: true move at 59 999 ms pays nothing and opens a new window', async () => {
    clock.at = t0 + CLAIM_COOLDOWN_MS - 1;
    const lost = progress(before, 'meadow', clock.at);
    expect(lost.goldGained).toBeGreaterThan(0); // there is something to lose
    const moved = await post('/api/zone', { zone: 'town', forfeit: true });
    expect(moved.status).toBe(200);
    expect(moved.body.claim).toBeNull();
    expect(moved.body.state).toMatchObject({ zone: 'town', gold: before.gold });
    expect(await row()).toMatchObject({
      zone: 'town',
      gold: before.gold,
      xp: before.xp,
      level: before.level,
      inventory: before.inventory,
      last_claim_at: t0,
      window_start: t0 + CLAIM_COOLDOWN_MS - 1,
    });
  });

  it('at 59 999 ms a move without the flag is refused; at exactly 60 000 ms it pays', async () => {
    clock.at = t0 + CLAIM_COOLDOWN_MS - 1;
    const refused = await post('/api/zone', { zone: 'town' });
    expect([refused.status, refused.body.retryAfterMs, refused.written]).toEqual([409, 1, 0]);
    clock.at = t0 + CLAIM_COOLDOWN_MS;
    const expected = progress(before, 'meadow', clock.at);
    const moved = await post('/api/zone', { zone: 'town' });
    expect(moved.status).toBe(200);
    expect(moved.body.claim).toMatchObject({ kills: expected.kills, gold: expected.goldGained });
    expect(await row()).toMatchObject({
      zone: 'town',
      gold: before.gold + expected.goldGained,
      last_claim_at: t0 + CLAIM_COOLDOWN_MS,
    });
  });
});

describe('claim and move racing', () => {
  for (const forfeit of [false, true]) {
    it(`pay at most once (move with forfeit: ${forfeit})`, async () => {
      for (let round = 0; round < 5; round++) {
        clock.advance(HOUR);
        await setRow({ zone: 'meadow', last_claim_at: 0, gold: 0, xp: 0, level: 1 });
        const results = await Promise.all([
          post('/api/claim'),
          post('/api/zone', { zone: 'town', forfeit }),
          post('/api/claim'),
        ]);
        const paid = results.filter((r) => r.status === 200 && r.body.claim);
        // All three start with the interval passed: whichever is saved first pays, the rest cannot.
        expect(paid.length, `round ${round}`).toBe(1);
        const after = await row();
        expect(after.gold, `round ${round}`).toBe(paid[0]?.body.claim!.gold ?? 0);
        for (const r of results.filter((r) => r.status !== 200)) {
          expect([409, 429], JSON.stringify(r.body)).toContain(r.status);
          expect(r.written).toBe(0);
        }
        expect(paid[0]!.body.claim!.kills, `round ${round}`).toBeGreaterThan(0);
      }
    });
  }
});
