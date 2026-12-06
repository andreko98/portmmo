// Budget input (brief item 9, A2): Durable Object SQL rows read and written by the only statements
// the channel runs, measured in workerd from each cursor, and the D1 rows of recording a channel
// change. The budget bot multiplies these by the joins, drops, channel changes and "left within 3 s
// of an emote" disconnects it counts.
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { RECENT_EMOTE_SQL } from '../../src/worker/channel';
import { Db } from '../../src/worker/db';

describe('channel SQL cost per operation (local workerd)', () => {
  it('join reads at most 1 row; a disconnect within the cooldown writes a few rows', async () => {
    const stub = env.CHANNEL.get(env.CHANNEL.idFromName('cost:1'));
    const cost = await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const run = (query: string, ...args: unknown[]) => {
        const cursor = sql.exec(query, ...args);
        cursor.toArray();
        return { read: cursor.rowsRead, written: cursor.rowsWritten };
      };
      const add = (a: { read: number; written: number }, b: { read: number; written: number }) => ({
        read: a.read + b.read,
        written: a.written + b.written,
      });
      const leave = (guest: string, at: number) =>
        [
          run(RECENT_EMOTE_SQL.create),
          run(RECENT_EMOTE_SQL.prune, at - 3000),
          run(RECENT_EMOTE_SQL.upsert, guest, at),
        ].reduce(add);
      const firstLeave = leave('a'.repeat(32), 1000);
      const laterLeave = leave('b'.repeat(32), 5000); // prunes the older row
      const joinWithRow = run(RECENT_EMOTE_SQL.select, 'b'.repeat(32));
      const joinWithout = run(RECENT_EMOTE_SQL.select, 'c'.repeat(32));
      return { firstLeave, laterLeave, joinWithRow, joinWithout };
    });
    console.log(`channel-sql-cost ${JSON.stringify(cost)}`);
    expect(cost.joinWithRow.read).toBeLessThanOrEqual(1);
    expect(cost.joinWithout.read).toBeLessThanOrEqual(1);
    expect(cost.laterLeave.written).toBeLessThanOrEqual(4);
  });

  it('recording a channel change (lobby, after a join into another channel) costs one D1 row write', async () => {
    const id = 'd'.repeat(32);
    await env.DB.prepare(
      `INSERT INTO characters (id, name, look, seed, window_start, last_claim_at, created_at)
       VALUES (?, 'Cost', '0,0,0', 1, 0, 0, 0)`,
    )
      .bind(id)
      .run();
    const db = new Db(env.DB);
    await db.setChannel(id, 'meadow:1');
    console.log(`set-channel-cost ${JSON.stringify(db.usage)}`);
    expect(db.usage).toEqual({ d1RowsRead: 1, d1RowsWritten: 1, doRequests: 0 });
  });
});
