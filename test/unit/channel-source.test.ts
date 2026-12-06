// Static checks on the channel object's source (brief rule 3, items 7 and 8). The runtime tests in
// test/worker/channel.test.ts check behavior; these make sure no timer, alarm or storage call can be
// added to the hot paths without a test failing.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync('src/worker/channel.ts', 'utf8');

/** Source of one class method, from its name to the next method at the same indentation. */
function method(name: string): string {
  const start = source.indexOf(`  override ${name}(`);
  expect(start, `method ${name} not found`).toBeGreaterThan(-1);
  const next = source.slice(start + 1).search(/\n {2}(override |private |async |[a-z]\w*\()/);
  const text = next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);
  return text.replace(/\/\/.*$/gm, ''); // comments may mention what the code must not do
}

describe('channel object source', () => {
  it('has no timers or alarms anywhere', () => {
    expect(source).not.toMatch(/setTimeout|setInterval|setAlarm|\balarm\s*\(|scheduler\.wait/);
  });

  it('stays eligible for hibernation: no waitUntil, no outbound requests, no standard WebSocket API', () => {
    // Durable Object duration is billed only while the object is not eligible (docs/budget.md).
    expect(source).not.toMatch(
      /waitUntil|\.accept\(|addEventListener|cloudflare:sockets|(?<!override )\bfetch\(/,
    );
    expect(source).toContain('this.ctx.acceptWebSocket(');
  });

  it('the emote path (webSocketMessage) touches neither D1 nor object storage', () => {
    const emotePath = method('webSocketMessage');
    expect(emotePath).toContain('serializeAttachment');
    expect(emotePath).not.toMatch(/storage|\bsql\b|\.DB\b|env\.|rememberEmote|fetch\(/);
  });

  it('admission (fetch) has no await, so the cap check and acceptWebSocket are one event', () => {
    const admission = method('fetch');
    expect(admission).toContain('acceptWebSocket');
    expect(admission).not.toMatch(/\bawait\b|async /);
  });
});
