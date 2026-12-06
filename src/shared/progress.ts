// Idle progress by formula. The server calls computeProgress once per claim; the cost depends on the
// number of level-ups in the window (at most MAX_LEVEL loop turns), not on its length.
import { ITEMS, ZONES, type Monster, type Zone } from './content';

export const OFFLINE_CAP_MS = 12 * 60 * 60 * 1000;
export const CLAIM_COOLDOWN_MS = 60 * 1000;
export const MAX_LEVEL = 20;
export const MAX_STACK = 99;

const SEARCH_MS = 6000;
const HIT_MS = 2000;
const REGEN_HP_PER_S = 2;

export function xpToNext(level: number): number {
  return 100 * level * level;
}

export interface Stats {
  atk: number;
  def: number;
}

export function stats(level: number, weapon: string | null, armor: string | null): Stats {
  const w = weapon ? ITEMS[weapon] : undefined;
  const a = armor ? ITEMS[armor] : undefined;
  return {
    atk: 4 + 2 * (level - 1) + (w?.atk ?? 0) + (a?.atk ?? 0),
    def: 1 + (level - 1) + (w?.def ?? 0) + (a?.def ?? 0),
  };
}

/** One fight against one monster: search for it, hit it until it dies, rest to heal the damage. */
export interface FightPlan {
  searchMs: number;
  hits: number;
  hitMs: number;
  restMs: number;
}

export function fightPlan(m: Monster, s: Stats): FightPlan {
  const hits = Math.ceil(m.hp / s.atk);
  const damageTaken = hits * Math.max(1, m.atk - s.def);
  const restMs = Math.ceil((damageTaken / REGEN_HP_PER_S) * 1000);
  return { searchMs: SEARCH_MS, hits, hitMs: HIT_MS, restMs };
}

export interface KillRate {
  /** Average time per kill, searching and resting included. */
  ms: number;
  xp: number;
  gold: number;
}

/**
 * Expected values per kill in a zone, as a weighted average over its monsters. XP and gold per kill
 * are rounded down to whole points, so a window pays the same whether it is claimed at once or in
 * parts, and the result equals a kill-by-kill replay exactly.
 */
export function killRate(zone: Zone, level: number, s: Stats): KillRate | null {
  if (zone.monsters.length === 0) return null;
  let ms = 0;
  let xp = 0;
  let gold = 0;
  for (const m of zone.monsters) {
    const f = fightPlan(m, s);
    ms += m.weight * (f.searchMs + f.hits * f.hitMs + f.restMs);
    xp += m.weight * m.xp;
    gold += m.weight * m.gold;
  }
  const over = level - zone.maxLevel;
  if (over > 0) xp *= Math.max(0.2, 1 - 0.25 * over);
  return { ms: Math.round(ms), xp: Math.floor(xp + 1e-9), gold: Math.floor(gold + 1e-9) };
}

export interface ProgressInput {
  level: number;
  /** xp inside the current level */
  xp: number;
  zone: string;
  weapon: string | null;
  armor: string | null;
  seed: number;
  windowStart: number;
  now: number;
}

export interface ProgressResult {
  /** Time since the window started, before the 12 h cap. */
  elapsedMs: number;
  /** Time that the claim pays for (elapsed, capped at 12 h, minus the unfinished kill). */
  usedMs: number;
  /** Time of an unfinished kill; it stays unpaid and starts the next window. */
  leftoverMs: number;
  capped: boolean;
  kills: number;
  xpGained: number;
  goldGained: number;
  level: number;
  xp: number;
  drops: Record<string, number>;
}

/** Same inputs give the same result: the only randomness is a PRNG seeded from the inputs. */
export function computeProgress(input: ProgressInput): ProgressResult {
  const zone = ZONES[input.zone];
  const elapsedMs = Math.max(0, input.now - input.windowStart);
  const cappedMs = Math.min(elapsedMs, OFFLINE_CAP_MS);
  const result: ProgressResult = {
    elapsedMs,
    usedMs: 0,
    leftoverMs: 0,
    capped: elapsedMs > OFFLINE_CAP_MS,
    kills: 0,
    xpGained: 0,
    goldGained: 0,
    level: input.level,
    xp: input.xp,
    drops: {},
  };
  if (!zone || zone.monsters.length === 0) return result;

  let remaining = cappedMs;
  let level = input.level;
  let xp = input.xp;
  let kills = 0;
  let xpGained = 0;
  let gold = 0;
  for (let turn = 0; turn <= MAX_LEVEL; turn++) {
    const rate = killRate(zone, level, stats(level, input.weapon, input.armor));
    if (!rate) break;
    if (level >= MAX_LEVEL) {
      const k = Math.floor(remaining / rate.ms);
      kills += k;
      remaining -= k * rate.ms;
      gold += k * rate.gold;
      break;
    }
    const need = xpToNext(level) - xp;
    const killsToLevel = Math.ceil(need / rate.xp);
    if (killsToLevel * rate.ms <= remaining) {
      const gained = killsToLevel * rate.xp;
      kills += killsToLevel;
      remaining -= killsToLevel * rate.ms;
      gold += killsToLevel * rate.gold;
      xpGained += gained;
      xp = xp + gained - xpToNext(level);
      level += 1;
      continue;
    }
    const k = Math.floor(remaining / rate.ms);
    const gained = k * rate.xp;
    kills += k;
    remaining -= k * rate.ms;
    gold += k * rate.gold;
    xpGained += gained;
    xp += gained;
    break;
  }

  result.usedMs = cappedMs - remaining;
  result.leftoverMs = remaining;
  result.kills = kills;
  result.xpGained = xpGained;
  result.goldGained = gold;
  result.level = level;
  result.xp = xp;
  result.drops = rollDrops(
    zone,
    kills,
    mulberry32(hash32(input.seed, input.windowStart, cappedMs)),
  );
  return result;
}

/** Expected drops per item, plus one seeded draw for the fractional part. */
function rollDrops(zone: Zone, kills: number, random: () => number): Record<string, number> {
  const perKill = new Map<string, number>();
  for (const m of zone.monsters) {
    for (const d of m.drops) perKill.set(d.item, (perKill.get(d.item) ?? 0) + m.weight * d.chance);
  }
  const drops: Record<string, number> = {};
  for (const [item, chance] of [...perKill].sort(([a], [b]) => a.localeCompare(b))) {
    const expected = kills * chance;
    const count = Math.floor(expected) + (random() < expected - Math.floor(expected) ? 1 : 0);
    if (count > 0) drops[item] = count;
  }
  return drops;
}

/** FNV-1a over the 32-bit halves of each number. */
export function hash32(...parts: number[]): number {
  let h = 0x811c9dc5;
  for (const part of parts) {
    for (const word of [part >>> 0, Math.floor(part / 2 ** 32) >>> 0]) {
      for (let shift = 0; shift < 32; shift += 8) {
        h ^= (word >>> shift) & 0xff;
        h = Math.imul(h, 0x01000193);
      }
    }
  }
  return h >>> 0;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
