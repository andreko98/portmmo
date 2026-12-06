// Guest sessions (brief A3, item 5): server-generated ids, __Host- cookie, tamper/forgery -> 401,
// key rotation, expiry, Origin checks, and limited guest creation.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { handle } from '../../src/worker/app';
import { sessionKeys, signSession } from '../../src/worker/session';
import { cookieOf, newGuest, prod, request, TestClock } from './helpers';

const OLD_KEY = 'k1:test-older-key-0123456789abcdef01234';
const RETIRED_KEY = 'k0:test-retired-key-0123456789abcdef0123';

async function cookieSignedWith(keyList: string, guestId: string, issuedAt: number) {
  const keys = (await sessionKeys({ ...env, SESSION_KEYS: keyList }))!;
  return signSession(keys, guestId, issuedAt);
}

const nowS = () => Math.floor(Date.now() / 1000);

const dayCount = async () =>
  (
    await env.DB.prepare("SELECT count FROM guest_quota WHERE bucket = 'day'").first<{
      count: number;
    }>()
  )?.count ?? 0;

describe('guest sessions', () => {
  it('Play creates a character with a generated name and a __Host- cookie', async () => {
    const response = await prod('/api/guest', { body: {} });
    expect(response.status).toBe(201);
    expect(response.headers.get('Set-Cookie')).toMatch(
      /^__Host-pm=v1\.k2\.[0-9a-f]{32}\.\d+\.[A-Za-z0-9_-]{43}; Max-Age=2592000; Path=\/; Secure; HttpOnly; SameSite=Lax$/,
    );
    const { state } = (await response.json()) as { state: { name: string; level: number } };
    expect(state.name).toMatch(/^[A-Z][a-z]{3,8}$/);
    expect(state.level).toBe(1);
  });

  it('the cookie loads the same character', async () => {
    const { cookie, state } = await newGuest();
    const response = await prod('/api/me', { cookie });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { state: { name: string } }).state.name).toBe(state.name);
  });

  it('ignores a client-chosen id: the server always generates the guest id', async () => {
    const a = await prod('/api/guest', { body: { id: '0'.repeat(32), guestId: 'f'.repeat(32) } });
    const b = await prod('/api/guest', { body: { id: '0'.repeat(32) } });
    const idA = cookieOf(a).split('.')[2];
    const idB = cookieOf(b).split('.')[2];
    expect(idA).not.toBe('0'.repeat(32));
    expect(idA).not.toBe(idB);
  });

  it('rejects missing, tampered and forged cookies with 401', async () => {
    const { cookie } = await newGuest();
    const [v, kid, id, issued, mac] = cookie.split('.') as [string, string, string, string, string];
    const flip = (s: string, i: number) =>
      s.slice(0, i) + (s[i] === 'a' ? 'b' : 'a') + s.slice(i + 1);
    const otherId = (await newGuest()).cookie.split('.')[2]!;
    const attempts = {
      missing: null,
      garbage: 'hello',
      tamperedId: [v, kid, flip(id, 5), issued, mac].join('.'),
      swappedId: [v, kid, otherId, issued, mac].join('.'),
      tamperedTime: [v, kid, id, String(Number(issued) + 1), mac].join('.'),
      tamperedMac: [v, kid, id, issued, flip(mac, 10)].join('.'),
      otherKid: [v, 'k1', id, issued, mac].join('.'),
      forged: await cookieSignedWith('k2:attacker-key-0123456789abcdef012345678', id, nowS()),
    };
    for (const [name, value] of Object.entries(attempts)) {
      const response = await prod('/api/me', { cookie: value });
      expect(response.status, name).toBe(401);
      expect(await response.json(), name).toEqual({ error: 'no_session' });
    }
  });

  it('every malformed cookie form answers 401, never 5xx, on every session route', async () => {
    const { cookie } = await newGuest();
    const [, , id, issued, mac] = cookie.split('.') as [string, string, string, string, string];
    const v = (...parts: string[]) => `__Host-pm=${parts.join('.')}`;
    const headers = {
      macOneChar: v('v1', 'k2', id, issued, 'a'),
      macFiveChars: v('v1', 'k2', id, issued, 'abcde'),
      macPadded: v('v1', 'k2', id, issued, `${mac}=`),
      macHuge: v('v1', 'k2', id, issued, 'A'.repeat(20_000)),
      macTruncated: v('v1', 'k2', id, issued, mac.slice(0, 10)),
      macEmpty: v('v1', 'k2', id, issued, ''),
      issuedEmpty: v('v1', 'k2', id, '', mac),
      issuedText: v('v1', 'k2', id, 'soon', mac),
      issuedNegative: v('v1', 'k2', id, '-1', mac),
      issuedHuge: v('v1', 'k2', id, '9'.repeat(40), mac),
      idUpper: v('v1', 'k2', id.toUpperCase(), issued, mac),
      idShort: v('v1', 'k2', id.slice(1), issued, mac),
      kidEmpty: v('v1', '', id, issued, mac),
      kidProto: v('v1', '__proto__', id, issued, mac),
      kidUnknownDev: v('v1', 'dev', id, issued, 'a'),
      version2: v('v2', 'k2', id, issued, mac),
      extraPart: v('v1', 'k2', id, issued, mac, 'x'),
      fewParts: v('v1', 'k2', id),
      unicode: v('v1', 'k2', 'ü'.repeat(32), issued, mac),
      percentDots: `__Host-pm=${cookie.replace(/\./g, '%2E')}`,
      nameOnly: '__Host-pm',
      emptyValue: '__Host-pm=',
      noise: '; ; =; __Host-pm=..;',
      reviserProbe: '__Host-pm=v1.dev.00000000000000000000000000000000.1234567890.a',
    };
    for (const [name, Cookie] of Object.entries(headers)) {
      for (const [path, call] of [
        ['/api/me', {}],
        ['/api/claim', { body: {} }],
        ['/api/ws', { headers: { Upgrade: 'websocket' } }],
      ] as const) {
        const response = await prod(path, { ...call, headers: { ...call.headers, Cookie } });
        expect(response.status, `${name} ${path}`).toBe(401);
        expect(await response.json(), `${name} ${path}`).toEqual({ error: 'no_session' });
      }
    }
  });

  it('key rotation: an older listed key still works and is re-signed; a retired key does not', async () => {
    const { cookie } = await newGuest();
    const id = cookie.split('.')[2]!;
    const old = await cookieSignedWith(OLD_KEY, id, nowS());
    const accepted = await prod('/api/me', { cookie: old });
    expect(accepted.status).toBe(200);
    expect(cookieOf(accepted)).toMatch(/^v1\.k2\./);

    const retired = await cookieSignedWith(RETIRED_KEY, id, nowS());
    expect((await prod('/api/me', { cookie: retired })).status).toBe(401);
  });

  it('expires 30 days after issue and renews cookies older than a day', async () => {
    const { cookie } = await newGuest();
    const id = cookie.split('.')[2]!;
    const day = 24 * 60 * 60;
    const expired = await cookieSignedWith(env.SESSION_KEYS!, id, nowS() - 30 * day - 5);
    expect((await prod('/api/me', { cookie: expired })).status).toBe(401);
    const future = await cookieSignedWith(env.SESSION_KEYS!, id, nowS() + 3600);
    expect((await prod('/api/me', { cookie: future })).status).toBe(401);
    const twoDays = await cookieSignedWith(env.SESSION_KEYS!, id, nowS() - 2 * day);
    const renewed = await prod('/api/me', { cookie: twoDays });
    expect(renewed.status).toBe(200);
    expect(Number(cookieOf(renewed).split('.')[3])).toBeGreaterThanOrEqual(nowS() - 5);
  });

  it('rejects state changes and WebSocket upgrades from another or no Origin', async () => {
    const { cookie } = await newGuest();
    for (const origin of [null, 'https://evil.example', 'http://localhost:9999']) {
      for (const path of ['/api/guest', '/api/claim', '/api/zone']) {
        const response = await prod(path, { body: {}, cookie, origin });
        expect(response.status, `${path} ${origin}`).toBe(403);
        expect(await response.json()).toEqual({ error: 'bad_origin' });
      }
      const ws = await prod('/api/ws', { cookie, origin, headers: { Upgrade: 'websocket' } });
      expect(ws.status, `ws ${origin}`).toBe(403);
    }
  });

  it('a valid cookie on Play returns the existing character instead of a new one', async () => {
    const { cookie, state } = await newGuest();
    const again = await prod('/api/guest', { body: {}, cookie });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { state: { name: string } }).state.name).toBe(state.name);
  });

  it('refuses every request when SESSION_KEYS is missing or invalid (deny by default)', async () => {
    const clock = new TestClock();
    for (const SESSION_KEYS of [
      undefined,
      '',
      'short:abc',
      'no-colon-0123456789abcdef0123456789',
    ]) {
      const response = await clock.fetch('/api/guest', { body: {} }, { SESSION_KEYS });
      expect(response.status, String(SESSION_KEYS)).toBe(503);
      expect(await response.json()).toEqual({ error: 'not_configured' });
    }
  });
});

describe('guest creation limits', () => {
  it('limits creations per IP and hour, then answers 429 with Retry-After', async () => {
    const ip = { headers: { 'CF-Connecting-IP': '203.0.113.7' } };
    for (let i = 0; i < 5; i++)
      expect((await prod('/api/guest', { body: {}, ...ip })).status).toBe(201);
    const refused = await prod('/api/guest', { body: {}, ...ip });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await refused.json()).toMatchObject({ error: 'too_many_guests', scope: 'ip' });
    const other = await prod('/api/guest', {
      body: {},
      headers: { 'CF-Connecting-IP': '203.0.113.8' },
    });
    expect(other.status).toBe(201);
  });

  it('limits creations per day across all IPs', async () => {
    const clock = new TestClock();
    const today = await env.DB.prepare("SELECT count FROM guest_quota WHERE bucket = 'day'").first<{
      count: number;
    }>();
    const dayLimit = String((today?.count ?? 0) + 2);
    const call = (i: number) =>
      clock.fetch(
        '/api/guest',
        { body: {}, headers: { 'CF-Connecting-IP': `192.0.2.${i}` } },
        { GUEST_LIMIT_PER_DAY: dayLimit },
      );
    expect((await call(1)).status).toBe(201);
    expect((await call(2)).status).toBe(201);
    const refused = await call(3);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: 'too_many_guests', scope: 'day' });
  });

  it('refused attempts from one IP use none of the day quota and write nothing', async () => {
    const ip = { headers: { 'CF-Connecting-IP': '203.0.113.50' } };
    for (let i = 0; i < 5; i++)
      expect((await prod('/api/guest', { body: {}, ...ip })).status).toBe(201);
    const before = await dayCount();
    for (let i = 0; i < 20; i++) {
      const refused = await handle(request('/api/guest', { body: {}, ...ip }), env, {
        now: Date.now,
        reportUsage: true,
      });
      expect(refused.status).toBe(429);
      expect(JSON.parse(refused.headers.get('x-portmmo-usage')!)).toMatchObject({
        d1RowsWritten: 0,
      });
    }
    expect(await dayCount()).toBe(before);
  });

  it('a limit of 0 closes creation without touching the database', async () => {
    const clock = new TestClock();
    for (const overrides of [{ GUEST_LIMIT_PER_DAY: '0' }, { GUEST_LIMIT_PER_IP_HOUR: '0' }]) {
      const before = await dayCount();
      const response = await clock.fetch(
        '/api/guest',
        { body: {}, headers: { 'CF-Connecting-IP': '203.0.113.60' } },
        overrides,
      );
      expect(response.status, JSON.stringify(overrides)).toBe(429);
      expect(await dayCount()).toBe(before);
    }
  });

  it('answers 503 instead of crashing when the database fails', async () => {
    const clock = new TestClock();
    const broken = {
      prepare: () => {
        throw new Error('D1_ERROR: quota exceeded');
      },
      batch: () => Promise.reject(new Error('D1_ERROR: quota exceeded')),
    } as unknown as D1Database;
    const response = await clock.fetch('/api/guest', { body: {} }, { DB: broken });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'unavailable' });
  });
});
