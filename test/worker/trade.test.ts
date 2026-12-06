// P4: buying and selling only in town, enforced by the server; a character sells equipment it is
// not using, one item per request, for a price the server takes from content.ts. Refusals write 0
// rows (D1 meta, the usage header of the test clock) and spend no change budget.
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { SELL, SHOP } from '../../src/shared/content';
import type { CharacterRow } from '../../src/worker/db';
import { newGuest, TestClock, type ClaimBody } from './helpers';

let clock: TestClock;
let cookie: string;

type Body = ClaimBody & { error?: string; sold?: { item: string; gold: number } };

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
/** Test setup only: puts a character in a given state directly in D1. */
const setRow = async (fields: Partial<CharacterRow>) => {
  const names = Object.keys(fields);
  await env.DB.prepare(
    `UPDATE characters SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE id = ?`,
  )
    .bind(...Object.values(fields), cookie.split('.')[2])
    .run();
};
const bag = (items: Record<string, number>) => JSON.stringify(items);

beforeEach(async () => {
  clock = new TestClock();
  ({ cookie } = await newGuest(clock.fetch)); // a new character starts in town
});

describe('trading only in town', () => {
  for (const zone of ['meadow', 'ridge']) {
    it(`buying in the ${zone} answers 403 not_in_town, writes 0 rows, spends nothing`, async () => {
      await setRow({ zone, gold: 1000 });
      const before = await row();
      for (const item of Object.keys(SHOP)) {
        const refused = await post('/api/buy', { item });
        expect(refused.status, item).toBe(403);
        expect(refused.body.error, item).toBe('not_in_town');
        expect(refused.written, item).toBe(0);
      }
      expect(await row()).toEqual(before); // gold, bag and change budget unchanged
    });

    it(`selling in the ${zone} answers 403 not_in_town, writes 0 rows, spends nothing`, async () => {
      await setRow({ zone, inventory: bag({ oak_club: 1, mole_claw: 1 }) });
      const before = await row();
      for (const item of ['oak_club', 'mole_claw']) {
        const refused = await post('/api/sell', { item });
        expect(refused.status, item).toBe(403);
        expect(refused.body.error, item).toBe('not_in_town');
        expect(refused.written, item).toBe(0);
      }
      expect(await row()).toEqual(before);
    });
  }

  it('buying in town still works', async () => {
    await setRow({ gold: 100 });
    const bought = await post('/api/buy', { item: 'oak_club' });
    expect(bought.status).toBe(200);
    expect(bought.body.state).toMatchObject({ gold: 100 - SHOP['oak_club']!, zone: 'town' });
  });
});

describe('sell', () => {
  it('sells one owned item for the server price; a price or count from the client is ignored', async () => {
    await setRow({ gold: 5, inventory: bag({ copper_hatchet: 2 }) });
    const sold = await post('/api/sell', {
      item: 'copper_hatchet',
      price: 1e9,
      gold: 1e9,
      count: 2,
    });
    expect(sold.status).toBe(200);
    expect(sold.body.sold).toEqual({ item: 'copper_hatchet', gold: SELL['copper_hatchet'] });
    expect(sold.body.state).toMatchObject({
      gold: 5 + SELL['copper_hatchet']!,
      inventory: { copper_hatchet: 1 },
    });
    const after = await row();
    expect([after.gold, JSON.parse(after.inventory)]).toEqual([
      5 + SELL['copper_hatchet']!,
      { copper_hatchet: 1 },
    ]);
  });

  it('selling the last copy removes the item from the bag', async () => {
    await setRow({ inventory: bag({ oak_club: 1, quilted_vest: 3 }) });
    const sold = await post('/api/sell', { item: 'oak_club' });
    expect(sold.status).toBe(200);
    expect(sold.body.state.inventory).toEqual({ quilted_vest: 3 });
  });

  it('drops sell at their own explicit prices', async () => {
    const drops = ['hopper_fang', 'mole_claw', 'ashweave_coat'];
    await setRow({ inventory: bag(Object.fromEntries(drops.map((d) => [d, 1]))) });
    let gold = 0;
    for (const item of drops) {
      const sold = await post('/api/sell', { item });
      expect(sold.status, item).toBe(200);
      gold += SELL[item]!;
      expect(sold.body.state.gold, item).toBe(gold);
    }
    expect(gold).toBe(SELL['hopper_fang']! + SELL['mole_claw']! + SELL['ashweave_coat']!);
  });

  it('unknown items, items not owned and a count of 0 answer 4xx and write 0 rows', async () => {
    await setRow({ gold: 7, inventory: bag({ oak_club: 0, quilted_vest: 1 }) });
    const before = await row();
    const cases: [unknown, number, string][] = [
      ['legend_blade', 400, 'bad_item'],
      ['__proto__', 400, 'bad_item'],
      ['constructor', 400, 'bad_item'],
      [7, 400, 'bad_item'],
      [null, 400, 'bad_item'],
      [undefined, 400, 'bad_item'],
      ['mole_claw', 403, 'not_owned'],
      ['oak_club', 403, 'not_owned'], // count 0
    ];
    for (const [item, status, error] of cases) {
      const refused = await post('/api/sell', { item });
      expect(refused.status, String(item)).toBe(status);
      expect(refused.body.error, String(item)).toBe(error);
      expect(refused.written, String(item)).toBe(0);
    }
    expect(await row()).toEqual(before);
  });

  it('an equipped last copy cannot be sold; an extra copy can', async () => {
    // Equipped items stay counted in the bag: the weapon/armor columns point at one of its copies.
    await setRow({
      weapon: 'oak_club',
      armor: 'quilted_vest',
      inventory: bag({ oak_club: 1, quilted_vest: 2 }),
    });
    const before = await row();
    const refused = await post('/api/sell', { item: 'oak_club' });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('item_in_use');
    expect(refused.written).toBe(0);
    expect(await row()).toEqual(before);
    const extra = await post('/api/sell', { item: 'quilted_vest' });
    expect(extra.status).toBe(200);
    expect(extra.body.state).toMatchObject({
      armor: 'quilted_vest',
      inventory: { oak_club: 1, quilted_vest: 1 },
    });
    const last = await post('/api/sell', { item: 'quilted_vest' });
    expect(last.status).toBe(409);
    expect(last.body.error).toBe('item_in_use');
  });

  it('20 parallel sells of a count-1 item: exactly one succeeds and pays once', async () => {
    await setRow({ gold: 0, inventory: bag({ riveted_jerkin: 1 }) });
    const results = await Promise.all(
      Array.from({ length: 20 }, () => post('/api/sell', { item: 'riveted_jerkin' })),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results.filter((r) => r.status !== 200)) {
      expect([403, 409], JSON.stringify(r.body)).toContain(r.status);
      expect(r.written).toBe(0);
    }
    const after = await row();
    expect(after.gold).toBe(SELL['riveted_jerkin']);
    expect(JSON.parse(after.inventory)).toEqual({});
  });

  it('a sell racing an equip of the last copy stays consistent', async () => {
    for (let round = 0; round < 12; round++) {
      await setRow({ gold: 0, weapon: null, inventory: bag({ oak_club: 1 }) });
      const [sold, equipped] = await Promise.all([
        post('/api/sell', { item: 'oak_club' }),
        post('/api/equip', { slot: 'weapon', item: 'oak_club' }),
      ]);
      // Both start valid, so exactly one wins: sell first (equip: 403 not_owned), equip first (sell:
      // 409 item_in_use), or both read the same row (the later save: 409 conflict).
      const statuses = [sold.status, equipped.status];
      expect(
        statuses.filter((s) => s === 200),
        `round ${round}`,
      ).toHaveLength(1);
      const loser = sold.status === 200 ? equipped : sold;
      expect([403, 409], JSON.stringify(loser.body)).toContain(loser.status);
      expect(loser.written).toBe(0);
      const after = await row();
      const inventory = JSON.parse(after.inventory) as Record<string, number>;
      if (sold.status === 200) {
        expect([after.gold, after.weapon, inventory]).toEqual([SELL['oak_club'], null, {}]);
      } else {
        expect([after.gold, after.weapon, inventory]).toEqual([0, 'oak_club', { oak_club: 1 }]);
      }
      clock.advance(60_000); // keep the change budget out of the way
    }
  });

  it('a sale counts toward the change budget; the refusal writes 0 rows', async () => {
    await setRow({ inventory: bag({ oak_club: 20 }) });
    for (let i = 0; i < 10; i++) {
      expect((await post('/api/sell', { item: 'oak_club' })).status, `sell ${i + 1}`).toBe(200);
    }
    const before = await row();
    const refused = await post('/api/sell', { item: 'oak_club' });
    expect(refused.status).toBe(429);
    expect(refused.body.error).toBe('too_many_actions');
    expect(refused.written).toBe(0);
    expect(await row()).toEqual(before);
    expect((await post('/api/buy', { item: 'oak_club' })).status).toBe(429); // the same budget
  });
});
