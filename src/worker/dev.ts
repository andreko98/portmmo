// Development entry point (wrangler.dev.jsonc, `npm run launch`). Never deployed: wrangler.jsonc
// points at index.ts, which does not import this file. Adds:
// - a game clock that can be moved forward per character (POST /api/dev/clock {"advanceMs": n}),
//   answered only on loopback hosts, so a 2 h idle session can be tested in seconds;
// - an x-portmmo-usage header with D1 rows and Durable Object requests per response (budget bot).
import { handle, type Deps } from './app';
import { fail, json } from './http';
import { readSession, sessionKeys } from './session';

export { ZoneChannel } from './channel';

const offsets = new Map<string, number>();
const deps: Deps = {
  now: (guestId) => Date.now() + (offsets.get(guestId) ?? 0),
  reportUsage: true,
};
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_ADVANCE_MS = 48 * 60 * 60 * 1000;

export default {
  fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/dev/clock') return devClock(request, env, url);
    return handle(request, env, deps);
  },
} satisfies ExportedHandler<Env>;

async function devClock(request: Request, env: Env, url: URL): Promise<Response> {
  if (!LOOPBACK.has(url.hostname)) return fail(404, 'not_found');
  const keys = await sessionKeys(env);
  if (!keys) return fail(503, 'not_configured');
  if (request.method === 'POST' && request.headers.get('Origin') !== url.origin) {
    return fail(403, 'bad_origin');
  }
  const session = await readSession(request, keys);
  if (!session) return fail(401, 'no_session');
  if (request.method === 'POST') {
    const input = (await request.json().catch(() => null)) as { advanceMs?: unknown } | null;
    const advance = input?.advanceMs;
    if (
      typeof advance !== 'number' ||
      !Number.isInteger(advance) ||
      advance < 0 ||
      advance > MAX_ADVANCE_MS
    ) {
      return fail(400, 'bad_advance');
    }
    offsets.set(session.guestId, (offsets.get(session.guestId) ?? 0) + advance);
  }
  return json({ offsetMs: offsets.get(session.guestId) ?? 0 });
}
