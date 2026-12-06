// Game rules on a character row. Pure functions: the caller reads the row, applies one of these and
// saves it with Db.saveCharacter (conditional on rev, so concurrent requests cannot both apply).
import { PALETTE } from '../shared/content';
import {
  CLAIM_COOLDOWN_MS,
  computeProgress,
  MAX_STACK,
  stats,
  xpToNext,
  type ProgressResult,
} from '../shared/progress';
import type { CharacterRow } from './db';

const SYLLABLES = [
  'ka', 'ri', 'lo', 'ma', 'ven', 'to', 'sa', 'mi', 'ru', 'ne',
  'da', 'lio', 'vi', 'ta', 'zo', 'fen', 'ba', 'ki', 'nor', 'el',
]; // prettier-ignore

function randomInt(max: number): number {
  return crypto.getRandomValues(new Uint32Array(1))[0]! % max;
}

export function generateName(): string {
  const count = 2 + randomInt(2);
  const name = Array.from({ length: count }, () => SYLLABLES[randomInt(SYLLABLES.length)]).join('');
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export function newCharacter(id: string, now: number): CharacterRow {
  const look = [PALETTE.skin, PALETTE.hair, PALETTE.tunic].map((p) => randomInt(p.length));
  return {
    id,
    name: generateName(),
    look: look.join(','),
    seed: crypto.getRandomValues(new Uint32Array(1))[0]!,
    level: 1,
    xp: 0,
    gold: 0,
    zone: 'town',
    window_start: now,
    last_claim_at: 0,
    weapon: null,
    armor: null,
    inventory: '{}',
    rev: 0,
    created_at: now,
  };
}

export function inventoryOf(row: CharacterRow): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(row.inventory);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function progressOf(row: CharacterRow, now: number): ProgressResult {
  return computeProgress({
    level: row.level,
    xp: row.xp,
    zone: row.zone,
    weapon: row.weapon,
    armor: row.armor,
    seed: row.seed,
    windowStart: row.window_start,
    now,
  });
}

export function cooldownLeft(row: CharacterRow, now: number): number {
  return Math.max(0, row.last_claim_at + CLAIM_COOLDOWN_MS - now);
}

export interface ClaimSummary {
  elapsedMs: number;
  usedMs: number;
  capped: boolean;
  kills: number;
  xp: number;
  gold: number;
  levels: number;
  drops: Record<string, number>;
}

/** Pays the window [window_start, now) and starts the next one. Call only when cooldownLeft is 0. */
export function settle(row: CharacterRow, now: number): { row: CharacterRow; claim: ClaimSummary } {
  const p = progressOf(row, now);
  const inventory = inventoryOf(row);
  const kept: Record<string, number> = {};
  for (const [item, count] of Object.entries(p.drops)) {
    const before = inventory[item] ?? 0;
    inventory[item] = Math.min(MAX_STACK, before + count);
    if (inventory[item] > before) kept[item] = inventory[item] - before;
  }
  return {
    row: {
      ...row,
      level: p.level,
      xp: p.xp,
      gold: row.gold + p.goldGained,
      inventory: JSON.stringify(inventory),
      window_start: now - p.leftoverMs,
      last_claim_at: now,
    },
    claim: {
      elapsedMs: p.elapsedMs,
      usedMs: p.usedMs,
      capped: p.capped,
      kills: p.kills,
      xp: p.xpGained,
      gold: p.goldGained,
      levels: p.level - row.level,
      drops: kept,
    },
  };
}

/**
 * Applies pending progress before a change that would alter it (zone, gear): paid in full when the
 * cooldown allows a claim, otherwise the window restarts now (under a minute of progress is lost).
 */
export function settleBeforeChange(
  row: CharacterRow,
  now: number,
): { row: CharacterRow; claim: ClaimSummary | null } {
  if (cooldownLeft(row, now) === 0) return settle(row, now);
  return { row: { ...row, window_start: now }, claim: null };
}

export function publicState(row: CharacterRow, now: number) {
  const p = progressOf(row, now);
  const look = row.look.split(',').map(Number);
  return {
    name: row.name,
    look,
    level: row.level,
    xp: row.xp,
    xpToNext: xpToNext(row.level),
    gold: row.gold,
    zone: row.zone,
    weapon: row.weapon,
    armor: row.armor,
    inventory: inventoryOf(row),
    stats: stats(row.level, row.weapon, row.armor),
    serverNow: now,
    windowStart: row.window_start,
    cooldownMs: cooldownLeft(row, now),
    pending: {
      elapsedMs: p.elapsedMs,
      capped: p.capped,
      kills: p.kills,
      xp: p.xpGained,
      gold: p.goldGained,
    },
  };
}

export type PublicState = ReturnType<typeof publicState>;
