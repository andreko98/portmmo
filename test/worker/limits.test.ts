// Request-volume limits per character (fix round 2, G2). Zone, gear and shop changes share a budget:
// 10 at once, then one per minute. A refused change writes nothing; "rows written" comes from D1's
// own result meta (the usage header the test clock reports).
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CharacterRow } from '../../src/worker/db';
import { newGuest, TestClock } from './helpers';

let clock: TestClock;
let cookie: string;

const post = async (path: string, body: unknown = {}) => {
  const response = await clock.fetch(path, { body, cookie });
  const usage = JSON.parse(response.headers.get('x-portmmo-usage') ?? 'null') as {
    d1RowsWritten: number;
  };
  return {
    status: response.status,
    retryAfter: response.headers.get('Retry-After'),
    body: (await response.json()) as Record<string, unknown>,
    written: usage.d1RowsWritten,
  };
};
const row = async () =>
  (await env.DB.prepare('SELECT * FROM characters WHERE id = ?')
    .bind(cookie.split('.')[2])
    .first<CharacterRow>())!;
/** Ten accepted zone changes: the whole budget. Ends in town. Leaving the meadow at once is confirmed. */
const spendBudget = async () => {
  for (let i = 0; i < 10; i++) {
    const r = await post('/api/zone', { zone: i % 2 ? 'town' : 'meadow', forfeit: true });
    expect(r.status, `change ${i + 1}`).toBe(200);
    expect(r.written, `change ${i + 1}`).toBe(1);
  }
};

beforeEach(async () => {
  clock = new TestClock();
  ({ cookie } = await newGuest(clock.fetch));
  await env.DB.prepare(
    `UPDATE characters SET gold = 1000, inventory = '{"oak_club":1}' WHERE id = ?`,
  )
    .bind(cookie.split('.')[2])
    .run();
});

describe('change budget (zone, equip, buy)', () => {
  it('allows 10 changes at once, then refuses for a minute and writes 0 rows', async () => {
    await spendBudget();
    const before = await row();
    for (const [path, body] of [
      ['/api/zone', { zone: 'meadow' }],
      ['/api/equip', { slot: 'weapon', item: 'oak_club' }],
      ['/api/buy', { item: 'oak_club' }],
    ] as const) {
      const refused = await post(path, body);
      expect(refused.status, path).toBe(429);
      expect(refused.body, path).toMatchObject({ error: 'too_many_actions' });
      expect(refused.body['retryAfterMs'], path).toBeGreaterThan(59_000);
      expect(refused.body['retryAfterMs'], path).toBeLessThanOrEqual(60_000);
      expect(refused.retryAfter, path).toBe('60');
      expect(refused.written, path).toBe(0);
    }
    expect(await row()).toEqual(before);

    clock.advance(60_000);
    expect((await post('/api/zone', { zone: 'meadow' })).status).toBe(200);
    expect((await post('/api/zone', { zone: 'town', forfeit: true })).status).toBe(429);
  });

  it('refused or no-op requests use none of it; claims keep only their own cooldown', async () => {
    for (let i = 0; i < 20; i++) {
      expect((await post('/api/zone', { zone: 'nowhere' })).status).toBe(400);
      expect((await post('/api/zone', { zone: 'town' })).written).toBe(0); // already there
      expect((await post('/api/equip', { slot: 'weapon', item: 'mole_claw' })).status).toBe(403);
    }
    // Spent on purchases: a zone or gear change pays pending progress and restarts the claim cooldown.
    for (let i = 0; i < 10; i++) {
      expect((await post('/api/buy', { item: 'oak_club' })).status, `buy ${i + 1}`).toBe(200);
    }
    expect((await post('/api/buy', { item: 'oak_club' })).status).toBe(429);
    const claim = await post('/api/claim');
    expect(claim.status).toBe(200);
    expect(claim.written).toBe(1);
  });
});
