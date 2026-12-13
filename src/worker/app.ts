import { ITEMS, SELL, SHOP, ZONES } from '../shared/content';
import { MAX_STACK } from '../shared/progress';
import { planSellAll } from '../shared/trade';
import { EMOTE_COOLDOWN_MS } from './channel';
import { Db, type CharacterRow } from './db';
import {
  cooldownLeft,
  inventoryOf,
  newCharacter,
  publicState,
  settle,
  settleBeforeChange,
} from './game';
import { fail, json } from './http';
import { joinChannel } from './lobby';
import {
  ipBucket,
  newGuestId,
  readSession,
  sessionCookie,
  sessionKeys,
  signSession,
  type Session,
} from './session';

/** Game clock per character. Production passes Date.now; only tests and the dev entry differ. */
export type Clock = (guestId: string) => number;

export interface Deps {
  now: Clock;
  /** Dev only: report D1 rows and Durable Object requests per response (budget measurement). */
  reportUsage?: boolean;
}

interface Context {
  request: Request;
  env: Env;
  deps: Deps;
  db: Db;
  keys: NonNullable<Awaited<ReturnType<typeof sessionKeys>>>;
}

const MAX_BODY_BYTES = 1024;

/** Zone, gear and shop changes: CHANGE_BURST at once, then one per CHANGE_INTERVAL_MS. */
export const CHANGE_BURST = 10;
export const CHANGE_INTERVAL_MS = 60_000;

/**
 * Spends one change from the character's budget (generic cell rate algorithm on change_tat). Returns
 * the row to save, or a 429 answer when the budget is empty; then nothing is written.
 */
function changeBudget(row: CharacterRow, now: number): CharacterRow | Response {
  const tat = Math.max(row.change_tat, now) + CHANGE_INTERVAL_MS;
  const retryAfterMs = tat - now - CHANGE_BURST * CHANGE_INTERVAL_MS;
  if (retryAfterMs > 0) {
    return json({ error: 'too_many_actions', retryAfterMs }, 429, {
      'Retry-After': String(Math.ceil(retryAfterMs / 1000)),
    });
  }
  return { ...row, change_tat: tat };
}

export async function handle(request: Request, env: Env, deps: Deps): Promise<Response> {
  const db = new Db(env.DB);
  let response: Response;
  try {
    response = await route(request, env, deps, db);
  } catch (error) {
    console.error('request failed', error);
    response = fail(503, 'unavailable');
  }
  if (deps.reportUsage && response.status !== 101) {
    response.headers.set('x-portmmo-usage', JSON.stringify(db.usage));
  }
  return response;
}

async function route(request: Request, env: Env, deps: Deps, db: Db): Promise<Response> {
  const url = new URL(request.url);
  const key = `${request.method} ${url.pathname}`;
  if (key === 'GET /api/health') return health(db);

  const keys = await sessionKeys(env);
  if (!keys) return fail(503, 'not_configured');
  const isWebSocket = url.pathname === '/api/ws';
  if ((request.method === 'POST' || isWebSocket) && request.headers.get('Origin') !== url.origin) {
    return fail(403, 'bad_origin');
  }
  const c: Context = { request, env, deps, db, keys };
  switch (key) {
    case 'POST /api/guest':
      return createGuest(c);
    case 'GET /api/me':
      return withCharacter(c, async (row, session) =>
        json({ state: publicState(row, deps.now(row.id)) }, 200, await renewal(c, session)),
      );
    case 'POST /api/claim':
      return withCharacter(c, (row) => claim(c, row));
    case 'POST /api/zone':
      return withCharacter(c, (row) => changeZone(c, row));
    case 'POST /api/equip':
      return withCharacter(c, (row) => equip(c, row));
    case 'POST /api/buy':
      return withCharacter(c, (row) => buy(c, row));
    case 'POST /api/sell':
      return withCharacter(c, (row) => sell(c, row));
    case 'POST /api/sell-all':
      return withCharacter(c, (row) => sellAll(c, row));
    case 'GET /api/ws':
      return withCharacter(c, (row) => joinChannel(request, env, row, db, deps.reportUsage));
  }
  return fail(404, 'not_found');
}

/** Doctor: the database answers and the last applied migration is known. */
async function health(db: Db): Promise<Response> {
  try {
    const row = await db.first<{ name: string }>(
      'SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1',
    );
    if (!row) return json({ status: 'error', reason: 'no_migrations' }, 503);
    return json({ status: 'ok', migration: row.name });
  } catch {
    return json({ status: 'error', reason: 'database_unavailable' }, 503);
  }
}

async function withCharacter(
  c: Context,
  action: (row: CharacterRow, session: Session) => Promise<Response>,
): Promise<Response> {
  const session = await readSession(c.request, c.keys);
  if (!session) return fail(401, 'no_session');
  const row = await c.db.character(session.guestId);
  if (!row) return fail(401, 'no_session');
  return action(row, session);
}

/** Re-issues the cookie with the current key when it was signed by an older key or is over a day old. */
async function renewal(c: Context, session: Session): Promise<HeadersInit> {
  if (!session.renew) return {};
  const value = await signSession(c.keys, session.guestId, Math.floor(Date.now() / 1000));
  return { 'Set-Cookie': sessionCookie(value) };
}

/** Reads a small JSON object body. Fields other than the ones a route asks for are ignored. */
async function body(request: Request): Promise<Record<string, unknown> | null> {
  if (!request.headers.get('Content-Type')?.startsWith('application/json')) return null;
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function limit(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * Takes one slot of a quota bucket atomically: returns the new count, or no row (and writes nothing)
 * when the bucket is already full in this period. A new period starts again at 1.
 */
const QUOTA_TAKE = `INSERT INTO guest_quota (bucket, period, count) VALUES (?, ?, 1)
  ON CONFLICT(bucket) DO UPDATE SET
    count = CASE WHEN period = excluded.period THEN count + 1 ELSE 1 END,
    period = excluded.period
  WHERE period <> excluded.period OR count < ?
  RETURNING count`;

/** "Play": returns the cookie's character, or creates one within the per-day and per-IP limits. */
async function createGuest(c: Context): Promise<Response> {
  const { request, env, deps, db, keys } = c;
  const existing = await readSession(request, keys);
  if (existing) {
    const row = await db.character(existing.guestId);
    if (row) {
      return json({ state: publicState(row, deps.now(row.id)) }, 200, await renewal(c, existing));
    }
  }
  const realNow = Date.now();
  const hour = Math.floor(realNow / 3_600_000);
  const day = Math.floor(hour / 24);
  const refuse = (scope: 'day' | 'ip') => {
    const periodMs = scope === 'day' ? 86_400_000 : 3_600_000;
    const period = scope === 'day' ? day : hour;
    const retryAfterS = Math.ceil(((period + 1) * periodMs - realNow) / 1000);
    return json({ error: 'too_many_guests', scope, retryAfterS }, 429, {
      'Retry-After': String(retryAfterS),
    });
  };
  // The IP slot is taken first, so attempts refused per IP never use the shared day quota, and a
  // full bucket costs a read and no write.
  const perDay = limit(env.GUEST_LIMIT_PER_DAY, 1000);
  const perIp = limit(env.GUEST_LIMIT_PER_IP_HOUR, 5);
  if (perDay === 0) return refuse('day');
  if (perIp === 0) return refuse('ip');
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const ipSlot = await db.first(QUOTA_TAKE, `ip:${await ipBucket(keys, ip)}`, hour, perIp);
  if (!ipSlot) return refuse('ip');
  const daySlot = await db.first(QUOTA_TAKE, 'day', day, perDay);
  if (!daySlot) return refuse('day');
  const id = newGuestId();
  const row = newCharacter(id, deps.now(id));
  await db.run(
    `INSERT INTO characters (id, name, look, seed, level, xp, gold, zone, window_start,
       last_claim_at, weapon, armor, inventory, rev, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.name,
    row.look,
    row.seed,
    row.level,
    row.xp,
    row.gold,
    row.zone,
    row.window_start,
    row.last_claim_at,
    row.weapon,
    row.armor,
    row.inventory,
    row.rev,
    row.created_at,
  );
  const cookie = await signSession(keys, id, Math.floor(realNow / 1000));
  return json({ state: publicState(row, deps.now(id)) }, 201, {
    'Set-Cookie': sessionCookie(cookie),
  });
}

/** Pays the unpaid window once. The body is ignored: amounts and times come from the server. */
async function claim(c: Context, row: CharacterRow): Promise<Response> {
  const now = c.deps.now(row.id);
  const wait = cooldownLeft(row, now);
  if (wait > 0) {
    return json({ error: 'cooldown', retryAfterMs: wait, state: publicState(row, now) }, 429);
  }
  const { row: next, claim } = settle(row, now);
  if (!(await c.db.saveCharacter(next))) return fail(409, 'conflict');
  return json({ claim, state: publicState(next, now) });
}

async function changeZone(c: Context, row: CharacterRow): Promise<Response> {
  const input = await body(c.request);
  const zone = input?.['zone'];
  if (typeof zone !== 'string' || !Object.hasOwn(ZONES, zone)) return fail(400, 'bad_zone');
  const now = c.deps.now(row.id);
  if (zone === row.zone) return json({ claim: null, state: publicState(row, now) });
  const settled = settleBeforeChange(row, now);
  // The level after paying pending progress counts; when it is too low nothing is saved.
  const minLevel = ZONES[zone]!.minLevel;
  if (settled.row.level < minLevel) return fail(403, 'level_too_low', { minLevel });
  const next = changeBudget({ ...settled.row, zone }, now);
  if (next instanceof Response) return next;
  // Leaving a hunting zone before the claim interval loses the progress since the last claim: only
  // with an explicit confirmation (the client's dialog). Town has no monsters, so nothing to lose.
  const wait = cooldownLeft(row, now);
  if (wait > 0 && (ZONES[row.zone]?.monsters.length ?? 0) > 0 && input?.['forfeit'] !== true) {
    const state = publicState(row, now);
    return json({ error: 'would_forfeit', retryAfterMs: wait, lost: state.pending, state }, 409);
  }
  // The channel record is cleared in the same write, so the next join does not drop it again.
  if (!(await c.db.saveCharacter(next, true))) return fail(409, 'conflict');
  await leaveOldChannel(c, row);
  return json({ claim: settled.claim, state: publicState(next, now) });
}

/**
 * After a zone change the character must not stay present in its old zone's channel. The save
 * cleared the channel record; it is put back (1 more write) only when the next join must still ask
 * the old channel: the drop failed, or the player sent an emote there less than 3 s ago, whose time
 * the join's drop carries to the new channel so the emote limit holds.
 */
async function leaveOldChannel(c: Context, row: CharacterRow): Promise<void> {
  if (!row.channel) return;
  c.db.usage.doRequests += 1;
  let askAgain: boolean;
  try {
    const lastEmoteAt = await c.env.CHANNEL.get(c.env.CHANNEL.idFromName(row.channel)).drop(row.id);
    askAgain = Date.now() - lastEmoteAt < EMOTE_COOLDOWN_MS;
  } catch (error) {
    console.error('could not remove the character from its old channel', error);
    askAgain = true;
  }
  if (askAgain) await c.db.restoreChannel(row.id, row.channel);
}

/**
 * Buys one item from the fixed shop list, in town only. Price and count come from the server, never
 * the body.
 */
async function buy(c: Context, row: CharacterRow): Promise<Response> {
  if (row.zone !== 'town') return fail(403, 'not_in_town');
  const input = await body(c.request);
  const item = input?.['item'];
  if (typeof item !== 'string' || !Object.hasOwn(SHOP, item)) return fail(400, 'bad_item');
  const price = SHOP[item]!;
  if (row.gold < price) return fail(403, 'not_enough_gold', { price });
  const inventory = inventoryOf(row);
  const owned = inventory[item] ?? 0;
  if (owned >= MAX_STACK) return fail(409, 'stack_full');
  inventory[item] = owned + 1;
  const next = changeBudget(
    { ...row, gold: row.gold - price, inventory: JSON.stringify(inventory) },
    c.deps.now(row.id),
  );
  if (next instanceof Response) return next;
  // Conditional on rev: two purchases racing for the same gold cannot both be saved.
  if (!(await c.db.saveCharacter(next))) return fail(409, 'conflict');
  return json({ claim: null, state: publicState(next, c.deps.now(row.id)) });
}

/**
 * Sells one item to the town shop, in town only, for its price in content.ts (SELL); a price or
 * count in the body is ignored. An equipped item stays counted in the bag (the weapon and armor
 * columns point at one of its copies), so a copy can be sold only while another one is left.
 */
async function sell(c: Context, row: CharacterRow): Promise<Response> {
  if (row.zone !== 'town') return fail(403, 'not_in_town');
  const input = await body(c.request);
  const item = input?.['item'];
  if (typeof item !== 'string' || !Object.hasOwn(SELL, item)) return fail(400, 'bad_item');
  const inventory = inventoryOf(row);
  const owned = inventory[item] ?? 0;
  if (owned < 1) return fail(403, 'not_owned');
  const inUse = (row.weapon === item ? 1 : 0) + (row.armor === item ? 1 : 0);
  if (owned <= inUse) return fail(409, 'item_in_use');
  if (owned === 1) delete inventory[item];
  else inventory[item] = owned - 1;
  const price = SELL[item]!;
  const now = c.deps.now(row.id);
  const next = changeBudget(
    { ...row, gold: row.gold + price, inventory: JSON.stringify(inventory) },
    now,
  );
  if (next instanceof Response) return next;
  // Conditional on rev: parallel sales of one copy, or a sale racing an equip, cannot both be saved.
  if (!(await c.db.saveCharacter(next))) return fail(409, 'conflict');
  return json({ claim: null, sold: { item, gold: price }, state: publicState(next, now) });
}

/**
 * Sells every copy in the bag except the ones the weapon and armor columns point at (planSellAll),
 * in town only, at the SELL prices, in one conditional save that spends one change of the budget.
 * The body is never read: no item, price, count or gold from the client counts.
 */
async function sellAll(c: Context, row: CharacterRow): Promise<Response> {
  if (row.zone !== 'town') return fail(403, 'not_in_town');
  const plan = planSellAll(inventoryOf(row), row.weapon, row.armor);
  if (plan.count === 0) return fail(409, 'nothing_to_sell');
  const now = c.deps.now(row.id);
  const next = changeBudget(
    { ...row, gold: row.gold + plan.gold, inventory: JSON.stringify(plan.kept) },
    now,
  );
  if (next instanceof Response) return next;
  // Conditional on rev: a parallel Sell All, sale, purchase, equip or move cannot be saved over it.
  if (!(await c.db.saveCharacter(next))) return fail(409, 'conflict');
  const sold = { items: plan.sold, count: plan.count, gold: plan.gold };
  return json({ claim: null, sold, state: publicState(next, now) });
}

async function equip(c: Context, row: CharacterRow): Promise<Response> {
  const input = await body(c.request);
  const slot = input?.['slot'];
  const item = input?.['item'];
  if (slot !== 'weapon' && slot !== 'armor') return fail(400, 'bad_slot');
  if (item !== null && (typeof item !== 'string' || ITEMS[item]?.slot !== slot)) {
    return fail(400, 'bad_item');
  }
  if (item !== null && (inventoryOf(row)[item] ?? 0) < 1) return fail(403, 'not_owned');
  const now = c.deps.now(row.id);
  if (row[slot] === item) return json({ claim: null, state: publicState(row, now) });
  const settled = settleBeforeChange(row, now);
  const next = changeBudget({ ...settled.row, [slot]: item }, now);
  if (next instanceof Response) return next;
  if (!(await c.db.saveCharacter(next))) return fail(409, 'conflict');
  await showGear(c, next);
  return json({ claim: settled.claim, state: publicState(next, now) });
}

/**
 * Shows a saved gear change to the character's channel (1 Durable Object request; none without a
 * channel), with the saved row's values. Cosmetic: if it fails, the change stands and the next join
 * shows it.
 */
async function showGear(c: Context, row: CharacterRow): Promise<void> {
  if (!row.channel) return;
  c.db.usage.doRequests += 1;
  try {
    const { level, weapon, armor } = row;
    await c.env.CHANNEL.get(c.env.CHANNEL.idFromName(row.channel)).updatePlayer(row.id, {
      level,
      weapon,
      armor,
    });
  } catch (error) {
    console.error('could not show the new gear in the channel', error);
  }
}
