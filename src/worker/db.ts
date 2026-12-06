// D1 access that counts rows read and written from each result's meta (budget measurement).

export interface Usage {
  d1RowsRead: number;
  d1RowsWritten: number;
  /** Requests this Worker request sent to Durable Objects (channel probes included). */
  doRequests: number;
}

export interface CharacterRow {
  id: string;
  name: string;
  look: string;
  seed: number;
  level: number;
  xp: number;
  gold: number;
  zone: string;
  window_start: number;
  last_claim_at: number;
  weapon: string | null;
  armor: string | null;
  inventory: string;
  rev: number;
  created_at: number;
  /** Channel the character was last admitted to, "<zone>:<n>"; null before the first connection. */
  channel: string | null;
  /** Change budget state (ms): see changeBudget in app.ts. */
  change_tat: number;
  /** No channel admits the character before this time (ms); set when a socket floods a channel. */
  blocked_until: number;
}

export class Db {
  readonly usage: Usage = { d1RowsRead: 0, d1RowsWritten: 0, doRequests: 0 };

  constructor(private readonly d1: D1Database) {}

  private track(meta: D1Meta): void {
    this.usage.d1RowsRead += meta.rows_read ?? 0;
    this.usage.d1RowsWritten += meta.rows_written ?? 0;
  }

  async all<T>(sql: string, ...args: unknown[]): Promise<T[]> {
    const result = await this.d1
      .prepare(sql)
      .bind(...args)
      .all<T>();
    this.track(result.meta);
    return result.results;
  }

  async first<T>(sql: string, ...args: unknown[]): Promise<T | null> {
    return (await this.all<T>(sql, ...args))[0] ?? null;
  }

  /** Runs a write; returns the number of rows it changed. */
  async run(sql: string, ...args: unknown[]): Promise<number> {
    const result = await this.d1
      .prepare(sql)
      .bind(...args)
      .run();
    this.track(result.meta);
    return result.meta.changes ?? 0;
  }

  character(id: string): Promise<CharacterRow | null> {
    return this.first<CharacterRow>('SELECT * FROM characters WHERE id = ?', id);
  }

  /** Records the channel; separate from saveCharacter so it never conflicts with game actions. */
  async setChannel(id: string, channel: string): Promise<void> {
    await this.run('UPDATE characters SET channel = ? WHERE id = ?', channel, id);
  }

  /** Puts back a channel record that a zone change cleared, unless a join recorded a new one since. */
  async restoreChannel(id: string, channel: string): Promise<void> {
    await this.run(
      'UPDATE characters SET channel = ? WHERE id = ? AND channel IS NULL',
      channel,
      id,
    );
  }

  /**
   * Writes the whole row if nobody changed it since it was read (optimistic concurrency). With
   * `forgetChannel` (zone change) the same UPDATE also clears the channel record.
   */
  async saveCharacter(row: CharacterRow, forgetChannel = false): Promise<boolean> {
    const changed = await this.run(
      `UPDATE characters SET level = ?, xp = ?, gold = ?, zone = ?, window_start = ?,
         last_claim_at = ?, weapon = ?, armor = ?, inventory = ?, change_tat = ?, rev = rev + 1
         ${forgetChannel ? ', channel = NULL' : ''}
       WHERE id = ? AND rev = ?`,
      row.level,
      row.xp,
      row.gold,
      row.zone,
      row.window_start,
      row.last_claim_at,
      row.weapon,
      row.armor,
      row.inventory,
      row.change_tat,
      row.id,
      row.rev,
    );
    return changed === 1;
  }
}
