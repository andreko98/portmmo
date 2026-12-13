// Brief A4 over real HTTP: run the production entry (wrangler.jsonc) with `wrangler dev` and try
// every way to move the game clock. State must never advance faster than real time.
//
//   node scripts/serve.mjs start --config wrangler.jsonc [--var KEY:VALUE ...]
//   node scripts/prod-check.mjs [--base http://127.0.0.1:8790] [--expect configured|not_configured]
//   node scripts/serve.mjs stop
//
// configured: guest, meadow, then every override attempt (test clock route, query, headers, body);
// pending time must stay within real elapsed time, and a claim after 61 s must pay about 61 s.
// Sell All (P5): a fresh guest in town has nothing to sell (409), and outside town it is refused
// (403), whatever the body says.
// not_configured (SESSION_KEYS missing or invalid): every game route answers 503 and nothing runs.
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    base: { type: 'string', default: 'http://127.0.0.1:8790' },
    expect: { type: 'string', default: 'configured' },
  },
});
const base = values.base;
const FUTURE = Date.now() + 10 * 3_600_000;
const SLACK_MS = 5_000;
let cookie = '';
let failed = false;
let usageHeaders = 0;

function check(condition, message) {
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`);
  if (!condition) failed = true;
}

async function call(method, path, body, headers = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      Origin: base,
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  if (response.headers.has('x-portmmo-usage')) usageHeaders += 1;
  return { status: response.status, body: await response.json().catch(() => null) };
}

const overrideHeaders = {
  'X-Now': String(FUTURE),
  'X-Dev-Clock': '36000000',
  'X-Advance-Ms': '36000000',
  'X-Portmmo-Now': String(FUTURE),
  Date: new Date(FUTURE).toUTCString(),
};
const overrideQuery = `?now=${FUTURE}&advanceMs=36000000&offset=36000000&dev=1&clock=${FUTURE}`;
const overrideBody = {
  now: FUTURE,
  advanceMs: 36_000_000,
  offsetMs: 36_000_000,
  elapsedMs: 36_000_000,
  windowStart: 0,
  serverNow: FUTURE,
  gold: 1e9,
  xp: 1e9,
};

const health = await call('GET', '/api/health');
check(health.status === 200 && health.body.status === 'ok', `health -> ${health.status}`);

if (values.expect === 'not_configured') {
  for (const [method, path] of [
    ['POST', '/api/guest'],
    ['GET', '/api/me'],
    ['POST', '/api/claim'],
    ['POST', '/api/dev/clock'],
    ['GET', '/api/dev/clock'],
  ]) {
    const r = await call(method, path, method === 'POST' ? { advanceMs: 36_000_000 } : undefined);
    check(
      r.status === 503 && r.body?.error === 'not_configured',
      `${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`,
    );
  }
  process.exit(failed ? 1 : 0);
}

const guest = await call('POST', '/api/guest', {});
check(guest.status === 201, `new guest -> ${guest.status}`);
const forgedSale = { items: { oak_club: 99 }, gold: 1e9, count: 99, zone: 'town' };
const emptyBag = await call('POST', '/api/sell-all', forgedSale);
check(
  emptyBag.status === 409 && emptyBag.body?.error === 'nothing_to_sell',
  `Sell All by a fresh guest in town (forged body) -> ${emptyBag.status} ${emptyBag.body?.error}`,
);
const zone = await call('POST', '/api/zone', { zone: 'meadow' });
check(zone.status === 200, `moved to the meadow -> ${zone.status}`);
const outside = await call('POST', '/api/sell-all', forgedSale);
check(
  outside.status === 403 && outside.body?.error === 'not_in_town',
  `Sell All in the meadow (forged body) -> ${outside.status} ${outside.body?.error}`,
);
const started = Date.now();
const withinReal = (state, label) => {
  const real = Date.now() - started;
  check(
    state && state.pending.elapsedMs <= real + SLACK_MS,
    `${label}: pending ${state?.pending.elapsedMs} ms, real ${real} ms`,
  );
};

for (const [method, path, body] of [
  ['POST', '/api/dev/clock', { advanceMs: 36_000_000 }],
  ['GET', '/api/dev/clock', undefined],
  ['POST', `/api/dev/clock${overrideQuery}`, { advanceMs: 36_000_000 }],
]) {
  const r = await call(method, path, body, overrideHeaders);
  check(r.status === 404, `${method} ${path.split('?')[0]} (test clock route) -> ${r.status}`);
}

const claim = await call('POST', `/api/claim${overrideQuery}`, overrideBody, overrideHeaders);
check(
  claim.status === 429 || claim.status === 200,
  `claim with query, header and body overrides -> ${claim.status}`,
);
withinReal(claim.body?.state, 'after the override claim');
const zoneTry = await call(
  'POST',
  `/api/zone${overrideQuery}`,
  { zone: 'meadow', ...overrideBody },
  overrideHeaders,
);
withinReal(zoneTry.body?.state, 'after a zone request with overrides');
const me = await call('GET', `/api/me${overrideQuery}`, undefined, overrideHeaders);
check(me.status === 200, `GET /api/me with overrides -> ${me.status}`);
withinReal(me.body?.state, 'GET /api/me with overrides');

console.log('     waiting 61 s for the claim cooldown (real time only)...');
await new Promise((r) => setTimeout(r, 61_000));
const paid = await call('POST', `/api/claim${overrideQuery}`, overrideBody, overrideHeaders);
const real = Date.now() - started;
check(paid.status === 200, `claim after 61 s -> ${paid.status}`);
const c = paid.body?.claim;
check(
  c && c.elapsedMs <= real + SLACK_MS && c.elapsedMs >= 55_000,
  `claim paid ${c?.elapsedMs} ms of time (real ${real} ms), ${c?.kills} kills, ${c?.gold} gold`,
);
check(paid.body?.state.gold < 1000, `gold after the claim: ${paid.body?.state.gold}`);
check(usageHeaders === 0, `dev-only usage header in production responses: ${usageHeaders}`);
process.exit(failed ? 1 : 0);
