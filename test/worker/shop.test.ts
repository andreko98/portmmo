// Stage B (brief items 3 and 5): the shop sells a fixed list at fixed prices and the server checks
// the item, the gold and the stack; concurrent purchases cannot spend the same gold twice. The
// second zone is closed below its minimum level and pays its monsters and drops by the formula.
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { ITEMS, SHOP } from '../../src/shared/content';
import { computeProgress, MAX_STACK } from '../../src/shared/progress';
import type { CharacterRow } from '../../src/worker/db';
import { newGuest, TestClock, type ClaimBody } from './helpers';

const HOUR = 3_600_000;
let clock: TestClock;
let cookie: string;

const post = async (path: string, body: unknown = {}) => {
  const response = await clock.fetch(path, { body, cookie });
  return {
    status: response.status,
    body: (await response.json()) as ClaimBody & { error?: string },
  };
};
const guestId = () => cookie.split('.')[2]!;
const row = async () =>
  (await env.DB.prepare('SELECT * FROM characters WHERE id = ?')
    .bind(guestId())
    .first<CharacterRow>())!;
/** Test setup only: puts a character in a given state directly in D1. */
const setRow = async (fields: Partial<CharacterRow>) => {
  const names = Object.keys(fields);
  await env.DB.prepare(
    `UPDATE characters SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE id = ?`,
  )
    .bind(...Object.values(fields), guestId())
    .run();
};

beforeEach(async () => {
  clock = new TestClock();
  ({ cookie } = await newGuest(clock.fetch));
});

describe('shop', () => {
  it('sells a listed item for its price: gold goes down, the item goes to the bag', async () => {
    await setRow({ gold: 100 });
    const bought = await post('/api/buy', { item: 'oak_club' });
    expect(bought.status).toBe(200);
    expect(bought.body.state.gold).toBe(100 - SHOP['oak_club']!);
    expect(bought.body.state.inventory).toEqual({ oak_club: 1 });
    expect((await row()).gold).toBe(100 - SHOP['oak_club']!);
  });

  it('ignores a price, count or gold sent by the client', async () => {
    await setRow({ gold: 100 });
    const bought = await post('/api/buy', { item: 'oak_club', price: 0, count: 50, gold: 1e9 });
    expect(bought.status).toBe(200);
    expect(bought.body.state.gold).toBe(100 - SHOP['oak_club']!);
    expect(bought.body.state.inventory).toEqual({ oak_club: 1 });
  });

  it('refuses without enough gold and changes nothing', async () => {
    await setRow({ gold: SHOP['oak_club']! - 1 });
    const refused = await post('/api/buy', { item: 'oak_club' });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: 'not_enough_gold' });
    const after = await row();
    expect([after.gold, after.inventory]).toEqual([SHOP['oak_club']! - 1, '{}']);
  });

  it('refuses items that are not for sale', async () => {
    await setRow({ gold: 1_000_000 });
    for (const item of [
      'mole_claw',
      'hopper_fang',
      'legend_blade',
      '__proto__',
      'constructor',
      7,
      null,
    ]) {
      const refused = await post('/api/buy', { item });
      expect(refused.status, String(item)).toBe(400);
      expect(refused.body).toMatchObject({ error: 'bad_item' });
    }
    expect((await row()).gold).toBe(1_000_000);
  });

  it('refuses a full stack', async () => {
    await setRow({ gold: 1_000_000, inventory: JSON.stringify({ oak_club: MAX_STACK }) });
    const refused = await post('/api/buy', { item: 'oak_club' });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: 'stack_full' });
    expect((await row()).gold).toBe(1_000_000);
  });

  it('concurrent purchases cannot spend the same gold twice', async () => {
    await setRow({ gold: SHOP['oak_club']! });
    const results = await Promise.all(
      Array.from({ length: 6 }, () => post('/api/buy', { item: 'oak_club' })),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results.filter((r) => r.status !== 200)) expect([403, 409]).toContain(r.status);
    const after = await row();
    expect(after.gold).toBe(0);
    expect(JSON.parse(after.inventory)).toEqual({ oak_club: 1 });
  });

  it('bought armor can be equipped and raises defense', async () => {
    await setRow({ gold: 1000 });
    const bought = await post('/api/buy', { item: 'quilted_vest' });
    expect(bought.status).toBe(200);
    const equipped = await post('/api/equip', { slot: 'armor', item: 'quilted_vest' });
    expect(equipped.status).toBe(200);
    expect(equipped.body.state.armor).toBe('quilted_vest');
    expect(equipped.body.state.stats.def).toBe(
      bought.body.state.stats.def + ITEMS['quilted_vest']!.def,
    );
  });
});

describe('second zone', () => {
  it('is closed below its minimum level, and nothing changes', async () => {
    const refused = await post('/api/zone', { zone: 'ridge' });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: 'level_too_low', minLevel: 5 });
    expect((await row()).zone).toBe('town');
  });

  it('pays its two monsters and both drops exactly as the formula says', async () => {
    await setRow({ level: 6, xp: 0 });
    expect((await post('/api/zone', { zone: 'ridge' })).status).toBe(200);
    const before = await row();
    clock.advance(6 * HOUR);
    const claim = await post('/api/claim');
    expect(claim.status).toBe(200);
    const expected = computeProgress({
      level: before.level,
      xp: before.xp,
      zone: 'ridge',
      weapon: null,
      armor: null,
      seed: before.seed,
      windowStart: before.window_start,
      now: claim.body.state.serverNow,
    });
    expect(claim.body.claim).toMatchObject({
      kills: expected.kills,
      xp: expected.xpGained,
      gold: expected.goldGained,
      drops: expected.drops,
    });
    expect(Object.keys(expected.drops).sort()).toEqual(['ashweave_coat', 'mole_claw']);
    expect(claim.body.state.inventory).toEqual(expected.drops);
  });
});
