// Browser flow (brief item 3) against a running dev server (`npm run launch`), in PT and EN at 1280
// and 390 px: new guest -> generated name -> zone -> dev clock +2 h -> claim -> numbers rise as the
// server says -> claiming again pays nothing -> equip changes stats -> shop purchase -> second zone ->
// emote round trip -> reload keeps the state. Screenshots and a JSON log go to artifacts/e2e.
//
//   CHROME_PATH=<chrome.exe> node scripts/e2e.mjs [--base http://127.0.0.1:8790]
/* global document, getComputedStyle -- used inside page.evaluate callbacks, which run in the page */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';

const { values } = parseArgs({
  options: { base: { type: 'string', default: 'http://127.0.0.1:8790' } },
});
const base = values.base;
const out = resolve(import.meta.dirname, '..', 'artifacts', 'e2e');
mkdirSync(out, { recursive: true });
const executablePath = process.env.CHROME_PATH;
if (!executablePath) {
  console.error('Set CHROME_PATH to a Chrome or Chrome for Testing executable.');
  process.exit(2);
}

const ZONE = { pt: 'Campina Orvalhada', en: 'Dewy Meadow' };
const RIDGE = { pt: 'Encosta das Cinzas', en: 'Ash Ridge' };
const TEXT = {
  pt: {
    play: 'Jogar',
    claim: 'Coletar',
    equip: 'Equipar',
    cooldown: 'Nada para coletar agora',
    atk: 'Ataque',
    gold: 'Ouro',
    level: 'Nível',
    buy: 'Comprar',
    continue: 'Continuar como',
  },
  en: {
    play: 'Play',
    claim: 'Claim',
    equip: 'Equip',
    cooldown: 'Nothing to claim right now',
    atk: 'Attack',
    gold: 'Gold',
    level: 'Level',
    buy: 'Buy',
    continue: 'Continue as',
  },
};

function check(condition, message, log) {
  log.push(`${condition ? 'ok  ' : 'FAIL'} ${message}`);
  if (!condition) throw new Error(message);
}

async function waitForFrame(frames, match, page) {
  for (let i = 0; i < 50; i++) {
    const found = frames.received.map((f) => JSON.parse(f)).findLast(match);
    if (found) return found;
    await page.waitForTimeout(100);
  }
  throw new Error('expected WebSocket message not received within 5 s');
}

async function stat(page, label) {
  return Number(await page.locator(`dd[data-stat="${label}"]`).textContent());
}

async function run(browser, lang, width, log) {
  const tag = `${lang}-${width}`;
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  const frames = { sent: [], received: [] };
  page.on('websocket', (ws) => {
    ws.on('framesent', (f) => frames.sent.push(String(f.payload)));
    ws.on('framereceived', (f) => frames.received.push(String(f.payload)));
  });
  const t = TEXT[lang];
  const json = async (path, action) => {
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => new URL(r.url()).pathname === path && r.request().method() === 'POST',
      ),
      action(),
    ]);
    return { status: response.status(), body: await response.json() };
  };

  const start = await page.goto(`${base}/?dev=1&lang=${lang}`, { waitUntil: 'networkidle' });
  const headers = start.headers();
  check(
    headers['content-security-policy']?.includes("script-src 'self'") &&
      headers['x-content-type-options'] === 'nosniff',
    'page sent with CSP and nosniff headers',
    log,
  );
  check(
    (await page.locator('html').getAttribute('lang')) === (lang === 'pt' ? 'pt-BR' : 'en'),
    `html lang is ${lang}`,
    log,
  );
  await page.screenshot({ path: join(out, `${tag}-1-start.png`) });

  const guest = await json('/api/guest', () =>
    page.getByRole('button', { name: t.play, exact: true }).click(),
  );
  check(guest.status === 201, `new guest -> 201 (got ${guest.status})`, log);
  const name = guest.body.state.name;
  check(/^[A-Z][a-z]{3,8}$/.test(name), `generated name "${name}"`, log);
  await page.locator('#game').waitFor();
  check((await page.locator('#who').textContent()).includes(name), 'name shown in the header', log);
  const cookies = await context.cookies();
  const session = cookies.find((c) => c.name === '__Host-pm');
  check(
    session && session.httpOnly && session.secure && session.sameSite === 'Lax',
    '__Host-pm cookie is HttpOnly, Secure, SameSite=Lax',
    log,
  );

  const zone = await json('/api/zone', () =>
    page.getByRole('button', { name: new RegExp(ZONE[lang]) }).click(),
  );
  check(zone.status === 200 && zone.body.state.zone === 'meadow', 'moved to the meadow', log);
  check(
    (await page
      .getByRole('button', { name: new RegExp(ZONE[lang]) })
      .getAttribute('aria-pressed')) === 'true',
    'zone button pressed',
    log,
  );
  const welcome = await waitForFrame(frames, (m) => m.t === 'welcome' && m.zone === 'meadow', page);
  check(
    welcome.players.some((p) => p.pid === welcome.you && p.name === name),
    `joined meadow channel ${welcome.ch}; players there: ${welcome.players.map((p) => p.name).join(', ')}`,
    log,
  );
  const town = await waitForFrame(frames, (m) => m.t === 'welcome' && m.zone === 'town', page);
  const ghosts = [...town.players, ...welcome.players].filter((p) => closedRuns.includes(p.name));
  check(
    ghosts.length === 0,
    `no players from earlier closed runs in town or meadow (${closedRuns.join(', ') || 'first run'})`,
    log,
  );
  await page.locator('#channel', { hasText: `· ${welcome.players.length} ` }).waitFor();
  log.push(`ok   UI channel line: ${await page.locator('#channel').textContent()}`);

  await page.locator('#dev').waitFor();
  const [me] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === '/api/me'),
    page.locator('#advance').click(),
  ]);
  const advanced = (await me.json()).state;
  check(
    advanced.pending.elapsedMs >= 2 * 3_600_000,
    `dev clock +2 h: pending ${Math.round(advanced.pending.elapsedMs / 60000)} min`,
    log,
  );
  log.push(`     pending: ${await page.locator('#pending').textContent()}`);

  const before = { gold: await stat(page, t.gold), level: await stat(page, t.level) };
  const claim = await json('/api/claim', () =>
    page.getByRole('button', { name: t.claim, exact: true }).click(),
  );
  check(claim.status === 200, 'claim -> 200', log);
  const c = claim.body.claim;
  const after = claim.body.state;
  check(
    c.kills > 0 && c.xp > 0 && c.gold > 0,
    `claim paid ${c.kills} kills, +${c.xp} XP, +${c.gold} gold, levels +${c.levels}`,
    log,
  );
  check(c.gold === c.kills * 2, 'gold = kills x 2 (meadow monster gold)', log);
  check(
    Math.abs(c.elapsedMs - 2 * 3_600_000) < 120_000,
    `claim window ~2 h (${Math.round(c.elapsedMs / 60000)} min)`,
    log,
  );
  check(
    after.pending.elapsedMs < c.elapsedMs - c.usedMs + 5_000,
    'window restarted (only the unfinished kill carries over)',
    log,
  );
  check(
    (await stat(page, t.gold)) === before.gold + c.gold,
    `UI gold ${before.gold} -> ${before.gold + c.gold}`,
    log,
  );
  check(
    (await stat(page, t.level)) === after.level && after.level > before.level,
    `UI level ${before.level} -> ${after.level}`,
    log,
  );
  check(
    (after.inventory.hopper_fang ?? 0) >= 1,
    `item drop in the bag: hopper_fang x${after.inventory.hopper_fang}`,
    log,
  );
  log.push(`     status: ${await page.locator('#status').textContent()}`);

  const again = await json('/api/claim', () =>
    page.getByRole('button', { name: new RegExp(`^${t.claim}`) }).click(),
  );
  check(
    again.status === 429 && again.body.error === 'cooldown',
    'claiming the same window again -> 429 cooldown',
    log,
  );
  check((await stat(page, t.gold)) === after.gold, 'gold unchanged by the second claim', log);
  check(
    (await page.locator('#status').textContent()).includes(t.cooldown),
    'cooldown message shown',
    log,
  );

  const atkBefore = await stat(page, t.atk);
  const equip = await json('/api/equip', () =>
    page.locator('#bag').getByRole('button', { name: t.equip }).first().click(),
  );
  check(
    equip.status === 200 && equip.body.state.weapon === 'hopper_fang',
    'equipped the dropped weapon',
    log,
  );
  check(
    (await stat(page, t.atk)) === atkBefore + 3,
    `UI attack ${atkBefore} -> ${atkBefore + 3}`,
    log,
  );

  check(await page.locator('#shop-card').isVisible(), 'shop shown', log);
  const buy = await json('/api/buy', () =>
    page
      .locator('#shop')
      .getByRole('button', { name: new RegExp(t.buy) })
      .first()
      .click(),
  );
  check(
    buy.status === 200 && buy.body.state.inventory.oak_club === 1,
    `shop purchase -> 200, bag: ${JSON.stringify(buy.body.state.inventory)}`,
    log,
  );
  check(
    buy.body.state.gold === equip.body.state.gold - 40,
    `gold ${equip.body.state.gold} -> ${buy.body.state.gold} (price 40)`,
    log,
  );
  check(
    (await stat(page, t.gold)) === buy.body.state.gold,
    'UI gold matches after the purchase',
    log,
  );
  check(
    (await page.locator('#bag').textContent()).includes(lang === 'pt' ? 'Clava' : 'Oak Club'),
    'bought item listed in the bag',
    log,
  );

  const ridge = await json('/api/zone', () =>
    page.getByRole('button', { name: new RegExp(RIDGE[lang]) }).click(),
  );
  check(
    ridge.status === 200 && ridge.body.state.zone === 'ridge',
    `moved to the second zone at level ${ridge.body.state?.level}`,
    log,
  );
  const ridgeWelcome = await waitForFrame(
    frames,
    (m) => m.t === 'welcome' && m.zone === 'ridge',
    page,
  );
  check(
    ridgeWelcome.players.some((p) => p.pid === ridgeWelcome.you),
    `joined ridge channel ${ridgeWelcome.ch}`,
    log,
  );
  await page.locator('#scene-title', { hasText: RIDGE[lang] }).waitFor();

  await page.locator('#emote-bar button').first().click();
  await page.waitForTimeout(500);
  check(
    frames.sent.some((f) => f === '{"t":"emote","id":"wave"}'),
    'emote sent as an id only',
    log,
  );
  check(
    frames.received.some((f) => f.includes('"t":"emote"') && f.includes('"id":"wave"')),
    'emote broadcast back by the channel',
    log,
  );
  await page.screenshot({ path: join(out, `${tag}-2-game.png`), fullPage: true });

  await page.reload({ waitUntil: 'networkidle' });
  const resumed = await json('/api/guest', () =>
    page.getByRole('button', { name: new RegExp(`${t.continue} ${name}`) }).click(),
  );
  check(resumed.status === 200, 'reload + continue -> 200 (same character, not a new one)', log);
  const s = resumed.body.state;
  const kept = ridge.body.state;
  check(
    s.name === name &&
      s.level === kept.level &&
      s.gold === kept.gold &&
      s.zone === 'ridge' &&
      s.weapon === 'hopper_fang' &&
      s.inventory.oak_club === 1,
    `state kept after reload: ${name}, level ${s.level}, ${s.gold} gold, zone ${s.zone}, weapon ${s.weapon}, oak_club ${s.inventory.oak_club}`,
    log,
  );
  await page.locator('#game').waitFor();
  await page.screenshot({ path: join(out, `${tag}-3-reloaded.png`) });

  // Chrome logs every 4xx response; exactly one is intended (the second claim's 429 above).
  const intended = errors.findIndex((e) => e.includes('status of 429'));
  if (intended >= 0) errors.splice(intended, 1);
  check(
    errors.length === 0,
    `unexpected console errors: ${errors.length}${errors.length ? ' ' + errors.join(' | ') : ''} (the intended 429 is excluded)`,
    log,
  );
  await context.close();
  closedRuns.push(name);
}

/** Names of characters whose browser context is already closed; they must not linger in channels. */
const closedRuns = [];

/**
 * Keyboard only (brief item 10): every button is reachable with Tab and shows a visible focus ring,
 * Enter and Space work, and focus stays on the control after the screen updates.
 */
async function keyboard(browser, log) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const frames = { sent: [], received: [] };
  page.on('websocket', (ws) => {
    ws.on('framesent', (f) => frames.sent.push(String(f.payload)));
    ws.on('framereceived', (f) => frames.received.push(String(f.payload)));
  });
  const focused = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      const style = el ? getComputedStyle(el) : null;
      return {
        id: el?.id ?? '',
        key: el?.dataset?.key ?? '',
        text: el?.textContent?.trim() ?? '',
        ring: style ? `${style.outlineStyle} ${style.outlineWidth}` : '',
      };
    });
  const press = (key, path) =>
    Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === path),
      page.keyboard.press(key),
    ]).then(([r]) => r.status());

  await page.goto(`${base}/?lang=en`, { waitUntil: 'networkidle' });
  await page.keyboard.press('Tab');
  let f = await focused();
  check(f.id === 'play' && f.ring === 'solid 3px', `Tab reaches Play first, ring ${f.ring}`, log);
  await page.keyboard.press('Tab');
  f = await focused();
  check(f.text === 'Português' && f.ring === 'solid 3px', 'Tab reaches the language switch', log);
  await page.keyboard.press('Shift+Tab');
  check((await press('Enter', '/api/guest')) === 201, 'Enter on Play creates the character', log);
  await page.locator('#game').waitFor();
  check((await focused()).id === 'scene-title', 'focus moves to the zone heading', log);

  // Walk the whole game screen with Tab and record every control that gets focus.
  const seen = new Map();
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab');
    const now = await focused();
    if (now.key || now.id) seen.set(now.key || now.id, now.ring);
  }
  const buttons = await page.evaluate(() =>
    [...document.querySelectorAll('#game button')]
      .filter((b) => b.offsetParent !== null)
      .map((b) => b.dataset.key || b.id || b.textContent.trim()),
  );
  const missed = buttons.filter((b) => !seen.has(b));
  check(
    missed.length === 0,
    `Tab reaches all ${buttons.length} buttons (missed: ${missed.join(', ') || 'none'})`,
    log,
  );
  const noRing = [...seen].filter(([, ring]) => ring !== 'solid 3px').map(([k]) => k);
  check(
    noRing.length === 0,
    `every focused control shows a 3 px ring (without: ${noRing.join(', ') || 'none'})`,
    log,
  );

  await page.locator('[data-key="zone:meadow"]').focus();
  check((await press('Enter', '/api/zone')) === 200, 'Enter on a zone button moves there', log);
  check(
    (await focused()).key === 'zone:meadow',
    'focus stays on the zone button after the update',
    log,
  );
  await waitForFrame(frames, (m) => m.t === 'welcome' && m.zone === 'meadow', page);
  await page.locator('[data-key="emote:wave"]').focus();
  await page.keyboard.press('Space');
  await page.waitForTimeout(300);
  check(
    frames.sent.includes('{"t":"emote","id":"wave"}'),
    'Space on an emote button sends it',
    log,
  );
  check((await focused()).key === 'emote:wave', 'focus stays on the emote button', log);
  await page.locator('[data-key="shop:oak_club"]').focus();
  check((await press('Enter', '/api/buy')) === 403, 'Enter on Buy without gold answers 403', log);
  check(
    (await page.locator('#status').textContent()).includes('Not enough gold'),
    'the refusal is announced in the status line',
    log,
  );
  check((await focused()).key === 'shop:oak_club', 'focus stays on the Buy button', log);
  await context.close();
}

const browser = await chromium.launch({ executablePath });
const results = {};
let failed = false;
for (const lang of ['pt', 'en']) {
  for (const width of [1280, 390]) {
    const tag = `${lang}-${width}`;
    const log = (results[tag] = []);
    try {
      await run(browser, lang, width, log);
    } catch (error) {
      failed = true;
      if (!log.at(-1)?.startsWith('FAIL')) log.push(`FAIL ${error.message}`);
    }
    console.log(`== ${tag}\n${log.join('\n')}`);
  }
}
{
  const log = (results['keyboard-en-1280'] = []);
  try {
    await keyboard(browser, log);
  } catch (error) {
    failed = true;
    if (!log.at(-1)?.startsWith('FAIL')) log.push(`FAIL ${error.message}`);
  }
  console.log(`== keyboard-en-1280\n${log.join('\n')}`);
}
await browser.close();
writeFileSync(join(out, 'e2e.json'), JSON.stringify(results, null, 2));
process.exit(failed ? 1 : 0);
