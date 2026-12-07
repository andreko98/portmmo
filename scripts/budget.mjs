// Budget bot (brief item 9, addition A2). Plays a new player's first day and a returning player's
// day for several concurrent players against a running dev server (`npm run launch`), counts every
// billable unit per player, and writes docs/budget.md with the projected daily players per Workers
// Free limit.
//
//   node scripts/budget.mjs [--base http://127.0.0.1:8790] [--players 3] [--visits 5] [--emotes 20]
//                           [--reconnects 1] [--headroom 0.25] [--write docs/budget.md]
//
// Sources of each number:
// - Worker requests: counted by the bot (every /api call and every WebSocket upgrade; the test clock
//   route exists only on the dev server and is not counted).
// - D1 rows read/written: the dev server's x-portmmo-usage header (D1 meta.rows_read/rows_written)
//   and, for upgrades, the `usage` field of the channel's welcome message.
// - Durable Object requests: channel fetches made by the lobby (usage.doRequests) plus incoming
//   WebSocket messages counted by the bot (emotes, and closes counted as messages to be safe).
// - Durable Object SQL rows: per-operation costs measured by test/worker/channel-cost.test.ts.
// - Durable Object duration: a model from the documented billing rules (no local measurement exists).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    base: { type: 'string', default: 'http://127.0.0.1:8790' },
    players: { type: 'string', default: '3' },
    visits: { type: 'string', default: '5' },
    emotes: { type: 'string', default: '20' },
    reconnects: { type: 'string', default: '1' },
    headroom: { type: 'string', default: '0.25' },
    write: { type: 'string' },
  },
});
const base = values.base;
const PLAYERS = Number(values.players);
const VISITS = Number(values.visits);
const EMOTES_PER_DAY = Number(values.emotes);
const RECONNECTS_PER_VISIT = Number(values.reconnects);
const HEADROOM = Number(values.headroom);
const EMOTE_GAP_MS = 3100; // the channel allows one emote per 3 s per player
const DAY_MS = 24 * 3_600_000;
const ws = base.replace(/^http/, 'ws');

// Workers Free limits (developers.cloudflare.com, read 2026-12-06; see docs/budget.md for quotes).
const FREE = {
  workerRequests: 100_000,
  doRequests: 100_000,
  doDurationGbS: 13_000,
  d1RowsRead: 5_000_000,
  d1RowsWritten: 100_000,
  doSqlRowsRead: 5_000_000,
  doSqlRowsWritten: 100_000,
};
const DO_MEMORY_GB = 0.128; // "128 MB of memory your Durable Object is allocated"
const HIBERNATE_AFTER_S = 10; // "after 10 seconds of inactivity" (what-if only; idle time is not billed)
// Active (billed) time assumed per event the channel object handles; derivation in docs/budget.md.
const ACTIVE_MS_PER_EVENT = 50;
// Per-operation SQL cost of the channel object, from test/worker/channel-cost.test.ts output.
const CHANNEL_SQL = { joinRead: 1, recentLeave: { read: 2, written: 5 } };
// D1 rows of recording the channel after a join into another channel (test/worker/channel-cost.test.ts).
// The lobby writes it after the welcome is sent, so the welcome's usage cannot include it.
const SET_CHANNEL_D1 = { read: 1, written: 1 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The visit of the day that goes shopping in town (0-based). */
const SHOP_VISIT = 3;

function newMeter() {
  return {
    workerRequests: 0,
    apiCalls: {},
    d1RowsRead: 0,
    d1RowsWritten: 0,
    doFetches: 0,
    wsIncoming: 0,
    wsOutgoingReceived: 0,
    doSqlRowsRead: 0,
    doSqlRowsWritten: 0,
    doEvents: 0,
    apiMs: [],
    emoteEchoMs: [],
  };
}

class Player {
  constructor(index) {
    this.index = index;
    // Its own new address for every run, as for a real new player: creating the character then
    // inserts a new per-IP quota row, which writes 1 row more than updating one left by an earlier
    // run (measured: 5 rows written against 4), so the first-day count does not depend on what the
    // database saw before. The dev server passes this header through; production refuses it.
    const octet = () => Math.floor(Math.random() * 250);
    this.ip = `10.${octet()}.${octet()}.${index + 1}`;
    this.cookie = '';
    this.meter = newMeter();
    this.name = '';
    this.socket = null;
    this.channel = null;
  }

  async api(method, path, body, { count = true } = {}) {
    const headers = { Origin: base, 'CF-Connecting-IP': this.ip };
    if (this.cookie) headers.Cookie = this.cookie;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const started = performance.now();
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const ms = performance.now() - started;
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0];
    const data = await response.json().catch(() => null);
    if (count) {
      const m = this.meter;
      m.workerRequests += 1;
      const key = `${method} ${path} ${response.status}`;
      m.apiCalls[key] = (m.apiCalls[key] ?? 0) + 1;
      const usage = JSON.parse(response.headers.get('x-portmmo-usage') ?? 'null');
      if (!usage) throw new Error(`no usage header on ${key}: is this the dev server?`);
      m.d1RowsRead += usage.d1RowsRead;
      m.d1RowsWritten += usage.d1RowsWritten;
      m.doFetches += usage.doRequests;
      // A zone change calls the old channel (drop): one wake-up that reads the recent-emote row.
      m.doEvents += usage.doRequests;
      m.doSqlRowsRead += CHANNEL_SQL.joinRead * usage.doRequests;
      m.apiMs.push(ms);
    }
    return { status: response.status, body: data };
  }

  advance(ms) {
    return this.api('POST', '/api/dev/clock', { advanceMs: ms }, { count: false });
  }

  /** Opens the channel socket and resolves with the welcome message. */
  open() {
    const m = this.meter;
    m.workerRequests += 1;
    m.apiCalls['GET /api/ws 101'] = (m.apiCalls['GET /api/ws 101'] ?? 0) + 1;
    const socket = new WebSocket(`${ws}/api/ws`, {
      headers: { Origin: base, Cookie: this.cookie },
    });
    const state = { socket, lastEmoteAt: 0, waiting: null };
    // Set at once: after a zone change the server closes the socket (4002) before close() runs.
    state.closed = new Promise((r) => (socket.onclose = r));
    this.socket = state;
    return new Promise((resolveOpen, reject) => {
      socket.onerror = () => reject(new Error('socket error'));
      socket.onmessage = (event) => {
        const message = JSON.parse(String(event.data));
        if (message.t === 'welcome') {
          m.d1RowsRead += message.usage.d1RowsRead;
          m.d1RowsWritten += message.usage.d1RowsWritten;
          m.doFetches += message.usage.doRequests;
          m.doEvents += message.usage.doRequests;
          // Upper bound: every channel call of the join (probe or drop of the previous channel)
          // reads the recent-emote row (0 when the table does not exist).
          m.doSqlRowsRead += CHANNEL_SQL.joinRead * message.usage.doRequests;
          const channel = `${message.zone}:${message.ch}`;
          if (channel !== this.channel) {
            m.d1RowsRead += SET_CHANNEL_D1.read;
            m.d1RowsWritten += SET_CHANNEL_D1.written;
            this.channel = channel;
          }
          state.you = message.you;
          resolveOpen(message);
          return;
        }
        m.wsOutgoingReceived += 1;
        if (message.t === 'emote' && message.from === state.you && state.waiting) {
          state.waiting(message);
        }
        if (message.t === 'error' && state.waiting) state.waiting(message);
      };
    });
  }

  async emote(id) {
    const state = this.socket;
    const m = this.meter;
    const echoed = new Promise((r) => (state.waiting = r));
    const started = performance.now();
    state.socket.send(JSON.stringify({ t: 'emote', id }));
    m.wsIncoming += 1;
    m.doEvents += 1;
    state.lastEmoteAt = Date.now();
    const reply = await echoed;
    state.waiting = null;
    if (reply.t === 'emote') m.emoteEchoMs.push(performance.now() - started);
    return reply;
  }

  async close() {
    const state = this.socket;
    const m = this.meter;
    if (Date.now() - state.lastEmoteAt < 3000) {
      m.doSqlRowsRead += CHANNEL_SQL.recentLeave.read;
      m.doSqlRowsWritten += CHANNEL_SQL.recentLeave.written;
    }
    state.socket.close(1000, 'bye'); // no-op when the server already closed it
    m.wsIncoming += 1; // the close frame wakes the object; counted as an incoming message
    m.doEvents += 1;
    await state.closed;
    this.socket = null;
  }
}

const EMOTE_IDS = ['wave', 'smile', 'good_hunt', 'thanks', 'hi', 'heart'];

/** One day: `VISITS` visits evenly spread over 24 h of game time. */
async function playDay(player, { firstDay }) {
  const emotesPerVisit = Math.round(EMOTES_PER_DAY / VISITS);
  const gap = DAY_MS / VISITS;
  let equipped = false;
  for (let visit = 0; visit < VISITS; visit++) {
    const play = await player.api('POST', '/api/guest', {});
    if (play.status !== (firstDay && visit === 0 ? 201 : 200)) {
      throw new Error(`guest -> ${play.status} ${JSON.stringify(play.body)}`);
    }
    player.name = play.body.state.name;
    let state = play.body.state;
    await player.open();
    if (firstDay && visit === 0) {
      const zone = await player.api('POST', '/api/zone', { zone: 'meadow' });
      if (zone.status !== 200) throw new Error(`zone -> ${zone.status}`);
      await player.close();
      await player.open();
    } else if (visit === SHOP_VISIT) {
      // One shop trip per day (P4: the shop is only in town). The claim interval has passed since
      // the last visit, so the move to town pays the meadow instead of a claim; then one purchase
      // and one sale, and back to the meadow. Each move ends the socket (4002) and joins again.
      const toTown = await player.api('POST', '/api/zone', { zone: 'town' });
      if (toTown.status !== 200 || !toTown.body.claim) throw new Error(`town -> ${toTown.status}`);
      await player.close();
      await player.open();
      const bought = await player.api('POST', '/api/buy', { item: 'quilted_vest' });
      if (bought.status !== 200) throw new Error(`buy -> ${bought.status}`);
      const sold = await player.api('POST', '/api/sell', { item: 'quilted_vest' });
      if (sold.status !== 200) throw new Error(`sell -> ${sold.status}`);
      const back = await player.api('POST', '/api/zone', { zone: 'meadow' });
      if (back.status !== 200) throw new Error(`meadow -> ${back.status}`);
      state = back.body.state;
      await player.close();
      await player.open();
    } else {
      const claim = await player.api('POST', '/api/claim', {});
      if (claim.status !== 200) throw new Error(`claim -> ${claim.status}`);
      state = claim.body.state;
      if (visit === 2) {
        // one mistaken second claim per day: refused with 429, pays nothing
        const again = await player.api('POST', '/api/claim', {});
        if (again.status !== 429) throw new Error(`second claim -> ${again.status}`);
      }
    }
    if (!equipped && (state.inventory.hopper_fang ?? 0) > 0) {
      // one gear change per day: equip the drop on day 1, take it off on day 2
      const item = state.weapon ? null : 'hopper_fang';
      const equip = await player.api('POST', '/api/equip', { slot: 'weapon', item });
      if (equip.status !== 200) throw new Error(`equip -> ${equip.status}`);
      equipped = true;
    }
    for (let e = 0; e < emotesPerVisit; e++) {
      if (e === Math.floor(emotesPerVisit / 2)) {
        for (let r = 0; r < RECONNECTS_PER_VISIT; r++) {
          await player.close(); // a network blip: the client reconnects
          await player.open();
        }
      }
      const reply = await player.emote(EMOTE_IDS[(visit + e) % EMOTE_IDS.length]);
      if (reply.t !== 'emote') throw new Error(`emote -> ${JSON.stringify(reply)}`);
      await sleep(EMOTE_GAP_MS);
    }
    await player.close();
    await player.advance(gap);
  }
}

/** Unit costs of failure paths, measured once with a fresh meter each. */
async function unitCosts(player) {
  const measure = async (label, action) => {
    const saved = player.meter;
    player.meter = newMeter();
    await action();
    const m = player.meter;
    player.meter = saved;
    return {
      label,
      workerRequests: m.workerRequests,
      d1RowsRead: m.d1RowsRead,
      d1RowsWritten: m.d1RowsWritten,
      doFetches: m.doFetches,
      wsIncoming: m.wsIncoming,
      calls: m.apiCalls,
    };
  };
  const units = [];
  units.push(
    await measure('Forged cookie (401)', async () => {
      const real = player.cookie;
      player.cookie = '__Host-pm=v1.dev.0123456789abcdef0123456789abcdef.1.AAAA';
      const r = await player.api('GET', '/api/me');
      player.cookie = real;
      if (r.status !== 401) throw new Error(`forged -> ${r.status}`);
    }),
  );
  units.push(
    await measure('Wrong Origin (403)', async () => {
      const r = await fetch(`${base}/api/claim`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example', Cookie: player.cookie },
      });
      player.meter.workerRequests += 1;
      const usage = JSON.parse(r.headers.get('x-portmmo-usage') ?? '{}');
      player.meter.d1RowsRead += usage.d1RowsRead ?? 0;
      player.meter.d1RowsWritten += usage.d1RowsWritten ?? 0;
      player.meter.apiCalls[`POST /api/claim ${r.status}`] = 1;
      if (r.status !== 403) throw new Error(`origin -> ${r.status}`);
    }),
  );
  units.push(
    await measure('Reconnect (upgrade + close)', async () => {
      await player.open();
      await player.close();
    }),
  );
  units.push(
    await measure('Visit with 1 unknown emote, 1 emote, 1 rate-limited emote', async () => {
      await player.open();
      const bad = await player.emote('dance');
      const ok = await player.emote('wave');
      const limited = await player.emote('wave');
      if (bad.code !== 'bad_emote' || ok.t !== 'emote' || limited.code !== 'rate_limited') {
        throw new Error(`emote replies ${JSON.stringify([bad, ok, limited])}`);
      }
      await sleep(EMOTE_GAP_MS);
      await player.close();
    }),
  );
  // P4: a move refused for its confirmation, and a sale in town. The setup calls (a claim to start
  // the claim interval, the confirmed move to town, the purchases, the way back) are not counted.
  // Measured before the gear change, whose vest is bought here (the shop is only in town); their
  // rows are listed after it.
  const p4 = [];
  await player.api('POST', '/api/claim', {}, { count: false });
  p4.push(
    await measure(
      'Zone change before the claim interval, unconfirmed (409 would_forfeit)',
      async () => {
        const r = await player.api('POST', '/api/zone', { zone: 'town' });
        if (r.status !== 409 || r.body.error !== 'would_forfeit') {
          throw new Error(`unconfirmed move -> ${r.status}`);
        }
      },
    ),
  );
  await player.api('POST', '/api/zone', { zone: 'town', forfeit: true }, { count: false });
  for (const item of ['oak_club', 'quilted_vest']) {
    await player.api('POST', '/api/buy', { item }, { count: false });
  }
  p4.push(
    await measure('Sale in town (one item)', async () => {
      const r = await player.api('POST', '/api/sell', { item: 'oak_club' });
      if (r.status !== 200) throw new Error(`sell -> ${r.status}`);
    }),
  );
  await player.api('POST', '/api/zone', { zone: 'meadow' }, { count: false });
  // P3: a saved gear change is shown to the character's channel (one Durable Object request). The
  // connection around it is set up on a throwaway meter, so it counts in no player-day.
  const dayMeter = player.meter;
  player.meter = newMeter();
  await player.open();
  const { body } = await player.api('GET', '/api/me', undefined, { count: false });
  const vest = body.state.armor === 'quilted_vest' ? null : 'quilted_vest';
  units.push(
    await measure(
      'Gear change while connected (equip or unequip; the channel shows it)',
      async () => {
        const r = await player.api('POST', '/api/equip', { slot: 'armor', item: vest });
        if (r.status !== 200) throw new Error(`equip -> ${r.status}`);
      },
    ),
  );
  await player.close();
  player.meter = dayMeter;
  units.push(...p4);
  return units;
}

function summarize(meters) {
  const keys = [
    'workerRequests',
    'd1RowsRead',
    'd1RowsWritten',
    'doFetches',
    'wsIncoming',
    'wsOutgoingReceived',
    'doSqlRowsRead',
    'doSqlRowsWritten',
    'doEvents',
  ];
  const out = {};
  for (const key of keys) {
    const list = meters.map((m) => m[key]);
    out[key] = { max: Math.max(...list), min: Math.min(...list) };
  }
  const calls = {};
  for (const m of meters) {
    for (const [k, v] of Object.entries(m.apiCalls)) calls[k] = Math.max(calls[k] ?? 0, v);
  }
  out.apiCalls = calls;
  const all = (key) => meters.flatMap((m) => m[key]).sort((a, b) => a - b);
  const pct = (list, p) => list[Math.min(list.length - 1, Math.floor(p * list.length))];
  const api = all('apiMs');
  const echo = all('emoteEchoMs');
  out.localWallMs = {
    api: { median: pct(api, 0.5), p95: pct(api, 0.95), max: api.at(-1) },
    emoteEcho: { median: pct(echo, 0.5), p95: pct(echo, 0.95), max: echo.at(-1) },
  };
  return out;
}

/** Billable units per player-day (worst player) and projected players per Free limit. */
function project(s) {
  const doRequests1 = s.doFetches.max + s.wsIncoming.max;
  const doRequests20 = s.doFetches.max + s.wsIncoming.max / 20;
  const duration = (s.doEvents.max * ACTIVE_MS_PER_EVENT * DO_MEMORY_GB) / 1000;
  const rows = [
    ['Worker requests (API + upgrades)', s.workerRequests.max, FREE.workerRequests],
    ['DO requests, messages 1:1', doRequests1, FREE.doRequests],
    ['DO requests, messages 20:1 (documented)', doRequests20, FREE.doRequests],
    [
      `DO duration, ${ACTIVE_MS_PER_EVENT} ms per event (GB-s, model)`,
      duration,
      FREE.doDurationGbS,
    ],
    ['D1 rows read', s.d1RowsRead.max, FREE.d1RowsRead],
    ['D1 rows written', s.d1RowsWritten.max, FREE.d1RowsWritten],
    ['DO SQL rows read', s.doSqlRowsRead.max, FREE.doSqlRowsRead],
    ['DO SQL rows written', s.doSqlRowsWritten.max, FREE.doSqlRowsWritten],
  ];
  return rows.map(([name, perPlayer, limit]) => ({
    name,
    perPlayer: Math.round(perPlayer * 100) / 100,
    limit,
    players: perPlayer > 0 ? Math.floor((limit * (1 - HEADROOM)) / perPlayer) : Infinity,
  }));
}

// ---------------------------------------------------------------- run

const health = await fetch(`${base}/api/health`).then((r) => r.json());
if (health.status !== 'ok') throw new Error(`server not healthy: ${JSON.stringify(health)}`);
const started = Date.now();
const players = Array.from({ length: PLAYERS }, (_, i) => new Player(i));
const day1 = [];
const day2 = [];
await Promise.all(
  players.map(async (p, i) => {
    await sleep(i * 700); // staggered, like real arrivals
    await playDay(p, { firstDay: true });
    day1[i] = p.meter;
    p.meter = newMeter();
    await playDay(p, { firstDay: false });
    day2[i] = p.meter;
  }),
);
const units = await unitCosts(players[0]);
const result = {
  measuredAt: new Date().toISOString(),
  base,
  migration: health.migration,
  workload: {
    players: PLAYERS,
    visitsPerDay: VISITS,
    emotesPerDay: EMOTES_PER_DAY,
    reconnectsPerVisit: RECONNECTS_PER_VISIT,
    mistakenClaimsPerDay: 1,
    gearChangesPerDay: 1,
    shopTripsPerDay: 1,
    purchasesPerDay: 1,
    salesPerDay: 1,
    headroom: HEADROOM,
  },
  runSeconds: Math.round((Date.now() - started) / 1000),
  newPlayerDay: summarize(day1),
  returningPlayerDay: summarize(day2),
  units,
};
result.projection = {
  newPlayerDay: project(result.newPlayerDay),
  returningPlayerDay: project(result.returningPlayerDay),
};
const outDir = resolve(import.meta.dirname, '..', 'artifacts');
mkdirSync(outDir, { recursive: true });
writeFileSync(resolve(outDir, 'budget.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result.projection, null, 2));
console.log(`run ${result.runSeconds} s; full numbers in artifacts/budget.json`);

if (values.write) {
  const target = resolve(import.meta.dirname, '..', values.write);
  mkdirSync(dirname(target), { recursive: true });
  const prettier = await import('prettier');
  const options = (await prettier.resolveConfig(target)) ?? {};
  writeFileSync(target, await prettier.format(renderDoc(result), { ...options, filepath: target }));
  console.log(`wrote ${values.write}`);
}

// ---------------------------------------------------------------- docs/budget.md

function fmt(n) {
  if (n === Infinity) return 'no limit reached';
  return Number.isInteger(n)
    ? n.toLocaleString('en-US')
    : n.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function table(headers, rows) {
  const line = (cells) => `| ${cells.join(' | ')} |`;
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n');
}

function renderDoc(r) {
  const n = r.returningPlayerDay;
  const f = r.newPlayerDay;
  const unitRows = (s) => [
    ['Worker requests (API + WebSocket upgrades)', fmt(s.workerRequests.max)],
    ['D1 rows read', fmt(s.d1RowsRead.max)],
    ['D1 rows written', fmt(s.d1RowsWritten.max)],
    ['Durable Object requests (lobby upgrades, drops from the old channel)', fmt(s.doFetches.max)],
    ['Incoming WebSocket messages (emotes + closes)', fmt(s.wsIncoming.max)],
    ['Outgoing WebSocket messages received (free)', fmt(s.wsOutgoingReceived.max)],
    ['Durable Object SQL rows read (upper bound)', fmt(s.doSqlRowsRead.max)],
    ['Durable Object SQL rows written', fmt(s.doSqlRowsWritten.max)],
    ['Durable Object events (wake-ups, for the duration model)', fmt(s.doEvents.max)],
  ];
  const proj = (rows) =>
    table(
      [
        'Free limit (per day)',
        'Per player-day',
        'Limit',
        `Players/day at ${r.workload.headroom * 100}% headroom`,
      ],
      rows.map((x) => [x.name, fmt(x.perPlayer), fmt(x.limit), fmt(x.players)]),
    );
  const bottleneck = (rows, filter) =>
    rows.filter(filter).reduce((a, b) => (b.players < a.players ? b : a));
  const ret = r.projection.returningPlayerDay;
  const lower = bottleneck(ret, (x) => !x.name.includes('1:1'));
  const strict = bottleneck(ret, () => true);
  const duration = ret.find((x) => x.name.includes('duration'));
  // What-if only (not the documented rule): every event billed for the 10 s before hibernation.
  const whatIfGbS = n.doEvents.max * HIBERNATE_AFTER_S * DO_MEMORY_GB;
  const whatIfPlayers = Math.floor((FREE.doDurationGbS * (1 - HEADROOM)) / whatIfGbS);
  const echoP95 = n.localWallMs.emoteEcho.p95;
  const w = r.workload;
  const calls = Object.entries(n.apiCalls)
    .sort()
    .map(([k, v]) => `\`${k}\` ×${v}`)
    .join(', ');
  const callsNew = Object.entries(f.apiCalls)
    .sort()
    .map(([k, v]) => `\`${k}\` ×${v}`)
    .join(', ');
  return `# PortMMO budget on Workers Free

Generated by \`node scripts/budget.mjs --write docs/budget.md\` against the local dev server
(\`npm run launch\`) on ${r.measuredAt.slice(0, 10)}, migration \`${r.migration}\`. Rerun it after any
change to the API, the client's connection logic or the content; the run takes about
${Math.ceil(r.runSeconds / 60)} min.

**Labels.** *Measured (local)*: counted on the local dev server (workerd, local D1 and Durable
Objects). Counts of requests, rows and messages do not depend on the machine. *Model*: derived from
the documented billing rules, not measured. *Unverified until deploy*: production CPU time and
Durable Object duration; check the Cloudflare dashboard (Workers & Pages → Metrics, Durable
Objects → Metrics) after the first day online.

**This is a workload scenario, not a guarantee.** Capacity depends on how real players behave. The
numbers below assume the workload described here and keep ${w.headroom * 100}% of every limit as
headroom.

## Workload: a typical daily player (measured, local)

- ${w.visitsPerDay} visits a day, spread over 24 h of game time (test clock), ${w.emotesPerDay} emotes a
  day (${Math.round(w.emotesPerDay / w.visitsPerDay)} per visit, one every 3.1 s).
- Every visit: Play (\`POST /api/guest\`), channel connection, claim, emotes, leave.
- ${w.reconnectsPerVisit} reconnect per visit (a network blip: close + new upgrade), ${w.mistakenClaimsPerDay}
  mistaken second claim per day (refused with 429), ${w.gearChangesPerDay} gear change per day. A gear change
  made while connected also tells the character's channel (1 Durable Object request), so the others
  see the new look.
- ${w.shopTripsPerDay} shop trip per day (the shop is only in town): on the ${SHOP_VISIT + 1}th visit the move to town
  pays the meadow instead of a claim, then ${w.purchasesPerDay} purchase and ${w.salesPerDay} sale, then the move back
  to the meadow. Each move ends the socket and joins the new zone's channel.
- The first day also creates the character and moves it from town to the meadow. Each player
  comes from its own new address, as a real new player does, so its creation inserts a new
  per-IP quota row (1 row written more than reusing one). The shared day-quota row already exists
  (on an empty database the first creation inserts it, once: 1 row more for one player).
- ${w.players} players played at the same time in the same channel, so the counts include presence
  and emote broadcasts to others (outgoing messages, which are free).
- Static files (HTML, JS, CSS) are served by Workers static assets and never invoke the Worker
  (\`run_worker_first\` only for \`/api/*\`): "Requests to static assets are free and unlimited."

## Per player-day (measured, local; worst of ${w.players} players)

Returning player: ${calls}.

New player (first day): ${callsNew}.

${table(
  ['Unit', 'Returning player', 'New player (first day)'],
  unitRows(n).map((row, i) => [...row, unitRows(f)[i][1]]),
)}

A join into another channel than the player's last one (the first connection, a zone change) also
records the new channel in D1 after the welcome is sent, so the server cannot report it; the bot adds
its measured cost (${SET_CHANNEL_D1.read} row read, ${SET_CHANNEL_D1.written} written;
\`test/worker/channel-cost.test.ts\`) for each channel change it sees.

## Projected daily players per Free limit

Returning players (the steady state):

${proj(ret)}

New players only (every player on their first day; the worst case for D1 writes):

${proj(r.projection.newPlayerDay)}

### Bottleneck

- With the documented 20:1 message ratio, the first limit reached is **${lower.name}**: about
  **${fmt(lower.players)} returning players a day** (model on measured counts).
- If every incoming message counted as a full request (1:1), the bottleneck is **${strict.name}**:
  about **${fmt(strict.players)} players a day**.
- Durable Object duration is not the bottleneck under the documented billing: about
  **${fmt(duration.players)} players a day** at ${ACTIVE_MS_PER_EVENT} ms per event (model below,
  unverified until deploy).

## Durable Object duration (model, unverified until deploy)

Documented billing, from Cloudflare's
[Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) and
[lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)
pages (read 2026-12-06):

- "Durable Objects are billed for compute duration (wall-clock time) while the Durable Object is
  actively running or is idle in memory but unable to hibernate." "A Durable Object incurs duration
  charges when it is actively executing JavaScript — either handling a request or running event
  handlers — or when it is idle but does not meet the conditions for hibernation."
- "Durable Objects that are idle and eligible for hibernation are not billed for duration" …
  "even before the runtime has hibernated them."
- Duration is charged for "the 128 MB of memory your Durable Object is allocated, regardless of
  actual usage". Free plan: "13,000 GB-s / day".
- Hibernation "can only occur if **all** of the conditions below are true": "No \`setTimeout\`/
  \`setInterval\` scheduled callbacks are set", no unfinished \`waitUntil()\` work and "no outbound
  connection remains open", "No WebSocket standard API is used", "No request/event is still being
  processed".
- Cloudflare's own WebSocket hibernation example bills only processing time: "it takes 10ms to
  process a single message", so "each Durable Object will be actively executing JS for 1 second each
  minute". The pages state no minimum billed time per wake-up.

**Assumption: ${ACTIVE_MS_PER_EVENT} ms of billed time per event.** An event is anything the channel
object handles: a join (upgrade), a drop from the old channel, an emote, a close. Derivation: in this
run the local emote round trip (client → channel → client: the handler plus the loopback network and
the test client) has a median of ${fmt(Math.round(n.localWallMs.emoteEcho.median * 10) / 10)} ms and a
p95 of ${fmt(Math.round(echoP95 * 10) / 10)} ms. ${ACTIVE_MS_PER_EVENT} ms is about
${fmt(Math.round((ACTIVE_MS_PER_EVENT / echoP95) * 10) / 10)}× that p95, to leave room for slower
production hardware and for waking from hibernation (the object is created again and reads its
socket attachments).

- **Per returning player-day:** ${fmt(n.doEvents.max)} events × ${ACTIVE_MS_PER_EVENT / 1000} s × 0.128 GB =
  ${fmt(duration.perPlayer)} GB-s → about ${fmt(duration.players)} players a day. A shared channel
  costs the sum of its handlers' time, so this does not grow with the number of players in a
  channel.
- **What-if, not the documented rule:** if each event kept the object billed for the 10 s before
  hibernation ("after 10 seconds of no incoming request or event"), the same events would cost
  ${fmt(n.doEvents.max)} × 10 s × 0.128 GB = ${fmt(Math.round(whatIfGbS * 100) / 100)} GB-s per
  player-day → about ${fmt(whatIfPlayers)} players a day. Earlier versions of this file used that as
  an upper model; the pricing page says idle objects that are eligible for hibernation are not billed
  in that window.
- **What would break the model:** an object that is not eligible for hibernation is billed for as
  long as it stays in memory. One channel kept in memory all day is 86,400 s × 0.128 GB = 11,059 GB-s,
  most of the free allowance. The channel object has no timers or alarms, no \`waitUntil\`, no
  outbound requests and uses only the Hibernation API (\`test/unit/channel-source.test.ts\` fails if
  one is added), and it sends no keep-alive messages.
- **Confirm after the first day online:** compare the Durable Objects duration metric in the
  Cloudflare dashboard with ${fmt(duration.perPlayer)} GB-s per player-day.

## Unit costs: failure paths, reconnects, a gear change, a sale (measured, local; one each)

${table(
  ['Event', 'Worker requests', 'D1 read', 'D1 written', 'DO fetches', 'Incoming messages'],
  r.units.map((u) => [
    u.label,
    u.workerRequests,
    u.d1RowsRead,
    u.d1RowsWritten,
    u.doFetches,
    u.wsIncoming,
  ]),
)}

Not measured by the bot (from code and tests):

- **Full channel:** the lobby tries channels in order, so each full channel tried costs one more
  Durable Object request (\`src/worker/lobby.ts\`; \`test/worker/channel.test.ts\` "third client
  lands in channel 2"). A player whose last channel is not the first one tried costs one more
  request on each join (the lobby drops it from that channel to carry its emote limit), and one D1
  row written when it lands in another channel.
- **Leaving within 3 s of an emote:** the channel writes the rate-limit row so a reconnect cannot
  skip it: ${CHANNEL_SQL.recentLeave.read} SQL rows read and ${CHANNEL_SQL.recentLeave.written} written the
  first time in a channel, 1 and 3 after (\`test/worker/channel-cost.test.ts\`).
- **Refused guest creation (429):** one Worker request and one quota statement that writes
  nothing when the bucket is full. The IP bucket is checked first, so attempts refused per IP
  never use the shared day quota (\`test/worker/session.test.ts\` "refused attempts from one IP use
  none of the day quota and write nothing").
- **Gear change while disconnected:** the character's channel record stays after its socket
  closes (it changes only on the next join or zone change), so a gear change made with no open
  socket still makes the 1 Durable Object request of a connected one, and nobody receives the
  look (Inspector measured \`doRequests: 1\` after the socket closed). The game page changes gear
  only while its game screen is open, so this is a dropped connection or a direct API client. The
  record is not cleared on close: that would cost the channel object a D1 write on every
  disconnect, to save one request per offline gear change.

## One client trying to use up the free limits

Not measured by this bot. Measured locally on 2026-12-06 with Inspector's \`x3-rate.mjs\` (one browser
page, one request at a time, 10 s per loop) against the dev server, before (\`4913415\`) and after the
limits below, plus \`scripts/flood-check.mjs\`. These are loopback rates: over the internet one
sequential client is slower (about 20 requests/s at a 50 ms round trip, inferred), and parallel
clients are faster.

| One client, 10 s | Before | After |
| --- | --- | --- |
| Zone toggles | 481 accepted, 481 D1 rows written | 10 accepted (10 rows), then 429 \`too_many_actions\` writing 0 rows |
| Claims inside the cooldown | 574 × 429, 0 rows written | 695 × 429, 0 rows written |
| 3,000 emote messages queued on one socket | all 3,000 delivered and answered in 1.3 s | 6 answered, close 4003, channel reset, joins refused for 5 min |
| A raw client keeps sending every 5 ms on a socket the server closed after a zone change (4002) | all 642 frames delivered to the old channel, connection never ended, no block | 7 delivered (6 change nothing, the 7th is cut off), connection ended, joins refused for 5 min |

**Limits in code, per character:**

- Zone, gear and shop changes (buying and selling): 10 at once, then 1 per minute. A move refused
  for its confirmation (409 \`would_forfeit\`) spends none of it. A refused change reads 1 row and
  writes none (\`test/worker/limits.test.ts\`, from D1's result meta).
- Claims: 1 per 60 s. A refused claim reads 1 row and writes none.
- Channel messages: 6 at once, then 1 per 3 s per socket; every message counts, valid or not. One
  more closes the socket with 4003, writes a 5-minute block to D1 (1 row) and resets the channel
  object. While blocked, a join reads 1 row and makes no Durable Object request.
- A socket the server already closed (replaced by a newer join of the same character, or moved by
  a zone change) may still deliver 6 frames, which change nothing (frames in flight); one more gets
  the same cut-off. Before, such a socket's frames were all delivered and ignored without limit, and
  a replaced socket could still send emotes.
- Why the reset: without it, a client that ignores the close frame keeps a half-open socket, and
  every frame it sends is still delivered to the object (measured: 1,918 frames in 60 s, the
  connection never ended). With it, the connection ended 49-159 ms after the close (Inspector,
  loopback, 5 cases) and nothing more arrives (\`scripts/flood-check.mjs\`). The cost: the other
  players in that channel are disconnected and reconnect once (each reconnect is 1 Worker request,
  1-2 Durable Object requests, 1 row read). One character can cause that at most once per 5 minutes.

**What one client can still use** (bounds from the limits above; rates measured locally):

| Free limit (per day) | Most one character can use | Time for one client to use all of it |
| --- | --- | --- |
| D1 rows written (100,000) | about 4,634: claims 1,440 + changes 1,450 + channel records 1,450 + flood blocks 288 + creation 6 | One character: never in a day (4.6 %). One IP creating 5 characters an hour: about 13.8 h (model). 1,000 characters (the daily creation cap, 200 IPs at 5 an hour): about 23 min (model) |
| Durable Object requests (100,000) | messages: 6, then 1 per 3 s on the open socket, and at most 6 on each socket the server closed; joins: 1 each | Joins one at a time: 11.7/s (measured), about 2.4 h. Every join is also a Worker request, so this limit no longer falls before the Worker one |
| Worker requests (100,000) | not limited in code | About 24 min at 69 refused claims/s (measured); about 1.4 h at 20/s (inferred) |

**Residual risk: Worker requests.** Every request that reaches the Worker counts, accepted or refused,
so code cannot cap them. It can only make refused ones cheap: they write nothing and read at most the
character row; 401, 403 and 404 read nothing. After the limit, "Cloudflare returns **Error 1027**"
until midnight UTC ([limits](https://developers.cloudflare.com/workers/platform/limits/)). Options,
none configured (each changes the account):

1. **Custom domain, WAF rate limiting rule, \`workers_dev: false\`.**
   - The Free plan allows 1 rule, counting by IP, with a 10 s period and a 10 s mitigation timeout
     ([WAF rate limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/)).
   - The page's setup guides create the rule on a zone (a domain added to Cloudflare); the
     workers.dev address is not a zone of this account, so the rule needs a custom domain
     (inferred).
   - Blocked requests never reach the Worker (inferred), so they do not count.
   - Example, 10 requests per 10 s per IP on \`/api/\`: an IP gets at most about 10 requests per
     20 s (10 s counting, then a 10 s block), which is 43,200 a day (model). One client then needs at
     least 3 IPs to use the whole limit. Normal play needs a few requests to start and one per
     action.
   - Turning off workers.dev closes the way around the rule: "It's recommended to run production
     Workers on a Workers route or custom domain"
     ([workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)).
   - The rule cannot see WebSocket messages; the channel limits above cover those.
2. **Workers Rate Limiting binding**
   ([docs](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)).
   - The period "Must be either \`10\` or \`60\`", and "Rate limits are approximate and apply
     separately in each Cloudflare location". Plan availability is not stated.
   - It runs inside the Worker, so the request still counts. It would only add another cap on D1 and
     Durable Objects, which the limits above already bound.
3. **Accept it** for a small demo and watch the dashboard. The limits reset at 00:00 UTC.

## Storage (estimate)

- D1 on Free: 500 MB per database, 5 GB per account. A character row holds about 150 bytes of
  data (32-character id, name, look, numbers, a small inventory JSON); with SQLite overhead assume
  under 1 KB, so 500 MB holds well over 500,000 characters (estimate, not measured).
- \`guest_quota\` keeps one row per day bucket and one per IP hash (HMAC, 16 characters). It is
  not pruned, so it grows with the number of distinct IP addresses that create characters.
- Durable Object SQL: only recent-emote rows (pruned after 3 s on each write).

## CPU (unverified until deploy)

Workers Free allows 10 ms of CPU time per request. Local wall time per API request (includes
local D1 and the network stack, not CPU): median ${fmt(Math.round(n.localWallMs.api.median * 10) / 10)} ms,
p95 ${fmt(Math.round(n.localWallMs.api.p95 * 10) / 10)} ms, max ${fmt(Math.round(n.localWallMs.api.max * 10) / 10)} ms. The progress formula,
the heaviest computation, takes under 4 µs per claim even for 12 h
(\`test/unit/progress-bench.test.ts\`). Production CPU time is unverified until deploy.

## Risks

- Anyone can spend the daily Worker request allowance by sending requests; nothing in front of
  the Worker limits requests per IP. A Cloudflare rate-limiting rule would help (account change,
  not done). Guest creation is capped per IP per hour and per day (\`GUEST_LIMIT_PER_IP_HOUR\`,
  \`GUEST_LIMIT_PER_DAY\`), so new characters cannot fill the D1 write allowance.
- When the daily Worker request limit is reached, "Cloudflare returns **Error 1027**" instead of
  running the Worker until 00:00 UTC (a Worker on a route can instead fail open, bypassing the
  Worker) ([limits](https://developers.cloudflare.com/workers/platform/limits/)). When a D1 limit is
  reached, the D1 queries fail until 00:00 UTC. The client shows "server busy" for any answer that
  is not the API's JSON, and every character is kept.

## Sources (read 2026-12-06)

- Workers pricing and limits: https://developers.cloudflare.com/workers/platform/pricing/ ,
  https://developers.cloudflare.com/workers/platform/limits/
- Static assets billing: https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/
- Durable Objects pricing: https://developers.cloudflare.com/durable-objects/platform/pricing/
- Durable Object lifecycle (10 s): https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/
- WebSocket Hibernation: https://developers.cloudflare.com/durable-objects/best-practices/websockets/
- D1 pricing and limits: https://developers.cloudflare.com/d1/platform/pricing/ ,
  https://developers.cloudflare.com/d1/platform/limits/
`;
}
