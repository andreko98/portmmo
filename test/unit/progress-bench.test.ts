// Benchmark (brief item 6): a 12 h claim must cost about the same CPU as a 1 min claim, both far
// under the 10 ms Workers Free CPU limit. Measured in Node (V8) on this machine: Workers timers do
// not advance during CPU work, so this cannot be measured inside workerd. Production CPU per request
// stays unverified until deploy.
import { describe, expect, it } from 'vitest';
import { computeProgress, type ProgressInput } from '../../src/shared/progress';

const MINUTE = 60 * 1000;
const start = 1_800_000_000_000;
const input = (ms: number): ProgressInput => ({
  level: 1,
  xp: 0,
  zone: 'meadow',
  weapon: null,
  armor: null,
  seed: 99,
  windowStart: start,
  now: start + ms,
});

/** Median and range of the per-call time over `samples` batches of `batch` calls, in microseconds. */
function measure(ms: number, samples = 31, batch = 2000) {
  const per: number[] = [];
  let sink = 0;
  for (let i = 0; i < 200; i++) sink += computeProgress(input(ms)).kills; // warm-up
  for (let s = 0; s < samples; s++) {
    const t0 = performance.now();
    for (let i = 0; i < batch; i++) sink += computeProgress(input(ms + (i % 7))).kills;
    per.push(((performance.now() - t0) * 1000) / batch);
  }
  per.sort((a, b) => a - b);
  return { median: per[Math.floor(samples / 2)]!, min: per[0]!, max: per[samples - 1]!, sink };
}

describe('progress benchmark', () => {
  it('12 h and 1 min claims cost the same order of CPU, far under 10 ms', () => {
    const oneMinute = measure(MINUTE);
    const twelveHours = measure(12 * 60 * MINUTE);
    const r = (x: { median: number; min: number; max: number }) =>
      `median ${x.median.toFixed(2)} us (range ${x.min.toFixed(2)}-${x.max.toFixed(2)} us)`;
    console.log(`bench 1 min claim: ${r(oneMinute)}`);
    console.log(`bench 12 h claim:  ${r(twelveHours)}`);
    console.log(
      `bench ratio 12 h / 1 min (medians): ${(twelveHours.median / oneMinute.median).toFixed(2)}`,
    );
    expect(twelveHours.median).toBeLessThan(1000); // < 1 ms, 10x under the limit
    expect(twelveHours.median / oneMinute.median).toBeLessThan(10);
  });
});
