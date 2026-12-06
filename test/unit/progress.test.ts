import { describe, expect, it } from 'vitest';
import { ZONES } from '../../src/shared/content';
import {
  computeProgress,
  killRate,
  OFFLINE_CAP_MS,
  stats,
  xpToNext,
  type ProgressInput,
} from '../../src/shared/progress';

const HOUR = 60 * 60 * 1000;
const base: ProgressInput = {
  level: 1,
  xp: 0,
  zone: 'meadow',
  weapon: null,
  armor: null,
  seed: 12345,
  windowStart: 1_800_000_000_000,
  now: 1_800_000_000_000 + 2 * HOUR,
};

/** Reference: replays the window one kill at a time (what the formula must equal, without the loop). */
function replay(input: ProgressInput) {
  const zone = ZONES[input.zone]!;
  let t = 0;
  const limit = Math.min(input.now - input.windowStart, OFFLINE_CAP_MS);
  let level = input.level;
  let xp = input.xp;
  let kills = 0;
  let gold = 0;
  for (;;) {
    const rate = killRate(zone, level, stats(level, input.weapon, input.armor))!;
    if (t + rate.ms > limit) break;
    t += rate.ms;
    kills += 1;
    gold += rate.gold;
    xp += rate.xp;
    if (xp >= xpToNext(level)) {
      xp -= xpToNext(level);
      level += 1;
    }
  }
  return { kills, level, xp, gold: Math.floor(gold), usedMs: t };
}

describe('computeProgress', () => {
  it('equals a kill-by-kill replay of the same window, in both hunting zones', () => {
    const starts = [
      { zone: 'meadow', level: 1, weapon: null, armor: null },
      { zone: 'ridge', level: 5, weapon: 'hopper_fang', armor: 'quilted_vest' },
    ];
    for (const start of starts) {
      for (const hours of [0.05, 0.5, 2, 6, 12]) {
        const input = { ...base, ...start, now: base.windowStart + hours * HOUR };
        const result = computeProgress(input);
        const expected = replay(input);
        expect(
          { kills: result.kills, level: result.level, xp: result.xp, gold: result.goldGained },
          `${start.zone} ${hours} h`,
        ).toEqual({
          kills: expected.kills,
          level: expected.level,
          xp: expected.xp,
          gold: expected.gold,
        });
        expect(result.usedMs).toBe(expected.usedMs);
      }
    }
  });

  it('is deterministic: same inputs and seed give the same result', () => {
    const runs = Array.from({ length: 5 }, () => computeProgress({ ...base, now: base.now + 7 }));
    for (const run of runs) expect(run).toEqual(runs[0]);
  });

  it('pays 2 h at level 1 in the meadow: levels, xp, gold and the item drop', () => {
    const result = computeProgress(base);
    expect(result.kills).toBeGreaterThan(400);
    expect(result.level).toBeGreaterThanOrEqual(4);
    expect(result.goldGained).toBe(result.kills * 2);
    expect(result.drops['hopper_fang']).toBeGreaterThanOrEqual(Math.floor(result.kills * 0.006));
  });

  it('caps offline progress at 12 h', () => {
    const twelve = computeProgress({ ...base, now: base.windowStart + 12 * HOUR });
    const thirty = computeProgress({ ...base, now: base.windowStart + 30 * HOUR });
    expect(thirty.capped).toBe(true);
    expect(twelve.capped).toBe(false);
    expect(thirty.kills).toBe(twelve.kills);
    expect(thirty.xpGained).toBe(twelve.xpGained);
    expect(thirty.goldGained).toBe(twelve.goldGained);
    expect(thirty.usedMs).toBeLessThanOrEqual(OFFLINE_CAP_MS);
  });

  it('keeps the unfinished kill unpaid; used + leftover = the paid window', () => {
    const result = computeProgress({ ...base, now: base.windowStart + 12_345_678 });
    const rate = killRate(ZONES['meadow']!, result.level, stats(result.level, null, null))!;
    expect(result.leftoverMs).toBeLessThan(rate.ms);
    expect(result.usedMs + result.leftoverMs).toBe(12_345_678);
  });

  it('pays the same in two claims as in one (the leftover carries over), in both zones', () => {
    for (const start of [
      { zone: 'meadow', level: 1 },
      { zone: 'meadow', level: 7 }, // above the zone's levels: reduced XP
      { zone: 'ridge', level: 5 },
    ]) {
      const from = { ...base, ...start, now: base.windowStart + 9 * HOUR };
      const whole = computeProgress(from);
      const first = computeProgress({ ...from, now: base.windowStart + 4 * HOUR });
      const second = computeProgress({
        ...from,
        level: first.level,
        xp: first.xp,
        windowStart: base.windowStart + 4 * HOUR - first.leftoverMs,
      });
      const label = `${start.zone} from level ${start.level}`;
      expect(first.kills + second.kills, label).toBe(whole.kills);
      expect(first.xpGained + second.xpGained, label).toBe(whole.xpGained);
      expect(first.goldGained + second.goldGained, label).toBe(whole.goldGained);
      expect([second.level, second.xp], label).toEqual([whole.level, whole.xp]);
    }
  });

  it('pays nothing in town and nothing for an empty window', () => {
    expect(computeProgress({ ...base, zone: 'town' }).kills).toBe(0);
    const empty = computeProgress({ ...base, now: base.windowStart });
    expect([empty.kills, empty.xpGained, empty.goldGained]).toEqual([0, 0, 0]);
  });

  it('a better weapon kills faster', () => {
    const plain = computeProgress(base);
    const armed = computeProgress({ ...base, weapon: 'hopper_fang' });
    expect(armed.kills).toBeGreaterThan(plain.kills);
  });
});
