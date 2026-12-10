import { env, exports } from 'cloudflare:workers';
import { handle } from '../../src/worker/app';

export const ORIGIN = 'http://localhost';

export interface Call {
  method?: string;
  body?: unknown;
  cookie?: string | null;
  origin?: string | null;
  headers?: Record<string, string>;
}

export function request(path: string, call: Call = {}): Request {
  const headers = new Headers(call.headers);
  const method = call.method ?? (call.body === undefined ? 'GET' : 'POST');
  if (call.origin !== null && (method === 'POST' || path === '/api/ws')) {
    headers.set('Origin', call.origin ?? ORIGIN);
  }
  if (call.cookie) headers.set('Cookie', `__Host-pm=${call.cookie}`);
  if (call.body !== undefined) headers.set('Content-Type', 'application/json');
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
  });
}

/** The production Worker (wrangler.jsonc entry, real clock). */
export function prod(path: string, call: Call = {}): Promise<Response> {
  return exports.default.fetch(request(path, call));
}

/** The same router with a clock the test moves forward (only tests and the dev entry can do this). */
export class TestClock {
  offset = 0;
  /** When set, the server time is exactly this value (for exact edges); otherwise real time + offset. */
  at: number | null = null;
  advance(ms: number): void {
    this.offset += ms;
  }
  fetch = (path: string, call: Call = {}, overrides: Partial<Env> = {}): Promise<Response> =>
    handle(
      request(path, call),
      { ...env, ...overrides },
      {
        now: () => this.at ?? Date.now() + this.offset,
        reportUsage: true, // D1 rows and DO requests per response, from D1 meta
      },
    );
}

/** Cookie value from a Set-Cookie header. */
export function cookieOf(response: Response): string {
  const header = response.headers.get('Set-Cookie') ?? '';
  const match = /^__Host-pm=([^;]+)/.exec(header);
  if (!match) throw new Error(`no session cookie in "${header}"`);
  return match[1]!;
}

let guestCount = 0;

/** Each test guest gets its own IP so that the per-IP creation limit does not interfere. */
export async function newGuest(
  fetcher: (path: string, call?: Call) => Promise<Response> = prod,
  ip = `198.51.${Math.floor(guestCount / 250)}.${guestCount++ % 250}`,
): Promise<{ cookie: string; state: GameState }> {
  const response = await fetcher('/api/guest', { body: {}, headers: { 'CF-Connecting-IP': ip } });
  if (response.status !== 201)
    throw new Error(`guest: ${response.status} ${await response.text()}`);
  const { state } = (await response.json()) as { state: GameState };
  return { cookie: cookieOf(response), state };
}

export interface GameState {
  name: string;
  level: number;
  xp: number;
  gold: number;
  zone: string;
  weapon: string | null;
  armor: string | null;
  inventory: Record<string, number>;
  stats: { atk: number; def: number };
  cooldownMs: number;
  windowStart: number;
  serverNow: number;
  pending: { elapsedMs: number; kills: number; xp: number; gold: number; capped: boolean };
}

export interface ClaimBody {
  claim: {
    elapsedMs: number;
    usedMs: number;
    capped: boolean;
    kills: number;
    xp: number;
    gold: number;
    levels: number;
    drops: Record<string, number>;
  } | null;
  state: GameState;
}
