// P5: "Sell All" sells every copy in the bag except the ones the weapon and armor columns point at,
// in town only, at the server's prices (SELL in content.ts), in one conditional save that spends one
// change of the budget. The body is never read. Refusals write 0 rows (D1 meta, the usage header of
// the test clock) and spend no change budget. The server clock is fixed where the budget matters.
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { SELL, SHOP } from '../../src/shared/content';
import { CHANGE_BURST, CHANGE_INTERVAL_MS } from '../../src/worker/app';
import type { CharacterRow } from '../../src/worker/db';
import { newGuest, TestClock, type Call, type ClaimBody } from './helpers';

const T0 = Date.UTC(2026, 11, 13, 12); // fixed server time for every request in this file

let clock: TestClock;
let cookie: string;

type Sold = { items: Record<string, number>; count: number; gold: number };
type Body = ClaimBody & { error?: string; sold?: Sold };

const send = async (path: string, call: Call = {}) => {
  const response = await clock.fetch(path, { body: {}, ...call, cookie });
  const usage = JSON.parse(response.headers.get('x-portmmo-usage') ?? 'null') as {
    d1RowsWritten: number;
  };
  return {
    status: response.status,
    body: (await response.json()) as Body,
    written: usage.d1RowsWritten,
  };
};
const post = (path: string, body: unknown = {}) => send(path, { body });
const sellAll = (call: Call = {}) => send('/api/sell-all', call);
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
const value = (items: Record<string, number>) =>
  Object.entries(items).reduce((sum, [item, n]) => sum + n * SELL[item]!, 0);

beforeEach(async () => {
  clock = new TestClock();
  clock.at = T0;
  ({ cookie } = await newGuest(clock.fetch)); // a new character starts in town with 0 gold
  await setRow({ change_tat: 0 }); // a full change budget at T0
});

describe('sell all in town', () => {
  it('sells every unequipped copy, keeps exactly the equipped copies, pays the sum of SELL prices', async () => {
    const start = {
      copper_hatchet: 3, // equipped weapon: 1 stays, 2 spare copies are sold
      quilted_vest: 1, // equipped armor, last copy: stays
      oak_club: 2,
      riveted_jerkin: 2,
      hopper_fang: 4,
      mole_claw: 1,
      ashweave_coat: 1,
    };
    await setRow({
      gold: 11,
      weapon: 'copper_hatchet',
      armor: 'quilted_vest',
      inventory: bag(start),
    });
    const before = await row();
    const sold = {
      copper_hatchet: 2,
      oak_club: 2,
      riveted_jerkin: 2,
      hopper_fang: 4,
      mole_claw: 1,
      ashweave_coat: 1,
    };
    const gold = value(sold);
    expect(gold).toBe(2 * 200 + 2 * 20 + 2 * 300 + 4 * 25 + 300 + 450); // the content.ts prices

    const result = await sellAll();
    expect(result.status).toBe(200);
    expect(result.written).toBe(1);
    expect(result.body.sold).toEqual({ items: sold, count: 12, gold });
    expect(result.body.claim).toBeNull();
    expect(result.body.state).toMatchObject({
      gold: 11 + gold,
      weapon: 'copper_hatchet',
      armor: 'quilted_vest',
      inventory: { copper_hatchet: 1, quilted_vest: 1 },
      zone: 'town',
    });
    // Persisted: one save, one change spent, nothing else touched.
    const after = await row();
    expect(JSON.parse(after.inventory)).toEqual({ copper_hatchet: 1, quilted_vest: 1 });
    expect(after).toEqual({
      ...before,
      gold: 11 + gold,
      inventory: after.inventory,
      rev: before.rev + 1,
      change_tat: T0 + CHANGE_INTERVAL_MS,
    });
  });

  it('without gear everything is sold and the bag is empty', async () => {
    await setRow({ gold: 0, inventory: bag({ oak_club: 1, mole_claw: 2 }) });
    const result = await sellAll();
    expect(result.status).toBe(200);
    expect(result.body.sold).toEqual({
      items: { oak_club: 1, mole_claw: 2 },
      count: 3,
      gold: 20 + 2 * 300,
    });
    const after = await row();
    expect([after.gold, JSON.parse(after.inventory)]).toEqual([620, {}]);
  });

  it('keeps one copy per equipped slot even when only spares of one item are left', async () => {
    await setRow({
      gold: 0,
      weapon: 'oak_club',
      armor: 'riveted_jerkin',
      inventory: bag({ oak_club: 5, riveted_jerkin: 1 }),
    });
    const result = await sellAll();
    expect(result.status).toBe(200);
    expect(result.body.sold).toEqual({ items: { oak_club: 4 }, count: 4, gold: 80 });
    const after = await row();
    expect([after.gold, after.weapon, after.armor, JSON.parse(after.inventory)]).toEqual([
      80,
      'oak_club',
      'riveted_jerkin',
      { oak_club: 1, riveted_jerkin: 1 },
    ]);
    // Nothing is left to sell now.
    expect((await sellAll()).body.error).toBe('nothing_to_sell');
  });
});

describe('sell all refusals write 0 rows and spend nothing', () => {
  for (const zone of ['meadow', 'ridge']) {
    it(`in the ${zone}: 403 not_in_town, also with a town zone in the query, headers or body`, async () => {
      await setRow({ zone, gold: 3, inventory: bag({ oak_club: 2, mole_claw: 1 }) });
      const before = await row();
      const calls: [string, Call][] = [
        ['/api/sell-all', {}],
        ['/api/sell-all?zone=town', {}],
        ['/api/sell-all', { headers: { 'X-Zone': 'town' } }],
        ['/api/sell-all', { body: { zone: 'town' } }],
      ];
      for (const [path, call] of calls) {
        const refused = await send(path, call);
        const label = `${path} ${JSON.stringify(call)}`;
        expect(refused.status, label).toBe(403);
        expect(refused.body.error, label).toBe('not_in_town');
        expect(refused.written, label).toBe(0);
      }
      expect(await row()).toEqual(before); // gold, bag, zone and change budget unchanged
    });
  }

  const nothing: [string, Partial<CharacterRow>][] = [
    ['an empty bag', { inventory: bag({}) }],
    [
      'only the equipped copies',
      {
        weapon: 'oak_club',
        armor: 'quilted_vest',
        inventory: bag({ oak_club: 1, quilted_vest: 1 }),
      },
    ],
    ['only the equipped weapon', { weapon: 'mole_claw', inventory: bag({ mole_claw: 1 }) }],
  ];
  for (const [label, fields] of nothing) {
    it(`with ${label}: 409 nothing_to_sell`, async () => {
      await setRow({ gold: 9, ...fields });
      const before = await row();
      const refused = await sellAll({ body: { items: { oak_club: 1 }, count: 1 } });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toBe('nothing_to_sell');
      expect(refused.written).toBe(0);
      expect(await row()).toEqual(before);
    });
  }

  it('without a session (401) or from another origin (403) nothing happens', async () => {
    await setRow({ inventory: bag({ oak_club: 2 }) });
    const before = await row();
    const anonymous = await clock.fetch('/api/sell-all', { body: {} });
    expect(anonymous.status).toBe(401);
    const foreign = await clock.fetch('/api/sell-all', {
      body: {},
      cookie,
      origin: 'https://evil.example',
    });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toMatchObject({ error: 'bad_origin' });
    const get = await clock.fetch('/api/sell-all', { cookie });
    expect(get.status).toBe(404);
    expect(await row()).toEqual(before);
  });
});

describe('sell all ignores the client', () => {
  it('a forged price, count, gold, item list, gear or bag in the body, query or headers changes nothing', async () => {
    const start = { oak_club: 3, riveted_jerkin: 1, hopper_fang: 2 };
    const expected = { gold: 7 + 2 * 20 + 300 + 2 * 25, inventory: { oak_club: 1 } };
    const forged: Call[] = [
      {
        body: {
          item: 'mole_claw',
          items: { mole_claw: 99, oak_club: 3 },
          sold: { items: { mole_claw: 99 }, count: 99, gold: 1e9 },
          kept: {},
          price: 1e9,
          prices: { oak_club: 1e9 },
          gold: 1e9,
          count: 99,
          weapon: null,
          armor: 'riveted_jerkin',
          inventory: { mole_claw: 99 },
          zone: 'town',
        },
      },
      { body: ['oak_club', 'riveted_jerkin'] },
      { body: 'x'.repeat(4096) }, // over the 1 KB body limit of the other routes
      { method: 'POST', body: undefined }, // no body at all
      { headers: { 'X-Price': '1000000000', 'X-Gold': '1000000000', 'X-Count': '99' } },
    ];
    for (const [i, call] of forged.entries()) {
      await setRow({ gold: 7, weapon: 'oak_club', armor: null, inventory: bag(start) });
      const path =
        i === 4 ? '/api/sell-all?gold=1e9&price=1e9&count=99&item=mole_claw' : '/api/sell-all';
      const result = await send(path, call);
      const label = `${path} ${JSON.stringify(call).slice(0, 80)}`;
      expect(result.status, label).toBe(200);
      expect(result.body.sold, label).toEqual({
        items: { oak_club: 2, riveted_jerkin: 1, hopper_fang: 2 },
        count: 5,
        gold: expected.gold - 7,
      });
      const after = await row();
      expect(
        { gold: after.gold, inventory: JSON.parse(after.inventory), weapon: after.weapon },
        label,
      ).toEqual({ ...expected, weapon: 'oak_club' });
      expect(after.armor, label).toBeNull();
    }
  });
});

describe('sell all races (sampled)', () => {
  /** Rows written by the accepted requests of a round and the sales they report. */
  type Result = Awaited<ReturnType<typeof send>>;
  const accepted = (results: Result[]) => results.filter((r) => r.status === 200);
  /** Sell All and another request in parallel; odd rounds send the other one first. Results: [Sell All, other]. */
  const pair = async (round: number, other: () => Promise<Result>): Promise<Result[]> => {
    if (round % 2 === 0) return Promise.all([sellAll(), other()]);
    const [b, a] = await Promise.all([other(), sellAll()]);
    return [a, b];
  };

  /**
   * The bookkeeping that must hold after any interleaving: the gold change equals what the bag lost
   * at SELL prices minus what the accepted purchases cost; each sale is paid once (the reported sales
   * add up to it); equipped items are still in the bag; refusals wrote 0 rows.
   */
  const consistent = async (
    label: string,
    start: { gold: number; inventory: Record<string, number> },
    results: Result[],
    bought: Record<string, number> = {},
  ) => {
    const after = await row();
    const inventory = JSON.parse(after.inventory) as Record<string, number>;
    const sold: Record<string, number> = {};
    for (const item of new Set([...Object.keys(start.inventory), ...Object.keys(bought)])) {
      const n = (start.inventory[item] ?? 0) + (bought[item] ?? 0) - (inventory[item] ?? 0);
      expect(n, `${label}: ${item}`).toBeGreaterThanOrEqual(0);
      if (n > 0) sold[item] = n;
    }
    const spent = Object.entries(bought).reduce((sum, [item, n]) => sum + n * SHOP[item]!, 0);
    expect(after.gold, label).toBe(start.gold - spent + value(sold));
    const reported = results.reduce(
      (sum, r) => sum + (r.status === 200 && r.body.sold ? r.body.sold.gold : 0),
      0,
    );
    expect(reported, label).toBe(value(sold));
    for (const slot of ['weapon', 'armor'] as const) {
      if (after[slot])
        expect(inventory[after[slot]] ?? 0, `${label}: ${slot}`).toBeGreaterThanOrEqual(1);
    }
    for (const r of results.filter((r) => r.status !== 200)) {
      expect([403, 409], `${label}: ${JSON.stringify(r.body)}`).toContain(r.status);
      expect(r.written, label).toBe(0);
    }
    return { after, inventory };
  };

  it('20 parallel Sell All requests: exactly one is paid', async () => {
    for (let round = 0; round < 5; round++) {
      const start = { gold: 0, inventory: { oak_club: 3, riveted_jerkin: 2, hopper_fang: 1 } };
      await setRow({
        gold: 0,
        weapon: 'oak_club',
        armor: 'riveted_jerkin',
        inventory: bag(start.inventory),
        change_tat: 0,
      });
      const results = await Promise.all(Array.from({ length: 20 }, () => sellAll()));
      expect(accepted(results), `round ${round}`).toHaveLength(1);
      const { after, inventory } = await consistent(`round ${round}`, start, results);
      expect([after.gold, inventory]).toEqual([
        2 * 20 + 300 + 25,
        { oak_club: 1, riveted_jerkin: 1 },
      ]);
      for (const r of results.filter((r) => r.status !== 200)) {
        expect(['conflict', 'nothing_to_sell']).toContain(r.body.error);
      }
    }
  });

  it('Sell All racing a single sale of a spare copy: each copy is paid at most once', async () => {
    const outcomes = new Set<string>();
    for (let round = 0; round < 12; round++) {
      const start = { gold: 0, inventory: { oak_club: 2, riveted_jerkin: 1 } };
      await setRow({
        gold: 0,
        weapon: 'oak_club',
        armor: null,
        inventory: bag(start.inventory),
        change_tat: 0,
      });
      const results = await pair(round, () => post('/api/sell', { item: 'riveted_jerkin' }));
      expect(accepted(results).length, `round ${round}`).toBeGreaterThanOrEqual(1);
      const { inventory } = await consistent(`round ${round}`, start, results);
      expect(inventory['oak_club'], `round ${round}`).toBeGreaterThanOrEqual(1);
      outcomes.add(results.map((r) => r.body.error ?? r.status).join('/'));
    }
    console.log('sell-all vs sell outcomes (sampled):', [...outcomes].join(', '));
  });

  it('Sell All racing an equip of another weapon: the saved weapon is always kept', async () => {
    const outcomes = new Set<string>();
    for (let round = 0; round < 12; round++) {
      const start = { gold: 0, inventory: { oak_club: 1, copper_hatchet: 1 } };
      await setRow({
        gold: 0,
        weapon: 'oak_club',
        armor: null,
        inventory: bag(start.inventory),
        change_tat: 0,
      });
      const results = await pair(round, () =>
        post('/api/equip', { slot: 'weapon', item: 'copper_hatchet' }),
      );
      expect(accepted(results).length, `round ${round}`).toBeGreaterThanOrEqual(1);
      const { after, inventory } = await consistent(`round ${round}`, start, results);
      expect(after.weapon, `round ${round}`).not.toBeNull();
      expect(inventory[after.weapon!], `round ${round}`).toBe(1);
      outcomes.add(results.map((r) => r.body.error ?? r.status).join('/'));
    }
    console.log('sell-all vs equip outcomes (sampled):', [...outcomes].join(', '));
  });

  it('Sell All racing a purchase: the gold matches the bag', async () => {
    const outcomes = new Set<string>();
    for (let round = 0; round < 12; round++) {
      const start = { gold: 100, inventory: { quilted_vest: 2 } };
      await setRow({
        gold: 100,
        weapon: null,
        armor: 'quilted_vest',
        inventory: bag(start.inventory),
        change_tat: 0,
      });
      const results = await pair(round, () => post('/api/buy', { item: 'oak_club' }));
      expect(accepted(results).length, `round ${round}`).toBeGreaterThanOrEqual(1);
      const bought: Record<string, number> = results[1]!.status === 200 ? { oak_club: 1 } : {};
      await consistent(`round ${round}`, start, results, bought);
      outcomes.add(results.map((r) => r.body.error ?? r.status).join('/'));
    }
    console.log('sell-all vs buy outcomes (sampled):', [...outcomes].join(', '));
  });

  it('Sell All racing a move out of town: a sale is only saved from town, and paid once', async () => {
    const outcomes = new Set<string>();
    for (let round = 0; round < 12; round++) {
      const start = { gold: 0, inventory: { oak_club: 2, mole_claw: 1 } };
      await setRow({
        gold: 0,
        zone: 'town',
        channel: null,
        weapon: 'oak_club',
        armor: null,
        inventory: bag(start.inventory),
        change_tat: 0,
      });
      const results = await pair(round, () => post('/api/zone', { zone: 'meadow' }));
      expect(accepted(results).length, `round ${round}`).toBeGreaterThanOrEqual(1);
      const { after, inventory } = await consistent(`round ${round}`, start, results);
      if (results[0]!.status === 200) {
        expect([after.gold, inventory]).toEqual([20 + 300, { oak_club: 1 }]);
      } else {
        expect([after.gold, inventory, after.zone]).toEqual([0, start.inventory, 'meadow']);
      }
      outcomes.add(results.map((r) => r.body.error ?? r.status).join('/'));
    }
    console.log('sell-all vs zone outcomes (sampled):', [...outcomes].join(', '));
  });

  it('a storm of Sell All, sales, an equip, a purchase and a move keeps the books', async () => {
    for (let round = 0; round < 8; round++) {
      const start = { gold: 50, inventory: { oak_club: 3, quilted_vest: 2, riveted_jerkin: 1 } };
      await setRow({
        gold: 50,
        zone: 'town',
        channel: null,
        weapon: 'oak_club',
        armor: 'quilted_vest',
        inventory: bag(start.inventory),
        change_tat: 0,
      });
      const results = await Promise.all([
        sellAll(),
        sellAll(),
        sellAll(),
        post('/api/sell', { item: 'oak_club' }),
        post('/api/sell', { item: 'riveted_jerkin' }),
        post('/api/equip', { slot: 'armor', item: 'riveted_jerkin' }),
        post('/api/buy', { item: 'oak_club' }),
        post('/api/zone', { zone: 'meadow' }),
      ]);
      const bought: Record<string, number> = results[6]!.status === 200 ? { oak_club: 1 } : {};
      await consistent(`round ${round}`, start, results, bought);
    }
  });
});

/**
 * A D1 binding that runs `between` right before a request's conditional save (the UPDATE with the
 * rev guard), so another request lands between this one's read and its save: the race order is forced
 * instead of sampled.
 */
const writeBetween = (between: () => Promise<unknown>) =>
  ({
    prepare: (sql: string) => {
      const statement = env.DB.prepare(sql);
      if (!sql.includes('rev = rev + 1')) return statement;
      return {
        bind: (...args: unknown[]) => {
          const bound = statement.bind(...args);
          return {
            run: async () => {
              await between();
              return bound.run();
            },
          };
        },
      };
    },
  }) as unknown as D1Database;

describe('sell all and a write between its read and its save (forced order)', () => {
  const start = { gold: 100, inventory: { oak_club: 2, copper_hatchet: 1, riveted_jerkin: 1 } };
  const reset = () =>
    setRow({
      gold: start.gold,
      zone: 'town',
      channel: null,
      weapon: 'oak_club',
      armor: null,
      inventory: bag(start.inventory),
      change_tat: 0,
    });
  const sellAllAfter = (between: () => Promise<unknown>) =>
    clock.fetch('/api/sell-all', { body: {}, cookie }, { DB: writeBetween(between) });
  const competitors: [string, string, unknown, Partial<CharacterRow>][] = [
    [
      'a sale',
      '/api/sell',
      { item: 'riveted_jerkin' },
      { gold: 400, inventory: bag({ oak_club: 2, copper_hatchet: 1 }) },
    ],
    [
      'an equip',
      '/api/equip',
      { slot: 'weapon', item: 'copper_hatchet' },
      { weapon: 'copper_hatchet' },
    ],
    [
      'a purchase',
      '/api/buy',
      { item: 'oak_club' },
      { gold: 60, inventory: bag({ ...start.inventory, oak_club: 3 }) },
    ],
    ['a move', '/api/zone', { zone: 'meadow' }, { zone: 'meadow' }],
    [
      'another Sell All',
      '/api/sell-all',
      {},
      { gold: 100 + 20 + 200 + 300, inventory: bag({ oak_club: 1 }) },
    ],
  ];

  for (const [name, path, body, effect] of competitors) {
    it(`${name} saved first: Sell All answers 409 conflict, writes 0 rows, and ${name} stands`, async () => {
      await reset();
      let competitor: Awaited<ReturnType<typeof post>> | undefined;
      const response = await sellAllAfter(async () => (competitor = await post(path, body)));
      expect(competitor!.status).toBe(200);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'conflict' });
      expect(JSON.parse(response.headers.get('x-portmmo-usage')!).d1RowsWritten).toBe(0);
      const after = await row();
      const expected = {
        gold: start.gold,
        inventory: bag(start.inventory),
        weapon: 'oak_club',
        zone: 'town',
        ...effect,
      };
      expect({
        gold: after.gold,
        inventory: after.inventory,
        weapon: after.weapon,
        zone: after.zone,
      }).toEqual(expected);
    });

    it(`Sell All saved first: ${name} answers 409 conflict and the sale is paid once`, async () => {
      await reset();
      let sold: Awaited<ReturnType<typeof sellAll>> | undefined;
      const response = await clock.fetch(
        path,
        { body, cookie },
        { DB: writeBetween(async () => (sold = await sellAll())) },
      );
      expect(sold!.status).toBe(200);
      expect(sold!.body.sold).toEqual({
        items: { oak_club: 1, copper_hatchet: 1, riveted_jerkin: 1 },
        count: 3,
        gold: 20 + 200 + 300,
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'conflict' });
      const after = await row();
      expect([after.gold, JSON.parse(after.inventory), after.weapon, after.zone]).toEqual([
        100 + 520,
        { oak_club: 1 },
        'oak_club',
        'town',
      ]);
    });
  }
});

describe('sell all and the change budget', () => {
  it('one Sell All spends exactly one change however many items it sells', async () => {
    await setRow({ change_tat: T0 + 3 * CHANGE_INTERVAL_MS, inventory: bag({ oak_club: 40 }) });
    expect((await sellAll()).status).toBe(200);
    expect((await row()).change_tat).toBe(T0 + 4 * CHANGE_INTERVAL_MS);
  });

  it(`after ${CHANGE_BURST} changes it answers 429 with 0 rows, until exactly one interval later`, async () => {
    for (let i = 0; i < CHANGE_BURST; i++) {
      await setRow({ inventory: bag({ oak_club: 2 }) }); // test setup refills the bag only
      const r = await sellAll();
      expect(r.status, `sell all ${i + 1}`).toBe(200);
      expect(r.written, `sell all ${i + 1}`).toBe(1);
    }
    await setRow({ inventory: bag({ oak_club: 2 }) });
    const before = await row();
    const refused = await sellAll();
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({
      error: 'too_many_actions',
      retryAfterMs: CHANGE_INTERVAL_MS,
    });
    expect(refused.written).toBe(0);
    expect(await row()).toEqual(before);
    expect((await post('/api/sell', { item: 'oak_club' })).status).toBe(429); // the same budget
    expect((await post('/api/buy', { item: 'oak_club' })).status).toBe(429);

    clock.at = T0 + CHANGE_INTERVAL_MS - 1; // 1 ms early: still refused
    expect((await sellAll()).body).toMatchObject({ error: 'too_many_actions', retryAfterMs: 1 });
    expect(await row()).toEqual(before);
    clock.at = T0 + CHANGE_INTERVAL_MS; // exactly one interval later: one more change
    const allowed = await sellAll();
    expect(allowed.status).toBe(200);
    expect((await row()).gold).toBe(before.gold + 40);
  });

  it('a refusal (not in town, nothing to sell) spends no budget', async () => {
    for (let i = 0; i < 30; i++) {
      expect((await sellAll()).body.error, `empty ${i}`).toBe('nothing_to_sell');
    }
    await setRow({ zone: 'meadow', inventory: bag({ oak_club: 1 }) });
    for (let i = 0; i < 30; i++) {
      expect((await sellAll()).body.error, `meadow ${i}`).toBe('not_in_town');
    }
    expect((await row()).change_tat).toBe(0);
  });
});
