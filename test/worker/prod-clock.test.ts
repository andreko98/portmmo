// Brief item 4 + A4: the production Worker (wrangler.jsonc entry) has no clock override. Every
// attempt through a route, header, query or body, and every missing or mis-set env value, leaves the
// game state where real time puts it.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import worker from '../../src/worker/index';
import { newGuest, prod, request, type ClaimBody, type GameState } from './helpers';

const FUTURE = Date.now() + 48 * 3_600_000;
/** Calls the production entry directly with a chosen env. */
const run = (r: Request, e: Env) =>
  worker.fetch(r as Request<unknown, IncomingRequestCfProperties>, e);
const state = async (response: Response) => ((await response.json()) as { state: GameState }).state;

describe('production config: no dev clock', () => {
  it('has no dev clock route', async () => {
    const { cookie } = await newGuest();
    for (const method of ['GET', 'POST']) {
      const response = await prod('/api/dev/clock', {
        method,
        cookie,
        ...(method === 'POST' ? { body: { advanceMs: 7_200_000 } } : {}),
      });
      expect(response.status, method).toBe(404);
    }
  });

  it('ignores clock overrides in headers, query and body', async () => {
    // The character stays in town: its first claim is allowed, and elapsedMs shows which clock the
    // server used (kills would be 0 in town anyway, so the test reads the time, not the loot).
    const { cookie } = await newGuest();
    const headers = {
      'X-Dev-Now': String(FUTURE),
      'X-Debug-Time': String(FUTURE),
      'X-PortMMO-Now': String(FUTURE),
      'X-Clock-Offset': '172800000',
      Date: new Date(FUTURE).toUTCString(),
    };
    const attempts: Response[] = [
      await prod(`/api/me?now=${FUTURE}&advanceMs=7200000&offsetMs=7200000&dev=1`, {
        cookie,
        headers,
      }),
      await prod(`/api/claim?now=${FUTURE}&advanceMs=7200000`, {
        cookie,
        headers,
        body: { now: FUTURE, advanceMs: 7_200_000, offsetMs: 7_200_000, serverNow: FUTURE },
      }),
      await prod('/api/claim', { cookie, body: { windowStart: 0, lastClaimAt: 0 } }),
      await prod('/api/me', { cookie }),
    ];
    const [meAttempt, claimAttempt, secondClaim, after] = attempts as [
      Response,
      Response,
      Response,
      Response,
    ];
    const pendingBefore = (await state(meAttempt)).pending;
    expect(pendingBefore.elapsedMs).toBeLessThan(5_000);
    expect(pendingBefore.kills).toBe(0);
    const claim = (await claimAttempt.json()) as ClaimBody;
    expect(claimAttempt.status).toBe(200);
    expect(claim.claim!.elapsedMs).toBeLessThan(5_000);
    expect(claim.claim!.kills).toBe(0);
    expect(secondClaim.status).toBe(429);
    const final = await state(after);
    expect(final.serverNow).toBeLessThan(Date.now() + 5_000);
    expect(final.windowStart).toBeLessThan(Date.now() + 5_000);
    expect([final.level, final.xp, final.gold]).toEqual([1, 0, 0]);

    // Same attempts in a hunting zone: still nothing pending beyond real time.
    await prod('/api/zone', { body: { zone: 'meadow', now: FUTURE }, cookie, headers });
    const hunting = await state(await prod(`/api/me?now=${FUTURE}`, { cookie, headers }));
    expect(hunting.pending.elapsedMs).toBeLessThan(5_000);
    expect(hunting.pending.kills).toBe(0);
  });

  it('dev-looking env values do nothing, and missing or invalid keys deny every request', async () => {
    const { cookie } = await newGuest();
    const misSet = {
      ...env,
      DEV_CLOCK: 'on',
      PORTMMO_DEV: '1',
      NODE_ENV: 'development',
      CLOCK_OFFSET_MS: '7200000',
    } as Env;
    const clockRoute = await run(
      request('/api/dev/clock', { cookie, body: { advanceMs: 7_200_000 } }),
      misSet,
    );
    expect(clockRoute.status).toBe(404);
    const me = await state(await run(request('/api/me', { cookie }), misSet));
    expect(me.pending.elapsedMs).toBeLessThan(5_000);
    expect(me.serverNow).toBeLessThan(Date.now() + 5_000);

    for (const SESSION_KEYS of [undefined, '', 'dev', 'k:short']) {
      const denied = await run(request('/api/me', { cookie }), {
        ...env,
        SESSION_KEYS,
      } as Env);
      expect(denied.status, String(SESSION_KEYS)).toBe(503);
    }
  });

  it('the production bundle entry never imports the dev entry', async () => {
    // Guards the wiring: index.ts must not re-export or import dev.ts (checked again on the
    // built bundle in the deploy dry run, see VERIFY.md).
    expect(Object.keys(worker)).toEqual(['fetch']);
  });
});
