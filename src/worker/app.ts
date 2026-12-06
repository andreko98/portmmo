import { fail, json } from './http';

/** Server clock. Production passes Date.now; only tests and the dev entry pass anything else. */
export type Clock = (guestId: string) => number;

export interface Deps {
  now: Clock;
}

export async function handle(request: Request, env: Env, _deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/api/health' && request.method === 'GET') return health(env);
  return fail(404, 'not_found');
}

/** Doctor: the database answers and the last applied migration is known. */
async function health(env: Env): Promise<Response> {
  try {
    const row = await env.DB.prepare(
      'SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1',
    ).first<{
      name: string;
    }>();
    if (!row) return json({ status: 'error', reason: 'no_migrations' }, 503);
    return json({ status: 'ok', migration: row.name });
  } catch {
    return json({ status: 'error', reason: 'database_unavailable' }, 503);
  }
}
