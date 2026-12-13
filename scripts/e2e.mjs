// Browser flow (brief item 3) against a running dev server (`npm run launch`), in PT and EN at 1280
// and 390 px: new guest -> generated name -> zone -> dev clock +2 h -> claim -> numbers rise as the
// server says -> claiming again pays nothing -> equip changes stats -> shop purchase -> second zone ->
// emote round trip -> reload keeps the state. Then, in PT and EN: the page never scrolls and the scene
// stays visible with each tab open; a channel reset caused by a flooding raw client is invisible to
// the other players, and a real loss is still reported. P4: the shop only in town (buy and sell),
// and the dialog before leaving a hunting zone ahead of the claim interval. P5: Sell All with its
// confirmation, and attack/defense in the sell list.
// Screenshots and a JSON log go to artifacts/e2e.
//
//   CHROME_PATH=<chrome.exe> node scripts/e2e.mjs [--base http://127.0.0.1:8790]
//     [--only reset|layout|hunt|gear|trade|sellall|keyboard]
/* global document, getComputedStyle, window, MutationObserver, innerWidth, innerHeight,
   requestAnimationFrame -- used inside page.evaluate callbacks, which run in the page */
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';

const { values } = parseArgs({
  options: {
    base: { type: 'string', default: 'http://127.0.0.1:8790' },
    // `reset`: only the channel reset and connection loss cases; `layout`: only the no-scroll case;
    // `hunt`: only the cosmetic hunting cases (P2); `gear`: only gear on the character (P3);
    // `trade`: only the town shop and the leave-before-claim dialog (P4); `sellall`: only Sell All
    // and the sell list's stats (P5); `keyboard`: only the keyboard run.
    only: { type: 'string', default: 'all' },
  },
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
/** The client's lost-connection and connecting texts (src/client/i18n.ts). */
const LOST = { pt: 'Sem conexão com o canal', en: 'Lost the channel connection' };
const CONNECTING = { pt: 'Conectando', en: 'Connecting' };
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
    town: 'Vila',
    shopClosed: 'A loja fica na Vila',
    goTown: 'Ir para a Vila',
    sell: 'Vender',
    inUse: 'em uso',
    claimedIn: 'Coletado na Campina Orvalhada',
    sold: 'Vendeu:',
    stayed: 'Você continua na Campina Orvalhada',
    forfeited: 'Você saiu antes da coleta',
    dialog: 'Sair antes da coleta?',
    cancel: 'Cancelar',
    leave: 'Sair mesmo assim',
    lost: 'Sair agora perde o progresso',
    seconds: /A coleta libera em (\d+) s/,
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
    town: 'Town',
    shopClosed: 'The shop is in town',
    goTown: 'Go to town',
    sell: 'Sell',
    inUse: 'in use',
    claimedIn: 'Claimed in Dewy Meadow',
    sold: 'Sold:',
    stayed: 'You stay in Dewy Meadow',
    forfeited: 'You left before the claim',
    dialog: 'Leave before the claim?',
    cancel: 'Cancel',
    leave: 'Leave anyway',
    lost: 'Leaving now loses the progress',
    seconds: /Claiming opens in (\d+) s/,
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
  const height = width === 1280 ? 720 : 844;
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  const tab = (name) => page.locator(`#tab-${name}`).click();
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

  await tab('zones');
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

  await tab('character');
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
  await tab('bag');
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

  // P4: the shop works only in town. In the meadow the tab says so and offers the way there.
  await tab('shop');
  check(
    (await page.locator('#shop-closed').isVisible()) &&
      (await page.locator('#shop-closed-text').textContent()).includes(t.shopClosed) &&
      (await page.locator('#shop button, #sell button').count()) === 0,
    'in the meadow the shop tab says it is only in town, with no buy or sell button',
    log,
  );
  // The test clock passes the claim interval, so "go to town" pays the meadow first, then moves.
  await tab('character');
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === '/api/me'),
    page.locator('#advance').click(),
  ]);
  await tab('shop');
  const toTown = await json('/api/zone', () =>
    page.getByRole('button', { name: t.goTown, exact: true }).click(),
  );
  const paid = toTown.body.claim;
  check(
    toTown.status === 200 &&
      toTown.body.state.zone === 'town' &&
      paid?.kills > 0 &&
      toTown.body.state.gold === equip.body.state.gold + paid.gold,
    `go to town after the interval pays the meadow: ${paid?.kills} kills, +${paid?.gold} gold, then moves`,
    log,
  );
  await page.locator('#status', { hasText: t.claimedIn }).waitFor();
  check(
    (await page.locator('#status').textContent()).includes(`${paid.kills}`),
    `the payout is shown: "${await page.locator('#status').textContent()}"`,
    log,
  );
  check(await page.locator('#shop').isVisible(), 'in town the shop opens', log);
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
    buy.body.state.gold === toTown.body.state.gold - 40,
    `gold ${toTown.body.state.gold} -> ${buy.body.state.gold} (price 40)`,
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
  await page.screenshot({ path: join(out, `${tag}-tab-shop.png`) });
  await tab('bag');
  await page.screenshot({ path: join(out, `${tag}-tab-bag.png`) });

  await tab('zones');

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

  await tab('emotes');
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
  let zoneRequests = 0;
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/zone') zoneRequests++;
  });
  const moves = () => zoneRequests;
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
  // Only the selected tab is in the Tab order (roving tabindex); the others are reached with arrows.
  const buttons = await page.evaluate(() =>
    [...document.querySelectorAll('#game button')]
      .filter((b) => b.offsetParent !== null && b.tabIndex >= 0)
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

  // Tabs (WAI-ARIA tabs pattern): arrows move and wrap, Home/End, selection follows focus.
  const tabState = () =>
    page.evaluate(() => {
      const tabs = [...document.querySelectorAll('[role="tab"]')];
      const selected = tabs.filter((x) => x.getAttribute('aria-selected') === 'true');
      const open = [...document.querySelectorAll('[role="tabpanel"]')].filter((x) => !x.hidden);
      return {
        focused: document.activeElement?.id ?? '',
        selected: selected.map((x) => x.id).join(','),
        inTabOrder: tabs
          .filter((x) => x.tabIndex === 0)
          .map((x) => x.id)
          .join(','),
        open: open.map((x) => x.id).join(','),
        controls: selected.map((x) => x.getAttribute('aria-controls')).join(','),
        ring: `${getComputedStyle(document.activeElement).outlineStyle} ${getComputedStyle(document.activeElement).outlineWidth}`,
      };
    });
  const expectTab = async (key, id, what) => {
    await page.keyboard.press(key);
    const s = await tabState();
    check(
      s.focused === `tab-${id}` &&
        s.selected === `tab-${id}` &&
        s.inTabOrder === `tab-${id}` &&
        s.open === `panel-${id}` &&
        s.controls === `panel-${id}` &&
        s.ring === 'solid 3px',
      `${key}: ${what} (${JSON.stringify(s)})`,
      log,
    );
  };
  await page.locator('#tab-character').focus();
  await expectTab('ArrowRight', 'bag', 'next tab selected, focused, only it in the Tab order');
  await expectTab('End', 'emotes', 'last tab');
  await expectTab('ArrowRight', 'character', 'wraps to the first');
  await expectTab('ArrowLeft', 'emotes', 'wraps to the last');
  await expectTab('Home', 'character', 'first tab');
  const openTab = async (id) => {
    await page.locator('[role="tab"][tabindex="0"]').focus();
    while ((await tabState()).selected !== `tab-${id}`) await page.keyboard.press('ArrowRight');
  };

  await openTab('zones');
  await page.locator('[data-key="zone:meadow"]').focus();
  check((await press('Enter', '/api/zone')) === 200, 'Enter on a zone button moves there', log);
  check(
    (await focused()).key === 'zone:meadow',
    'focus stays on the zone button after the update',
    log,
  );
  await waitForFrame(frames, (m) => m.t === 'welcome' && m.zone === 'meadow', page);
  await openTab('emotes');
  await page.locator('[data-key="emote:wave"]').focus();
  await page.keyboard.press('Space');
  await page.waitForTimeout(300);
  check(
    frames.sent.includes('{"t":"emote","id":"wave"}'),
    'Space on an emote button sends it',
    log,
  );
  check((await focused()).key === 'emote:wave', 'focus stays on the emote button', log);
  // In the meadow the shop is closed: its one control is "Go to town".
  await openTab('shop');
  await page.locator('#go-town').focus();

  // Server updates while the shop tab is open: another player joins the channel and waves, and the
  // 1 s pending timer runs. The open tab and the focus must not change.
  const other = await rawPlayer('meadow');
  await waitForFrame(frames, (m) => m.t === 'join' && m.p.name === other.name, page);
  other.ws.send('{"t":"emote","id":"wave"}');
  await waitForFrame(frames, (m) => m.t === 'emote' && m.from === other.pid, page);
  await page.waitForTimeout(1200);
  const kept = await tabState();
  check(
    kept.selected === 'tab-shop' &&
      kept.open === 'panel-shop' &&
      (await focused()).id === 'go-town',
    `a join, an emote and the timer keep the shop tab open and focus on Go to town (${kept.selected})`,
    log,
  );
  other.ws.close();

  // P4 dialog by keyboard: the meadow was entered seconds ago, so leaving asks first.
  check(
    (await press('Enter', '/api/zone')) === 409,
    'Enter on Go to town before the interval: 409, the dialog opens',
    log,
  );
  await page.locator('#forfeit[open]').waitFor();
  const inDialog = [(await focused()).id];
  for (const key of ['Tab', 'Tab', 'Shift+Tab', 'Shift+Tab']) {
    await page.keyboard.press(key);
    const now = await focused();
    inDialog.push(`${now.id}${now.ring === 'solid 3px' ? '' : ' (no ring)'}`);
  }
  check(
    inDialog.join() ===
      'forfeit-cancel,forfeit-confirm,forfeit-cancel,forfeit-confirm,forfeit-cancel',
    `focus starts on Cancel and Tab/Shift+Tab stay in the dialog: ${inDialog.join(' > ')}`,
    log,
  );
  const movesBeforeEsc = moves();
  await page.keyboard.press('Escape');
  await page.locator('#forfeit:not([open])').waitFor({ state: 'attached' });
  await page.waitForTimeout(500); // a move sent after Esc would be seen by now
  check(
    (await focused()).id === 'go-town' &&
      moves() === movesBeforeEsc &&
      (await page.locator('#scene-title').textContent()) !== 'Town',
    'Esc closes it as Cancel: no move request, still in the meadow, focus back on Go to town',
    log,
  );
  check((await press('Enter', '/api/zone')) === 409, 'Enter again opens the dialog again', log);
  await page.locator('#forfeit[open]').waitFor();
  await page.keyboard.press('Tab');
  check(
    (await press('Enter', '/api/zone')) === 200,
    'Tab to "Leave anyway" and Enter: the move is sent again with the confirmation and accepted',
    log,
  );
  await page.locator('#scene-title', { hasText: 'Town' }).waitFor();
  check(
    (await focused()).id === 'panel-shop',
    'Go to town is gone in town: focus stays in the shop panel',
    log,
  );
  await page.locator('[data-key="shop:oak_club"]').focus();
  check((await press('Enter', '/api/buy')) === 403, 'Enter on Buy without gold answers 403', log);
  check(
    (await page.locator('#status').textContent()).includes('Not enough gold'),
    'the refusal is announced in the status line',
    log,
  );
  check((await focused()).key === 'shop:oak_club', 'focus stays on the Buy button', log);
  await openTab('character');
  await page.locator('#claim').focus();
  const claimed = await press('Enter', '/api/claim');
  const afterClaim = await tabState();
  check(
    afterClaim.selected === 'tab-character' && afterClaim.focused === 'claim',
    `the claim result (${claimed}) keeps the tab and the focus on Claim`,
    log,
  );
  await context.close();
}

// ---------------------------------------------------------------- channel reset (P0)

const randomIp = () =>
  `198.18.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A browser player in its own context. The page records every text of the channel line and the size
 * of the player list (MutationObserver), so a change that lasts one frame is still seen.
 */
async function browserPlayer(browser, lang, route) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    // Local only: the dev server passes this header through, so each player is its own address for
    // the per-IP creation limit. Production refuses a client-sent value (README, deploy step 5).
    extraHTTPHeaders: { 'CF-Connecting-IP': randomIp() },
  });
  if (route) await context.routeWebSocket(/\/api\/ws$/, route);
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  const sockets = [];
  const requests = []; // HTTP requests; WebSocket upgrades are in `sockets`
  page.on('request', (r) => requests.push(r.url()));
  page.on('websocket', (ws) => {
    const s = { welcomes: [] };
    sockets.push(s);
    ws.on('framereceived', (f) => {
      const m = JSON.parse(String(f.payload));
      if (m.t === 'welcome') s.welcomes.push(m);
    });
  });
  await page.goto(`${base}/?lang=${lang}`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: TEXT[lang].play, exact: true }).click();
  // The list is for screen readers only (visually hidden): wait for the item, not for visibility.
  await page.locator('#players li').first().waitFor({ state: 'attached' });
  await page.evaluate(() => {
    const line = document.getElementById('channel');
    const list = document.getElementById('players');
    const log = (window.channelLog = []);
    const record = () => log.push({ text: line.textContent, n: list.children.length });
    record();
    new MutationObserver(record).observe(line, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    new MutationObserver(record).observe(list, { childList: true });
    // Every change of the connection live region (what a screen reader would announce).
    const region = document.getElementById('connection');
    const announced = (window.connectionLog = []);
    new MutationObserver(() => announced.push(region.textContent)).observe(region, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  });
  const count = () => page.locator('#players li').count();
  const channelLog = () => page.evaluate(() => window.channelLog);
  const mark = (label) => page.evaluate((l) => window.channelLog.push({ mark: l }), label);
  const connectionLog = () => page.evaluate(() => window.connectionLog);
  return { context, page, errors, sockets, requests, count, channelLog, connectionLog, mark };
}

async function until(condition, ms, what) {
  for (let waited = 0; waited < ms; waited += 100) {
    if (await condition()) return;
    await sleep(100);
  }
  throw new Error(`timed out after ${ms} ms waiting for ${what}`);
}

/** A new guest's cookie, created outside the browser. */
async function rawGuest() {
  const guest = await fetch(`${base}/api/guest`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json', 'CF-Connecting-IP': randomIp() },
    body: '{}',
  });
  const cookie = /__Host-pm=[^;]+/.exec(guest.headers.get('set-cookie') ?? '')?.[0];
  if (!cookie) throw new Error(`guest -> ${guest.status}`);
  return cookie;
}

/**
 * A player outside the browser, in the given zone's channel. With `gear` ({ weapon, armor } shop item
 * ids) it first earns gold (meadow, dev clock +2 h, then the move to town pays it), buys the items in
 * town (P4: the shop is only there), equips them and moves on, so its presence shows them.
 */
async function rawPlayer(zone, gear = null) {
  const ip = randomIp();
  const post = (path, body, cookie) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        Origin: base,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': ip,
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  const guest = await post('/api/guest', {});
  const cookie = /__Host-pm=[^;]+/.exec(guest.headers.get('set-cookie') ?? '')?.[0];
  const { name } = (await guest.json()).state;
  if (gear) {
    await post('/api/zone', { zone: 'meadow' }, cookie);
    await post('/api/dev/clock', { advanceMs: 2 * 3_600_000 }, cookie);
    const paid = await post('/api/zone', { zone: 'town' }, cookie);
    if (paid.status !== 200) throw new Error(`raw player to town -> ${paid.status}`);
    for (const [slot, item] of Object.entries(gear)) {
      const bought = await post('/api/buy', { item }, cookie);
      const equipped = await post('/api/equip', { slot, item }, cookie);
      if (bought.status !== 200 || equipped.status !== 200) {
        throw new Error(`raw player gear -> ${bought.status}, ${equipped.status}`);
      }
    }
  }
  const moved = await post('/api/zone', { zone }, cookie);
  if (moved.status !== 200) throw new Error(`raw player zone -> ${moved.status}`);
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/api/ws`, {
    headers: { Origin: base, Cookie: cookie },
  });
  const welcome = await new Promise((resolve) => {
    ws.onmessage = (e) => JSON.parse(e.data).t === 'welcome' && resolve(JSON.parse(e.data));
  });
  return { ws, name, pid: welcome.you };
}

/**
 * A player outside the browser that rejoins only 2.5 s after a reset (like a slow connection). The
 * browser pages must keep it listed meanwhile, although their own welcome arrives first.
 */
async function slowPlayer() {
  const cookie = await rawGuest();
  const player = { closes: [], ws: null, stop: false };
  const open = () =>
    new Promise((resolve) => {
      const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/api/ws`, {
        headers: { Origin: base, Cookie: cookie },
      });
      ws.onmessage = (e) => JSON.parse(e.data).t === 'welcome' && resolve();
      ws.onclose = (e) => {
        player.closes.push(e.code);
        if (e.code === 4004 && !player.stop) setTimeout(open, 2500);
      };
      player.ws = ws;
    });
  await open();
  return player;
}

/** A raw WebSocket client that ignores the server's close frame (like scripts/flood-check.mjs). */
async function rawFlooder() {
  const cookie = await rawGuest();
  const url = new URL(`${base}/api/ws`);
  const upgrade = () =>
    new Promise((done) => {
      const req = http.request({
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        headers: {
          Origin: base,
          Cookie: cookie,
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        },
      });
      req.on('upgrade', (_res, socket) => done({ status: 101, socket }));
      req.on('response', (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => done({ status: res.statusCode, body }));
      });
      req.end();
    });
  const joined = await upgrade();
  if (joined.status !== 101) throw new Error(`flooder join -> ${joined.status}`);
  const flooder = { socket: joined.socket, closeCode: null, upgrade };
  joined.socket.on('data', (buf) => {
    const i = buf.indexOf(0x88);
    if (i >= 0 && flooder.closeCode === null && i + 3 < buf.length) {
      flooder.closeCode = buf.readUInt16BE(i + 2);
    }
  });
  joined.socket.on('error', () => {});
  flooder.flood = (n) => {
    for (let k = 0; k < n; k++) {
      const payload = Buffer.from('{"t":"emote","id":"wave"}');
      const mask = randomBytes(4);
      joined.socket.write(
        Buffer.concat([
          Buffer.from([0x81, 0x80 | payload.length]),
          mask,
          Buffer.from(payload.map((b, j) => b ^ mask[j % 4])),
        ]),
      );
    }
  };
  return flooder;
}

/**
 * Two browser players and a raw flooder in one channel. The flooder is cut off (4003) and the channel
 * resets (4004 to the others): the browser players must rejoin without the lost-connection text,
 * their player list must never shrink below the two of them, and they must end in the same channel.
 */
async function reset(browser, lang, log) {
  const players = [await browserPlayer(browser, lang), await browserPlayer(browser, lang)];
  const slow = await slowPlayer();
  try {
    await resetWith(players, slow, log, lang);
  } finally {
    slow.stop = true;
    slow.ws.close();
    for (const p of players) await p.context.close();
  }
}

async function resetWith(players, slow, log, lang) {
  const counts = () => Promise.all(players.map((p) => p.count()));
  const same = async (n) => (await counts()).every((c) => c === n);
  // Both pages list each other and the slow player (and anyone else already here): n players.
  await until(
    async () => (await counts())[1] >= 3 && (await same((await counts())[1])),
    5000,
    'both pages listing each other and the slow player',
  );
  const n = (await counts())[0];
  const flooder = await rawFlooder();
  await until(() => same(n + 1), 5000, 'the flooder listed in both pages');
  const before = await Promise.all(players.map((p) => p.page.locator('#channel').textContent()));
  const roles = await players[0].page.evaluate(() => {
    const line = document.getElementById('channel');
    return {
      line: `${line.getAttribute('role')}/${line.getAttribute('aria-live')}`,
      region: document.getElementById('connection').getAttribute('role'),
    };
  });
  check(
    roles.line === 'null/null' && roles.region === 'status',
    `the count line is plain (role/aria-live ${roles.line}); connection problems have their own live region (role="${roles.region}")`,
    log,
  );
  check(before[0] === before[1], `both in "${before[0]}" with the flooder`, log);
  for (const p of players) await p.mark('flood');
  const requestsBefore = players.map((p) => p.requests.length);
  flooder.flood(50);
  await until(
    () => players.every((p) => p.sockets.length === 2 && p.sockets[1].welcomes.length),
    10_000,
    'both pages rejoined',
  );
  await until(() => same(n), 10_000, `both pages listing ${n} again`);
  await until(
    () => slow.closes.length === 1 && slow.ws.readyState === 1,
    5000,
    'the slow player back',
  );
  check(slow.closes[0] === 4004, `the slow player got 4004 and rejoined after 2.5 s`, log);
  await sleep(1500); // a late change to the list or the line would still be recorded
  check(flooder.closeCode === 4003, `the flooder got 4003 (got ${flooder.closeCode})`, log);
  const rejoin = await flooder.upgrade();
  rejoin.socket?.destroy();
  flooder.socket.destroy();
  check(
    rejoin.status === 429 && /"blocked"/.test(rejoin.body ?? ''),
    `the flooder is blocked: rejoin -> ${rejoin.status}`,
    log,
  );
  for (const [i, p] of players.entries()) {
    const entries = await p.channelLog();
    const after = entries.slice(entries.findIndex((e) => e.mark === 'flood') + 1);
    const texts = [...new Set(after.map((e) => e.text).filter(Boolean))];
    const sizes = after.map((e) => e.n).filter((size) => size !== undefined);
    log.push(`     player ${i + 1} channel line during the reset: ${JSON.stringify(texts)}`);
    log.push(`     player ${i + 1} list sizes during the reset: ${JSON.stringify(sizes)}`);
    check(
      !texts.some((x) => x.includes(LOST[lang])),
      `player ${i + 1}: no "${LOST[lang]}…" during the reset`,
      log,
    );
    check(
      !texts.some((x) => x.includes(CONNECTING[lang])),
      `player ${i + 1}: no "${CONNECTING[lang]}…" either`,
      log,
    );
    check(
      Math.min(...sizes) >= n,
      `player ${i + 1}: the list never dropped below the ${n} players besides the flooder (min ${Math.min(...sizes)})`,
      log,
    );
    const extra = p.requests.slice(requestsBefore[i]);
    check(
      p.sockets.length === 2 && extra.length === 0,
      `player ${i + 1}: the rejoin was 1 WebSocket and no other request (${JSON.stringify(extra)})`,
      log,
    );
    const announced = await p.connectionLog();
    check(
      announced.length === 0,
      `player ${i + 1}: the connection live region got ${announced.length} changes through the joins and leaves of the flooder, the second page and the slow player and its own quiet rejoin (${JSON.stringify(announced)})`,
      log,
    );
    const [first, second] = p.sockets.map((s) => s.welcomes[0]);
    check(
      second.zone === first.zone && second.ch === first.ch && second.you === first.you,
      `player ${i + 1}: rejoined ${second.zone} channel ${second.ch} with the same public id`,
      log,
    );
    check(
      (await p.page.locator('#channel').textContent()) ===
        before[0].replace(`· ${n + 1} `, `· ${n} `),
      `player ${i + 1}: channel line "${await p.page.locator('#channel').textContent()}"`,
      log,
    );
    check(
      p.errors.length === 0,
      `player ${i + 1}: no console errors (${p.errors.join(' | ')})`,
      log,
    );
  }
  await players[0].page.screenshot({ path: join(out, `reset-${lang}.png`) });
}

/**
 * A real loss is still reported. Chrome's offline mode does not end an open WebSocket (measured), so
 * the page's WebSocket is routed through Playwright: the "server" closes it with 1006 and refuses
 * every reconnect until it is back. Then a reset (4004) while the server is down: the quiet rejoin
 * fails, so the page must fall back to the lost-connection text and its back-off, not retry quietly
 * in a loop.
 */
async function outage(browser, lang, log) {
  let down = false;
  let refused = 0;
  const live = [];
  const player = await browserPlayer(browser, lang, (ws) => {
    if (down) {
      refused++;
      ws.close({ code: 1006 });
      return;
    }
    ws.connectToServer();
    live.push(ws);
  });
  const line = () => player.page.locator('#connection').textContent();
  const count = () => player.page.locator('#channel');
  const backOnline = async () => {
    down = false;
    await until(
      async () => (await line()) === '' && (await count().isVisible()),
      20_000,
      'the live region to clear and the count line to come back',
    );
    check(true, `back online: region empty, line "${await count().textContent()}"`, log);
  };
  try {
    down = true;
    for (const ws of live.splice(0)) ws.close({ code: 1006 });
    await until(async () => refused >= 2, 10_000, 'two refused reconnects');
    const during = await line();
    const announced = await player.page
      .getByRole('status')
      .filter({ hasText: LOST[lang] })
      .getAttribute('id');
    const recorded = await player.connectionLog();
    check(
      announced === 'connection' &&
        !(await count().isVisible()) &&
        recorded.length === 1 &&
        recorded[0].includes(LOST[lang]),
      `outage: the lost text is in the live region #${announced} once across ${refused} retries (recorded by the same observer the reset case uses: ${JSON.stringify(recorded)}) and replaces the count line`,
      log,
    );
    check(
      during.includes(LOST[lang]),
      `outage: after ${refused} refused reconnects the line says "${during}"`,
      log,
    );
    await backOnline();
    down = true;
    const refusedBefore = refused;
    for (const ws of live.splice(0)) ws.close({ code: 4004, reason: 'channel_reset' });
    await sleep(2500);
    const tries = refused - refusedBefore;
    const afterReset = await line();
    check(
      afterReset.includes(LOST[lang]) && tries >= 1 && tries <= 3,
      `reset while down: ${tries} tries in 2.5 s (quiet one, then back-off), line "${afterReset}"`,
      log,
    );
    await backOnline();
  } finally {
    await player.context.close();
  }
}

// ---------------------------------------------------------------- hunting (P2, cosmetic)

/** Same walkable area and respawn rules as src/client/scene.ts (GROUND, RESPAWN_MIN_DISTANCE...). */
const GROUND = { x0: 60, x1: 740, y0: 205, y1: 340 };
const RESPAWN_MIN_DISTANCE = 150;
const PLAYER_CLEARANCE = 40;
/**
 * Expected time per kill in the meadow at level 1 without gear, from the shared formula
 * (src/shared/progress.ts fightPlan): search 6000 + ceil(12 hp / 4 atk) = 3 hits x 2000 + rest
 * ceil(3 hits x (3 atk - 1 def) / 2 hp/s) = 3000 ms.
 */
const MEADOW_L1_KILL_MS = 6000 + 3 * 2000 + 3000;

/** A browser player in the meadow (dev server, so the read-only scene hook exists). */
async function hunter(browser, lang, options = {}) {
  const context = await browser.newContext({
    viewport: options.viewport ?? { width: 1280, height: 720 },
    reducedMotion: options.reducedMotion ?? 'no-preference',
    extraHTTPHeaders: { 'CF-Connecting-IP': randomIp() },
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const requests = [];
  const sent = [];
  const received = [];
  page.on('request', (r) => requests.push(r.url()));
  page.on('websocket', (ws) => {
    ws.on('framesent', (f) => sent.push(String(f.payload)));
    ws.on('framereceived', (f) => received.push(String(f.payload)));
  });
  await page.goto(`${base}/?dev=1&lang=${lang}`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: TEXT[lang].play, exact: true }).click();
  await page.locator('#dev').waitFor(); // the hook is installed with the dev clock
  await page.locator('#tab-zones').click();
  await page.getByRole('button', { name: new RegExp(ZONE[lang]) }).click();
  await page.locator('#scene-title', { hasText: ZONE[lang] }).waitFor();
  await page.locator('#channel', { hasText: '·' }).waitFor();
  const scene = () => page.evaluate(() => window.portmmoTest.scene());
  const events = () => page.evaluate(() => window.portmmoTest.events());
  return { context, page, errors, requests, sent, received, scene, events };
}

const kills = (events, pid) => events.filter((e) => e.t === 'death' && (!pid || e.pid === pid));

/**
 * The own character and two other players hunt in the meadow for 60 s: attacks, deaths and respawns
 * follow the formula's pace and the respawn rules, nothing is sent, and town stops the fights.
 */
async function hunt(browser, lang, log) {
  const h = await hunter(browser, lang);
  const others = [await rawPlayer('meadow'), await rawPlayer('meadow')];
  try {
    await until(async () => (await h.scene()).actors.length === 3, 5000, 'three characters');
    const start = await h.scene();
    const self = start.actors.find((a) => a.self).pid;
    const before = {
      requests: h.requests.length,
      sent: h.sent.length,
      events: (await h.events()).length,
    };
    await sleep(60_000);
    const extra = h.requests.slice(before.requests);
    check(
      extra.length === 0 && h.sent.length === before.sent,
      `60 s of hunting: ${extra.length} HTTP requests, ${h.sent.length - before.sent} WebSocket messages sent`,
      log,
    );
    const events = (await h.events()).slice(before.events);
    const own = kills(events, self);
    const gaps = own.slice(1).map((e, i) => e.at - own[i].at);
    const mean = gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length);
    check(
      own.length >= 3 && Math.abs(mean - MEADOW_L1_KILL_MS) <= 1500,
      `own character: ${own.length} kills in 60 s, one every ${Math.round(mean)} ms (formula: ${MEADOW_L1_KILL_MS} ms per kill, cosmetic)`,
      log,
    );
    // The swings of each fight: the 5 s before the kill (a respawned monster keeps its id).
    const hitsPerKill = own.map(
      (d) =>
        events.filter(
          (e) =>
            e.t === 'attack' &&
            e.monster === d.monster &&
            e.pid === self &&
            e.at > d.at - 5000 &&
            e.at <= d.at,
        ).length,
    );
    check(
      hitsPerKill.every((n) => n === 3),
      `each kill took 3 swings (12 hp / 4 attack): ${JSON.stringify(hitsPerKill)}`,
      log,
    );
    const byOthers = others.map((o) => kills(events, o.pid).length);
    check(
      byOthers.every((n) => n >= 2),
      `the two other players fight on this screen too: ${byOthers.join(' and ')} kills`,
      log,
    );
    const respawns = events.filter((e) => e.t === 'respawn');
    const bad = respawns.filter(
      (r) =>
        Math.hypot(r.x - r.from.x, r.y - r.from.y) < RESPAWN_MIN_DISTANCE ||
        r.x < GROUND.x0 ||
        r.x > GROUND.x1 ||
        r.y < GROUND.y0 ||
        r.y > GROUND.y1 ||
        r.nearestPlayer < PLAYER_CLEARANCE,
    );
    const moved = respawns.map((r) => Math.round(Math.hypot(r.x - r.from.x, r.y - r.from.y)));
    check(
      respawns.length >= kills(events).length - 3 && bad.length === 0,
      `${respawns.length} respawns, each at least ${RESPAWN_MIN_DISTANCE} away (min ${Math.min(...moved)}), on the ground, at least ${PLAYER_CLEARANCE} from every player (min ${Math.round(Math.min(...respawns.map((r) => r.nearestPlayer)))})`,
      log,
    );
    const end = await h.scene();
    check(
      end.critters.length === start.critters.length,
      `monsters on screen stay constant: ${start.critters.length} -> ${end.critters.length}`,
      log,
    );
    await h.page.screenshot({ path: join(out, `hunt-${lang}.png`) });
    await h.page.locator('#tab-zones').click();
    await h.page.getByRole('button', { name: new RegExp(lang === 'pt' ? 'Vila' : 'Town') }).click();
    await h.page.locator('#scene-title', { hasText: lang === 'pt' ? 'Vila' : 'Town' }).waitFor();
    const inTown = (await h.events()).length;
    await sleep(5000);
    const town = await h.scene();
    const townEvents = (await h.events()).slice(inTown);
    check(
      town.critters.length === 0 &&
        townEvents.length === 0 &&
        town.actors.every((a) => a.phase === 'idle'),
      `town: no monsters, no fights in 5 s, everyone resting (${town.actors.map((a) => a.phase).join(', ')})`,
      log,
    );
    check(h.errors.length === 0, `no page errors (${h.errors.join(' | ')})`, log);
  } finally {
    for (const o of others) o.ws.close();
    await h.context.close();
  }
}

/** prefers-reduced-motion: nobody walks or swings; fights still show (ring, sword mark), kills still happen. */
async function reduced(browser, lang, log) {
  const h = await hunter(browser, lang, {
    viewport: { width: 390, height: 844 },
    reducedMotion: 'reduce',
  });
  try {
    const first = await h.scene();
    check(first.reduced === true, 'the scene sees prefers-reduced-motion: reduce', log);
    await sleep(12_000);
    const last = await h.scene();
    const movedActors = last.actors.filter((a) => {
      const was = first.actors.find((b) => b.pid === a.pid);
      return was && (was.x !== a.x || was.y !== a.y);
    });
    const events = await h.events();
    const respawned = new Set(events.filter((e) => e.t === 'respawn').map((e) => e.monster));
    const movedCritters = last.critters.filter((c) => {
      const was = first.critters.find((d) => d.id === c.id);
      return was && !respawned.has(c.id) && (was.x !== c.x || was.y !== c.y);
    });
    check(
      movedActors.length === 0 && movedCritters.length === 0,
      `12 s: no character and no monster moved (${movedActors.length}, ${movedCritters.length})`,
      log,
    );
    check(
      kills(events).length >= 1,
      `the fight still shows without motion: ${events.filter((e) => e.t === 'attack').length} hits and ${kills(events).length} kill(s) (ring under the target, sword mark, monster disappears)`,
      log,
    );
    await h.page.locator('#canvas').screenshot({ path: join(out, `reduced-${lang}.png`) });
  } finally {
    await h.context.close();
  }
}

/**
 * Frame intervals at 390x844 with 4x CPU throttling and a full channel (40 characters, each with a
 * weapon and an armor), and the hidden-tab pause.
 */
async function perf(browser, log) {
  const h = await hunter(browser, 'pt', { viewport: { width: 390, height: 844 } });
  const others = [];
  try {
    // Every character wears a weapon and an armor (P3): 4 combinations of shop items.
    await goShopping(h.page, 'pt', ['copper_hatchet', 'riveted_jerkin']);
    for (const id of ['copper_hatchet', 'riveted_jerkin']) await toggleGear(h, 'pt', id);
    for (let i = 0; i < 39; i++) {
      const weapon = ['oak_club', 'copper_hatchet'][i % 2];
      const armor = ['quilted_vest', 'riveted_jerkin'][(i >> 1) % 2];
      others.push(await rawPlayer('meadow', { weapon, armor }));
    }
    await until(async () => (await h.scene()).actors.length === 40, 15_000, '40 characters');
    const cdp = await h.context.newCDPSession(h.page);
    // Proof that the throttle applies: the same JavaScript work, timed at 1x and at 4x.
    const work = () =>
      h.page.evaluate(() => {
        const t0 = performance.now();
        let x = 0;
        for (let i = 0; i < 3e6; i++) x += Math.sqrt(i);
        return performance.now() - t0 + (x < 0 ? 1 : 0);
      });
    const plain = await work();
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const slowed = await work();
    log.push(`     same work: ${plain.toFixed(1)} ms at 1x, ${slowed.toFixed(1)} ms at 4x`);
    await sleep(2000);
    const intervals = await h.page.evaluate(
      () =>
        new Promise((done) => {
          const out = [];
          let last = performance.now();
          const end = last + 10_000;
          const tick = (now) => {
            out.push(now - last);
            last = now;
            if (now < end) requestAnimationFrame(tick);
            else done(out);
          };
          requestAnimationFrame(tick);
        }),
    );
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    const sorted = intervals.slice(1).sort((a, b) => a - b);
    const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
    const scene = await h.scene();
    check(
      at(0.95) <= 33 && slowed > plain * 2.5 && scene.actors.every((x) => x.weapon && x.armor),
      `390x844, CPU 4x slower, ${scene.actors.length} characters (${scene.actors.filter((x) => x.weapon && x.armor).length} with weapon and armor) and ${scene.critters.length} monsters: ${sorted.length} frames in 10 s, median ${at(0.5).toFixed(1)} ms, p95 ${at(0.95).toFixed(1)} ms, max ${sorted.at(-1).toFixed(1)} ms`,
      log,
    );
    // Hidden tab. Headless Chrome never reports a page as hidden (measured: neither another tab in
    // front nor a minimized window changes document.hidden), so the page is told it is hidden the
    // way a browser does it: document.hidden plus a visibilitychange event. The page's own
    // animation frames keep running meanwhile, so only the scene's pause can stop its drawing.
    const setHidden = (value) =>
      h.page.evaluate((v) => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => v });
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => (v ? 'hidden' : 'visible'),
        });
        document.dispatchEvent(new Event('visibilitychange'));
      }, value);
    const pageFrames = () =>
      h.page.evaluate(
        () =>
          new Promise((done) => {
            let n = 0;
            const end = performance.now() + 1000;
            const tick = (now) => (n++, now < end ? requestAnimationFrame(tick) : done(n));
            requestAnimationFrame(tick);
          }),
      );
    await setHidden(true);
    const f0 = (await h.scene()).frames;
    const browserFrames = await pageFrames();
    const f1 = (await h.scene()).frames;
    await setHidden(false);
    await sleep(500);
    const f2 = (await h.scene()).frames;
    check(
      f1 - f0 <= 1 && browserFrames > 30 && f2 - f1 > 10,
      `hidden tab: the scene drew ${f1 - f0} frames in 1 s while the page had ${browserFrames} animation frames, then ${f2 - f1} frames in 0.5 s after it is shown again`,
      log,
    );
  } finally {
    for (const o of others) o.ws.close();
    await h.context.close();
  }
}

// ---------------------------------------------------------------- gear on the character (P3)

/** The shop items the gear case buys (prices 40 and 60); a claim after +2 h pays far more. */
const GEAR = { weapon: 'oak_club', armor: 'quilted_vest' };
const UNEQUIP = { pt: 'Remover', en: 'Remove' };

/** Gold for a browser player on the dev server: clock +2 h, then a claim (Character tab). */
async function earnGold(page, lang) {
  await page.locator('#tab-character').click();
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === '/api/me'),
    page.locator('#advance').click(),
  ]);
  const [claimed] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === '/api/claim'),
    page.getByRole('button', { name: TEXT[lang].claim, exact: true }).click(),
  ]);
  if (claimed.status() !== 200) throw new Error(`claim -> ${claimed.status()}`);
  return (await claimed.json()).state;
}

/**
 * The town shop (P4: only there): test clock +2 h, so leaving the meadow pays it without a dialog,
 * then "Go to town", buy the items, and back to the meadow. Resolves with the state the move paid.
 */
async function goShopping(page, lang, ids) {
  await page.locator('#tab-character').click();
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === '/api/me'),
    page.locator('#advance').click(),
  ]);
  await page.locator('#tab-shop').click();
  const [moved] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === '/api/zone'),
    page.locator('#go-town').click(),
  ]);
  if (moved.status() !== 200) throw new Error(`to town -> ${moved.status()}`);
  for (const id of ids) await buyItem(page, id);
  await page.locator('#tab-zones').click();
  const [back] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === '/api/zone'),
    page.locator('[data-key="zone:meadow"]').click(),
  ]);
  if (back.status() !== 200) throw new Error(`back to the meadow -> ${back.status()}`);
  await page.locator('#scene-title', { hasText: ZONE[lang] }).waitFor();
  return (await moved.json()).state;
}

/** Buys a shop item through the Shop tab (in town). */
async function buyItem(page, id) {
  await page.locator('#tab-shop').click();
  const [bought] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === '/api/buy'),
    page.locator(`[data-key="shop:${id}"]`).click(),
  ]);
  if (bought.status() !== 200) throw new Error(`buy ${id} -> ${bought.status()}`);
}

/**
 * Clicks the item's Equip/Remove button in the Bag tab. Resolves with the server's answer and what
 * the own scene holds at the moment the page shows that answer (the Bag button changes), which the
 * next animation frame draws.
 */
async function toggleGear(h, lang, id) {
  await h.page.locator('#tab-bag').click();
  const requestsBefore = h.requests.length;
  const sentBefore = h.sent.length;
  const seen = h.page.evaluate(
    ([key, labels]) =>
      new Promise((done) => {
        const button = () => document.querySelector(`[data-key="${key}"]`);
        const start = button().textContent;
        const observer = new MutationObserver(() => {
          const text = button()?.textContent;
          if (!text || text === start || !labels.includes(text)) return;
          observer.disconnect();
          const self = window.portmmoTest.scene().actors.find((a) => a.self);
          done({ text, self, frames: window.portmmoTest.scene().frames });
        });
        observer.observe(document.getElementById('bag'), {
          subtree: true,
          childList: true,
          characterData: true,
        });
      }),
    [`bag:${id}`, [TEXT[lang].equip, UNEQUIP[lang]]],
  );
  const clickedAt = Date.now();
  const [response] = await Promise.all([
    h.page.waitForResponse((r) => new URL(r.url()).pathname === '/api/equip'),
    h.page.locator(`[data-key="bag:${id}"]`).click(),
  ]);
  const state = (await response.json()).state;
  const shown = await seen;
  return {
    status: response.status(),
    state,
    shown,
    clickedAt,
    requests: h.requests.slice(requestsBefore).map((u) => new URL(u).pathname),
    sent: h.sent.length - sentBefore,
  };
}

/**
 * Resolves with Date.now() in the page when its scene shows `pid` with this weapon and armor, or
 * with `at: null` after 5 s.
 */
function watchLook(h, pid, weapon, armor) {
  return h.page.evaluate(
    ([pid, weapon, armor]) =>
      new Promise((done) => {
        const end = Date.now() + 5000;
        const tick = () => {
          const a = window.portmmoTest.scene().actors.find((x) => x.pid === pid);
          if (a && a.weapon === weapon && a.armor === armor)
            done({ at: Date.now(), level: a.level });
          else if (Date.now() > end) done({ at: null, level: a?.level });
          else requestAnimationFrame(tick);
        };
        tick();
      }),
    [pid, weapon, armor],
  );
}

/**
 * Gear on the character: the own look follows the server's answer at once, a second player in the
 * channel sees each change within 1 s (from the server's look event), a player who joins later sees
 * the current gear, a look message forged by a client changes nothing, and the swing draws the
 * equipped weapon. Each equip is one HTTP request and no WebSocket message from the page.
 */
async function gear(browser, lang, log) {
  const a = await hunter(browser, lang);
  const b = await hunter(browser, lang);
  let c = null;
  let forger = null;
  try {
    const self = async (h) => (await h.scene()).actors.find((x) => x.self);
    const me = await self(a);
    const levelled = await earnGold(a.page, lang);
    await until(async () => (await self(a)).level === levelled.level, 1000, 'own level');
    check(
      (await self(a)).level === levelled.level,
      `own level follows the claim at once: ${me.level} -> ${(await self(a)).level}`,
      log,
    );
    await goShopping(a.page, lang, Object.values(GEAR));
    await until(async () => (await b.scene()).actors.some((x) => x.pid === me.pid), 5000, 'A on B');

    const delays = [];
    const steps = [
      ['weapon', GEAR.weapon, GEAR.weapon, null],
      ['armor', GEAR.armor, GEAR.weapon, GEAR.armor],
    ];
    for (const [slot, id, weapon, armor] of steps) {
      const onB = watchLook(b, me.pid, weapon, armor);
      const t = await toggleGear(a, lang, id);
      check(
        t.status === 200 &&
          t.state[slot] === id &&
          t.shown.self.weapon === weapon &&
          t.shown.self.armor === armor,
        `equip ${id}: own character shows it when the answer is shown (scene: ${t.shown.self.weapon}, ${t.shown.self.armor}; button "${t.shown.text}")`,
        log,
      );
      check(
        t.requests.join() === '/api/equip' && t.sent === 0,
        `equip ${id}: 1 HTTP request (${t.requests.join(', ')}), ${t.sent} WebSocket messages sent`,
        log,
      );
      const seenOnB = await onB;
      delays.push(seenOnB.at - t.clickedAt);
      check(
        seenOnB.at !== null && seenOnB.at - t.clickedAt <= 1000 && seenOnB.level === t.state.level,
        `equip ${id}: the second player sees it ${seenOnB.at - t.clickedAt} ms after the click (level ${seenOnB.level})`,
        log,
      );
    }

    // The swing draws the equipped weapon (P2 attack animation).
    await until(
      async () =>
        (await a.events()).some(
          (e) => e.t === 'attack' && e.pid === me.pid && e.weapon === GEAR.weapon,
        ),
      25_000,
      'an attack with the equipped weapon',
    );
    log.push(`ok   the own swings draw the equipped weapon (${GEAR.weapon})`);

    c = await hunter(browser, lang);
    await until(async () => (await c.scene()).actors.some((x) => x.pid === me.pid), 5000, 'A on C');
    const onC = (await c.scene()).actors.find((x) => x.pid === me.pid);
    check(
      onC.weapon === GEAR.weapon && onC.armor === GEAR.armor,
      `a player who joins later sees the current gear (${onC.weapon}, ${onC.armor})`,
      log,
    );

    // A client cannot set its own look: forged messages from a raw client in the same channel.
    forger = await rawPlayer('meadow');
    await until(
      async () => (await b.scene()).actors.some((x) => x.pid === forger.pid),
      5000,
      'forger on B',
    );
    const errors = [];
    forger.ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.t === 'error') errors.push(m.code);
    };
    const looksOnB = () =>
      b.received.map((f) => JSON.parse(f)).filter((m) => m.t === 'look' && m.p.pid === forger.pid)
        .length;
    for (const forged of [
      { t: 'look', weapon: 'mole_claw', armor: 'ashweave_coat' },
      { t: 'look', p: { weapon: 'mole_claw' } },
      { t: 'emote', id: 'wave', weapon: 'mole_claw' },
    ]) {
      forger.ws.send(JSON.stringify(forged));
    }
    await until(async () => errors.length === 3, 3000, 'three refusals');
    await sleep(500);
    const forgerOnB = (await b.scene()).actors.find((x) => x.pid === forger.pid);
    check(
      looksOnB() === 0 && forgerOnB.weapon === null && forgerOnB.armor === null,
      `a forged look from a client is refused (${errors.join(', ')}) and changes nothing on another screen`,
      log,
    );

    const t = await toggleGear(a, lang, GEAR.weapon);
    const onB = await watchLook(b, me.pid, null, GEAR.armor);
    check(
      t.status === 200 && t.state.weapon === null && t.shown.self.weapon === null,
      `remove ${GEAR.weapon}: own character shows it at once; the second player ${onB.at - t.clickedAt} ms later`,
      log,
    );
    check(
      onB.at !== null && onB.at - t.clickedAt <= 1000,
      `every change reached the second player within 1 s (${[...delays, onB.at - t.clickedAt].join(', ')} ms)`,
      log,
    );
    await a.page.screenshot({ path: join(out, `gear-${lang}.png`) });
    check(
      [a, b, c].every((h) => h.errors.length === 0),
      `no page errors (${[a, b, c].flatMap((h) => h.errors).join('; ')})`,
      log,
    );
  } finally {
    forger?.ws.close();
    for (const h of [a, b, c]) await h?.context.close();
  }
}

// ---------------------------------------------------------------- town shop and dialog (P4)

/** What the dialog shows and where focus is; `box` is inside the window. */
function dialogState(page, id = 'forfeit') {
  return page.evaluate((id) => {
    const d = document.getElementById(id);
    const r = d.getBoundingClientRect();
    const doc = document.scrollingElement;
    const labelledBy = document.getElementById(d.getAttribute('aria-labelledby'));
    return {
      open: d.open,
      modal: d.matches(':modal'),
      ariaModal: d.getAttribute('aria-modal'),
      name: labelledBy?.textContent ?? '',
      text: d.textContent.replace(/\s+/g, ' ').trim(),
      focus: document.activeElement?.id || document.activeElement?.dataset?.key || '',
      inside:
        r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight + 0.5 && r.right <= innerWidth + 0.5,
      noScroll: doc.scrollWidth <= innerWidth && doc.scrollHeight <= innerHeight,
      size: `${Math.round(r.width)}x${Math.round(r.height)} in ${innerWidth}x${innerHeight}`,
    };
  }, id);
}

/**
 * The town shop and the leave-before-claim dialog, through the UI: outside town the shop is closed
 * (no trade button, no trade request); leaving the meadow before the claim interval opens the dialog
 * (Cancel, Esc, Confirm), which keeps focus and layout under server updates at the 4 viewports; after
 * the interval "Go to town" pays and shows the payout; in town buy, equip, sell an extra copy, and an
 * equipped last copy has no sell button.
 */
async function trade(browser, lang, log) {
  const t = TEXT[lang];
  const h = await hunter(browser, lang);
  const { page } = h;
  let other = null;
  const zoneBodies = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/zone') zoneBodies.push(r.postData());
  });
  const consoleErrors = [];
  page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
  const trades = () =>
    h.requests.filter((u) =>
      ['/api/buy', '/api/sell', '/api/sell-all'].includes(new URL(u).pathname),
    ).length;
  const zoneAnswer = (action) =>
    Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/zone'),
      action(),
    ]).then(async ([r]) => ({ status: r.status(), body: await r.json() }));
  try {
    // 1. Shop closed outside town.
    await page.locator('#tab-shop').click();
    check(
      (await page.locator('#shop-closed-text').textContent()).includes(t.shopClosed) &&
        (await page.getByRole('button', { name: t.goTown, exact: true }).isVisible()) &&
        (await page.locator('#panel-shop button:visible').count()) === 1 &&
        !(await page.locator('#sell-all').isVisible()) &&
        trades() === 0,
      `meadow: the Shop tab says "${await page.locator('#shop-closed-text').textContent()}", its only button is "${t.goTown}", no trade request sent`,
      log,
    );

    // 2. Leaving before the interval: the dialog.
    await page.locator('#tab-zones').click();
    const town = page.locator('[data-key="zone:town"]');
    const refused = await zoneAnswer(() => town.click());
    await page.locator('#forfeit[open]').waitFor();
    const opened = await dialogState(page);
    const seconds = Number(t.seconds.exec(opened.text)?.[1]);
    check(
      refused.status === 409 &&
        refused.body.error === 'would_forfeit' &&
        opened.modal &&
        opened.ariaModal === 'true' &&
        opened.name === t.dialog &&
        (await page.getByRole('dialog', { name: t.dialog }).isVisible()) &&
        opened.text.includes(t.lost) &&
        opened.text.includes(`${refused.body.lost.kills}`) &&
        seconds > 0 &&
        seconds <= 60 &&
        opened.focus === 'forfeit-cancel',
      `409 would_forfeit -> modal dialog "${opened.name}" (aria-modal, labelled), loss and ${seconds} s left shown, focus on Cancel: "${opened.text}"`,
      log,
    );
    await page.screenshot({ path: join(out, `trade-${lang}-dialog.png`) });

    // Server updates while it is open: a join, an emote, the 1 s timer.
    other = await rawPlayer('meadow');
    await until(
      async () => (await h.scene()).actors.some((x) => x.pid === other.pid),
      5000,
      'join',
    );
    other.ws.send('{"t":"emote","id":"wave"}');
    await sleep(1500);
    // The text rounds up and the 1 s timer has its own phase, so the first change can come up to
    // ~2 s after the dialog opened (measured: 60 s shown for 1.8 s). Wait for it, up to 3 s more.
    const secondsNow = async () => Number(t.seconds.exec((await dialogState(page)).text)?.[1]);
    await until(async () => (await secondsNow()) < seconds, 3000, 'the countdown').catch(() => {});
    const later = await dialogState(page);
    const secondsLater = Number(t.seconds.exec(later.text)?.[1]);
    check(
      later.open && later.focus === 'forfeit-cancel' && secondsLater < seconds,
      `a join, an emote and the timer keep it open with focus on Cancel; the countdown runs (${seconds} -> ${secondsLater} s)`,
      log,
    );

    // No page scroll at the 4 viewports with it open.
    for (const [width, height] of VIEWPORTS) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(50);
      const d = await dialogState(page);
      check(
        d.open && d.inside && d.noScroll,
        `${width}x${height} with the dialog open: no page scroll, dialog ${d.size} inside the window`,
        log,
      );
      if (width === 360) await page.screenshot({ path: join(out, `trade-${lang}-dialog-360.png`) });
    }
    await page.setViewportSize({ width: 1280, height: 720 });

    // Cancel, then Esc: still in the meadow, focus back on the zone button, nothing sent.
    const sentBefore = zoneBodies.length;
    await page.getByRole('button', { name: t.cancel, exact: true }).click();
    await page.locator('#status', { hasText: t.stayed }).waitFor();
    await page.waitForTimeout(500); // a move sent after closing would be seen by now
    let after = await dialogState(page);
    check(
      !after.open && after.focus === 'zone:town' && zoneBodies.length === sentBefore,
      `Cancel: dialog closed, "${await page.locator('#status').textContent()}", focus back on the Town button, no request`,
      log,
    );
    const again = await zoneAnswer(() => town.click());
    await page.locator('#forfeit[open]').waitFor();
    const sentBeforeEsc = zoneBodies.length;
    await page.keyboard.press('Escape');
    await page.locator('#forfeit:not([open])').waitFor({ state: 'attached' });
    await page.waitForTimeout(500);
    after = await dialogState(page);
    check(
      again.status === 409 &&
        zoneBodies.length === sentBeforeEsc &&
        after.focus === 'zone:town' &&
        (await page.locator('#scene-title').textContent()) === ZONE[lang],
      'Esc is Cancel: no move request, still in the meadow, focus back on the Town button',
      log,
    );

    // An answer that arrives while the dialog is open (a claim held back 1.5 s) re-renders the zone
    // buttons under it: the dialog stays open with focus on Cancel, and closing it puts focus on the
    // new Town button (the one that opened it is gone).
    await page.route('**/api/claim', async (route) => {
      await sleep(1500);
      await route.continue();
    });
    await page.locator('#tab-character').click();
    const claimAnswer = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/claim');
    await page.locator('#claim').click();
    await page.locator('#tab-zones').click();
    const opener = await town.elementHandle();
    await zoneAnswer(() => town.click());
    await page.locator('#forfeit[open]').waitFor();
    await claimAnswer;
    await page.waitForTimeout(200);
    const during = await dialogState(page);
    const openerGone = await opener.evaluate((el) => !el.isConnected);
    await page.getByRole('button', { name: t.cancel, exact: true }).click();
    await page.locator('#forfeit:not([open])').waitFor({ state: 'attached' });
    // The close event (which moves focus) runs a task after "open" is removed (measured: focus
    // still on Cancel right after, on the Town button 20 ms later). Wait for it, up to 1 s.
    await until(
      async () => (await dialogState(page)).focus !== 'forfeit-cancel',
      1000,
      'focus to leave the dialog',
    ).catch(() => {});
    after = await dialogState(page);
    check(
      openerGone && during.open && during.focus === 'forfeit-cancel' && after.focus === 'zone:town',
      `a re-render under the open dialog (claim answer) keeps it open with focus on Cancel; after Cancel focus is on the new Town button (opener replaced: ${openerGone}; open ${during.open}, focus ${during.focus}, then ${after.focus})`,
      log,
    );
    await page.unroute('**/api/claim');

    // Confirm: sent again with forfeit: true; moves and loses the time since the last claim.
    await zoneAnswer(() => town.click());
    await page.locator('#forfeit[open]').waitFor();
    const confirmed = await zoneAnswer(() =>
      page.getByRole('button', { name: t.leave, exact: true }).click(),
    );
    await page.locator('#scene-title', { hasText: t.town }).waitFor();
    check(
      confirmed.status === 200 &&
        confirmed.body.claim === null &&
        confirmed.body.state.zone === 'town' &&
        JSON.parse(zoneBodies.at(-1)).forfeit === true &&
        (await page.locator('#status').textContent()).includes(t.forfeited) &&
        (await dialogState(page)).focus === 'zone:town',
      `Confirm: resent with forfeit: true -> 200, nothing paid, in town; "${await page.locator('#status').textContent()}"; focus on the Town button`,
      log,
    );

    // 3. After the interval: "Go to town" pays the meadow and shows the payout, no dialog.
    await page.locator('[data-key="zone:meadow"]').click();
    await page.locator('#scene-title', { hasText: ZONE[lang] }).waitFor();
    await page.locator('#tab-character').click();
    await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/me'),
      page.locator('#advance').click(),
    ]);
    await page.locator('#tab-shop').click();
    const paid = await zoneAnswer(() => page.locator('#go-town').click());
    await page.locator('#status', { hasText: t.claimedIn }).waitFor();
    check(
      paid.status === 200 &&
        paid.body.claim?.kills > 0 &&
        !(await dialogState(page)).open &&
        (await page.locator('#status').textContent()).includes(`+${paid.body.claim.gold}`),
      `after the interval Go to town pays without a dialog: "${await page.locator('#status').textContent()}"`,
      log,
    );
    check(
      (await page.locator('#shop').isVisible()) &&
        (await page.locator('#sell').isVisible()) &&
        (await dialogState(page)).focus === 'panel-shop',
      'in town the shop opens with Buy and Sell lists; focus stays in the shop panel',
      log,
    );

    // 4. Buy two clubs and a vest, equip a club and the vest, sell the spare club.
    for (const id of ['oak_club', 'oak_club', 'quilted_vest']) await buyItem(page, id);
    await toggleGear(h, lang, 'oak_club');
    await toggleGear(h, lang, 'quilted_vest');
    await page.locator('#tab-shop').click();
    const sellButton = page.locator('[data-key="sell:oak_club"]');
    check(
      (await sellButton.textContent()) ===
        (lang === 'pt' ? 'Vender (+20 de ouro)' : 'Sell (+20 gold)') &&
        (await page.locator('[data-key="sell:quilted_vest"]').count()) === 0 &&
        (await page.locator('#sell').textContent()).includes(t.inUse),
      `sell list: "${(await page.locator('#sell').textContent()).replace(/\s+/g, ' ')}"`,
      log,
    );
    await page.screenshot({ path: join(out, `trade-${lang}-shop.png`) });
    const goldBefore = await stat(page, t.gold);
    const [soldResponse] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/sell'),
      sellButton.click(),
    ]);
    const sold = await soldResponse.json();
    await page.locator('#status', { hasText: t.sold }).waitFor();
    check(
      soldResponse.status() === 200 &&
        sold.sold.gold === 20 &&
        sold.state.inventory.oak_club === 1 &&
        sold.state.weapon === 'oak_club' &&
        (await stat(page, t.gold)) === goldBefore + 20 &&
        (await page.locator('[data-key="sell:oak_club"]').count()) === 0,
      `sold the spare club: +20 gold (${goldBefore} -> ${await stat(page, t.gold)}), "${await page.locator('#status').textContent()}", the equipped last copy has no sell button`,
      log,
    );

    // 5. Reconnect: a reload shows the saved move, purchases and sale (from the server, not the page).
    const goldAfter = await stat(page, t.gold);
    const sellList = (await page.locator('#sell').textContent()).replace(/\s+/g, ' ');
    await page.reload({ waitUntil: 'networkidle' });
    const [resumedResponse] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/guest'),
      page.getByRole('button', { name: new RegExp(t.continue) }).click(),
    ]);
    const resumed = (await resumedResponse.json()).state;
    await page.locator('#scene-title', { hasText: t.town }).waitFor();
    await page.locator('#tab-shop').click();
    check(
      resumedResponse.status() === 200 &&
        resumed.zone === 'town' &&
        resumed.gold === sold.state.gold &&
        JSON.stringify(resumed.inventory) === JSON.stringify(sold.state.inventory) &&
        resumed.weapon === 'oak_club' &&
        resumed.armor === 'quilted_vest' &&
        (await stat(page, t.gold)) === goldAfter &&
        (await page.locator('#sell').textContent()).replace(/\s+/g, ' ') === sellList,
      `reload + continue: still in town with ${resumed.gold} gold, the same bag, gear and sell list`,
      log,
    );
    const conflicts = consoleErrors.filter((e) => e.includes('status of 409')).length;
    const cooldowns = consoleErrors.filter((e) => e.includes('status of 429')).length;
    check(
      h.errors.length === 0 &&
        consoleErrors.length === conflicts + cooldowns &&
        conflicts === 4 &&
        cooldowns === 1,
      `no page errors; console errors only the 4 intended 409s and the held-back claim's 429 (${consoleErrors.length})`,
      log,
    );
  } finally {
    other?.ws.close();
    await h.context.close();
  }
}

// ---------------------------------------------------------------- sell all (P5)

/** Expected texts and numbers, written out here (not imported) so the page is checked against them. */
const SELL_PRICE = {
  hopper_fang: 25,
  mole_claw: 300,
  ashweave_coat: 450,
  oak_club: 20,
  quilted_vest: 30,
  copper_hatchet: 200,
  riveted_jerkin: 300,
};
const ITEM_STATS = {
  hopper_fang: [3, 0],
  mole_claw: [9, 0],
  ashweave_coat: [0, 7],
  oak_club: [2, 0],
  quilted_vest: [0, 2],
  copper_hatchet: [6, 0],
  riveted_jerkin: [0, 5],
};
const SELL_ALL_TEXT = {
  pt: {
    button: 'Vender tudo',
    title: 'Vender tudo?',
    text: (n, gold) => `Vender ${n === 1 ? '1 item' : `${n} itens`} por ${gold} de ouro.`,
    keeps: 'A arma e a armadura equipadas ficam com você.',
    done: (n, gold) => `Vendeu ${n === 1 ? '1 item' : `${n} itens`}, +${gold} de ouro.`,
    empty: 'Nada para vender: a bolsa está vazia.',
    inUse: 'em uso: remova para vender',
    attack: 'Ataque',
    defense: 'Defesa',
    names: {
      hopper_fang: 'Faca de Presa',
      oak_club: 'Clava de Carvalho',
      quilted_vest: 'Colete Acolchoado',
      copper_hatchet: 'Machadinha de Cobre',
      riveted_jerkin: 'Gibão Rebitado',
      mole_claw: 'Garra de Toupeira',
      ashweave_coat: 'Casaco de Cinzas',
    },
  },
  en: {
    button: 'Sell All',
    title: 'Sell everything?',
    text: (n, gold) => `Sell ${n === 1 ? '1 item' : `${n} items`} for ${gold} gold.`,
    keeps: 'Your equipped weapon and armor stay with you.',
    done: (n, gold) => `Sold ${n === 1 ? '1 item' : `${n} items`}, +${gold} gold.`,
    empty: 'Nothing to sell: the bag is empty.',
    inUse: 'in use: remove it to sell',
    attack: 'Attack',
    defense: 'Defense',
    names: {
      hopper_fang: 'Fang Knife',
      oak_club: 'Oak Club',
      quilted_vest: 'Quilted Vest',
      copper_hatchet: 'Copper Hatchet',
      riveted_jerkin: 'Riveted Jerkin',
      mole_claw: 'Mole Claw',
      ashweave_coat: 'Ashweave Coat',
    },
  },
};

/** "Name (+N Attack)" as the buy list writes it. */
function itemWithStats(lang, id) {
  const x = SELL_ALL_TEXT[lang];
  const [atk, def] = ITEM_STATS[id];
  const bonus = [atk && `+${atk} ${x.attack}`, def && `+${def} ${x.defense}`].filter(Boolean);
  return `${x.names[id]} (${bonus.join(', ')})`;
}

/** What Sell All should do with this state: every copy except the equipped ones. */
function expectedSale(state) {
  const kept = {};
  let count = 0;
  let gold = 0;
  for (const [id, n] of Object.entries(state.inventory)) {
    if (!(id in SELL_PRICE) || n < 1) {
      kept[id] = n;
      continue;
    }
    const inUse = Math.min(n, (state.weapon === id ? 1 : 0) + (state.armor === id ? 1 : 0));
    if (inUse > 0) kept[id] = inUse;
    count += n - inUse;
    gold += (n - inUse) * SELL_PRICE[id];
  }
  return { kept, count, gold };
}

/** The sell list's labels, and the labels the state calls for. */
async function sellLabels(page, lang, state) {
  const shown = await page.locator('#sell li > span').allTextContents();
  const wanted = Object.entries(state.inventory)
    .filter(([id, n]) => n > 0 && id in SELL_PRICE)
    .map(([id, n]) => {
      const inUse = (state.weapon === id ? 1 : 0) + (state.armor === id ? 1 : 0);
      return `${itemWithStats(lang, id)} ×${n}${n <= inUse ? ` · ${SELL_ALL_TEXT[lang].inUse}` : ''}`;
    });
  return {
    shown,
    wanted,
    same: JSON.stringify(shown.toSorted()) === JSON.stringify(wanted.toSorted()),
  };
}

const sameBag = (a, b) =>
  JSON.stringify(Object.entries(a).toSorted()) === JSON.stringify(Object.entries(b).toSorted());

/**
 * Sell All through the UI at one window size: disabled with an empty bag (a click sends nothing);
 * the sell list shows each item's attack/defense like the buy list; the dialog names the count and
 * the gold the server will pay; Cancel and Esc send nothing and return focus; Confirm sends an empty
 * body, keeps only the equipped weapon and armor, and shows the server's numbers; a reload shows the
 * saved result.
 */
async function sellall(browser, lang, width, log) {
  const t = TEXT[lang];
  const x = SELL_ALL_TEXT[lang];
  const height = width === 1280 ? 720 : 844;
  const context = await browser.newContext({
    viewport: { width, height },
    extraHTTPHeaders: { 'CF-Connecting-IP': randomIp() },
  });
  const page = await context.newPage();
  const path = (r) => new URL(r.url()).pathname;
  const errors = [];
  const consoleErrors = [];
  const sellAllSent = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
  page.on('request', (r) => {
    if (path(r) === '/api/sell-all') sellAllSent.push({ method: r.method(), body: r.postData() });
  });
  const button = page.locator('#sell-all');
  const dialog = () => dialogState(page, 'sell-all-dialog');
  const focusBack = () =>
    until(async () => (await dialog()).focus === 'sell-all', 1000, 'focus back on Sell All').catch(
      () => {},
    );
  const nothingHappens = async (what) => {
    const before = sellAllSent.length;
    await button.click({ force: true }); // aria-disabled: Playwright would wait for it otherwise
    await button.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    await page.waitForTimeout(500); // a request sent by those would be seen by now
    const d = await dialog();
    check(
      (await button.getAttribute('aria-disabled')) === 'true' &&
        !d.open &&
        sellAllSent.length === before,
      `${what}: "${await button.textContent()}" is aria-disabled; click, Enter and Space open no dialog and send no request`,
      log,
    );
  };
  try {
    // 1. A new guest in town with an empty bag: the button is there but disabled.
    await page.goto(`${base}/?dev=1&lang=${lang}`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: t.play, exact: true }).click();
    await page.locator('#dev').waitFor();
    await page.locator('#scene-title', { hasText: t.town }).waitFor();
    await page.locator('#tab-shop').click();
    check(
      (await button.isVisible()) &&
        (await button.textContent()) === x.button &&
        (await page.getByRole('button', { name: x.button, exact: true }).isVisible()) &&
        (await page.locator('#sell').textContent()) === x.empty,
      `new guest in town: "${x.button}" shown above the sell list, which says "${await page.locator('#sell').textContent()}"`,
      log,
    );
    await nothingHappens('empty bag');

    // 2. Outside town the shop is closed: no Sell All button.
    await page.locator('#tab-zones').click();
    await page.locator('[data-key="zone:meadow"]').click();
    await page.locator('#scene-title', { hasText: ZONE[lang] }).waitFor();
    await page.locator('#tab-shop').click();
    check(
      !(await button.isVisible()) && (await page.locator('#go-town').isVisible()),
      'meadow: the shop is closed and the Sell All button is not shown',
      log,
    );

    // 3. Earn gold (dev clock +2 h), go to town, buy 3 clubs and 2 vests, equip one of each.
    await page.locator('#tab-character').click();
    await Promise.all([
      page.waitForResponse((r) => path(r) === '/api/me'),
      page.locator('#advance').click(),
    ]);
    await page.locator('#tab-shop').click();
    const [moved] = await Promise.all([
      page.waitForResponse((r) => path(r) === '/api/zone'),
      page.locator('#go-town').click(),
    ]);
    if (moved.status() !== 200) throw new Error(`to town -> ${moved.status()}`);
    await page.locator('#scene-title', { hasText: t.town }).waitFor();
    for (const id of ['oak_club', 'oak_club', 'oak_club', 'quilted_vest', 'quilted_vest'])
      await buyItem(page, id);
    let state = null;
    for (const id of ['oak_club', 'quilted_vest']) {
      await page.locator('#tab-bag').click();
      const [equipped] = await Promise.all([
        page.waitForResponse((r) => path(r) === '/api/equip'),
        page.locator(`[data-key="bag:${id}"]`).click(),
      ]);
      if (equipped.status() !== 200) throw new Error(`equip ${id} -> ${equipped.status()}`);
      state = (await equipped.json()).state;
    }
    await page.locator('#tab-shop').click();
    await page.locator('#sell li').last().scrollIntoViewIfNeeded(); // the whole sell list in the shot

    // 4. The sell list shows each item's attack/defense, written as the buy list writes it.
    const labels = await sellLabels(page, lang, state);
    const buyLabels = await page.locator('#shop li > span').allTextContents();
    const sameAsBuy = ['oak_club', 'quilted_vest'].every((id) =>
      buyLabels.some((l) => l.startsWith(itemWithStats(lang, id))),
    );
    check(
      labels.same && sameAsBuy && labels.shown.every((l) => /\(\+\d+ /.test(l)),
      `sell list with stats, as in the buy list: ${labels.shown.map((l) => `"${l}"`).join(', ')}`,
      log,
    );
    await page.screenshot({ path: join(out, `sellall-${lang}-${width}-list.png`) });

    // 5. The dialog: modal, labelled, the count and gold the server will pay, focus on Cancel.
    const sale = expectedSale(state);
    const goldBefore = await stat(page, t.gold);
    const bagText = await page.locator('#sell').textContent();
    check(
      goldBefore === state.gold &&
        sale.count > 0 &&
        (await button.getAttribute('aria-disabled')) === null,
      `before: ${state.gold} gold, bag ${JSON.stringify(state.inventory)}, weapon ${state.weapon}, armor ${state.armor}; expected sale ${sale.count} items for ${sale.gold} gold; the button is enabled`,
      log,
    );
    await button.click();
    await page.locator('#sell-all-dialog[open]').waitFor();
    const opened = await dialog();
    check(
      opened.modal &&
        opened.ariaModal === 'true' &&
        opened.name === x.title &&
        (await page.getByRole('dialog', { name: x.title }).isVisible()) &&
        opened.text.includes(x.text(sale.count, sale.gold)) &&
        opened.text.includes(x.keeps) &&
        opened.focus === 'sell-all-cancel' &&
        opened.inside &&
        opened.noScroll,
      `dialog "${opened.name}" (modal, aria-modal, labelled), ${opened.size}, focus on Cancel: "${opened.text}"`,
      log,
    );
    const cycle = [];
    for (const key of ['Tab', 'Tab', 'Shift+Tab', 'Shift+Tab']) {
      await page.keyboard.press(key);
      cycle.push((await dialog()).focus);
    }
    check(
      cycle.join() === 'sell-all-confirm,sell-all-cancel,sell-all-confirm,sell-all-cancel',
      `Tab and Shift+Tab stay in the dialog: ${cycle.join(' -> ')}`,
      log,
    );
    await page.screenshot({ path: join(out, `sellall-${lang}-${width}-dialog.png`) });

    // 6. Cancel, then Esc (also with focus on Confirm): closed, focus back, nothing sent or changed.
    await page.locator('#sell-all-cancel').click();
    await page.locator('#sell-all-dialog:not([open])').waitFor({ state: 'attached' });
    await focusBack();
    await page.waitForTimeout(500);
    let after = await dialog();
    check(
      !after.open &&
        after.focus === 'sell-all' &&
        sellAllSent.length === 0 &&
        (await page.locator('#sell').textContent()) === bagText &&
        (await stat(page, t.gold)) === goldBefore,
      'Cancel: dialog closed, focus back on Sell All, no request, bag and gold unchanged',
      log,
    );
    for (const tabs of [0, 1]) {
      await button.click();
      await page.locator('#sell-all-dialog[open]').waitFor();
      for (let i = 0; i < tabs; i++) await page.keyboard.press('Tab');
      const focused = (await dialog()).focus;
      await page.keyboard.press('Escape');
      await page.locator('#sell-all-dialog:not([open])').waitFor({ state: 'attached' });
      await focusBack();
      await page.waitForTimeout(500);
      after = await dialog();
      check(
        after.focus === 'sell-all' &&
          sellAllSent.length === 0 &&
          (await page.locator('#sell').textContent()) === bagText &&
          (await stat(page, t.gold)) === goldBefore,
        `Esc with focus on ${focused} is Cancel: no request, focus back on Sell All, bag and gold unchanged`,
        log,
      );
    }

    // 7. Confirm: one request with an empty body; only the equipped copies stay; the server's gold.
    await button.click();
    await page.locator('#sell-all-dialog[open]').waitFor();
    const [answer] = await Promise.all([
      page.waitForResponse((r) => path(r) === '/api/sell-all'),
      page.locator('#sell-all-confirm').click(),
    ]);
    const body = await answer.json();
    await page.locator('#status', { hasText: x.done(sale.count, sale.gold) }).waitFor();
    await focusBack();
    const confirmed = await dialog();
    check(
      answer.status() === 200 &&
        sellAllSent.length === 1 &&
        sellAllSent[0].method === 'POST' &&
        sellAllSent[0].body === '{}' &&
        body.sold.count === sale.count &&
        body.sold.gold === sale.gold &&
        body.state.gold === state.gold + sale.gold &&
        sameBag(body.state.inventory, sale.kept) &&
        sameBag(body.state.inventory, { oak_club: 1, quilted_vest: 1 }) &&
        body.state.weapon === 'oak_club' &&
        body.state.armor === 'quilted_vest',
      `Confirm: 1 POST with body ${sellAllSent[0]?.body} -> ${answer.status()}, sold ${body.sold.count} items for ${body.sold.gold} gold, bag ${JSON.stringify(body.state.inventory)}, still wearing ${body.state.weapon} and ${body.state.armor}`,
      log,
    );
    const labelsAfter = await sellLabels(page, lang, body.state);
    check(
      (await stat(page, t.gold)) === goldBefore + sale.gold &&
        (await page.locator('#status').textContent()).includes(x.done(sale.count, sale.gold)) &&
        !confirmed.open &&
        confirmed.focus === 'sell-all' &&
        labelsAfter.same &&
        labelsAfter.shown.length === 2 &&
        labelsAfter.shown.every((l) => l.endsWith(` · ${x.inUse}`)) &&
        (await page.locator('[data-key^="sell:"]').count()) === 0,
      `the page shows the server's answer: gold ${goldBefore} -> ${await stat(page, t.gold)}, "${await page.locator('#status').textContent()}", focus back on Sell All, sell list ${labelsAfter.shown.map((l) => `"${l}"`).join(', ')}`,
      log,
    );
    await nothingHappens('only equipped items left');

    // 8. Reload: the saved bag and gold come back from the server.
    const goldAfter = await stat(page, t.gold);
    await page.reload({ waitUntil: 'networkidle' });
    const [resumedResponse] = await Promise.all([
      page.waitForResponse((r) => path(r) === '/api/guest'),
      page.getByRole('button', { name: new RegExp(t.continue) }).click(),
    ]);
    const resumed = (await resumedResponse.json()).state;
    await page.locator('#scene-title', { hasText: t.town }).waitFor();
    await page.locator('#tab-shop').click();
    check(
      resumed.gold === body.state.gold &&
        sameBag(resumed.inventory, body.state.inventory) &&
        resumed.weapon === 'oak_club' &&
        resumed.armor === 'quilted_vest' &&
        (await stat(page, t.gold)) === goldAfter &&
        (await button.getAttribute('aria-disabled')) === 'true',
      `reload + continue: ${resumed.gold} gold, bag ${JSON.stringify(resumed.inventory)}, Sell All still disabled`,
      log,
    );
    check(
      errors.length === 0 && consoleErrors.length === 0,
      `no page errors and no console errors (${[...errors, ...consoleErrors].join('; ')})`,
      log,
    );
  } finally {
    await context.close();
  }
}

// ---------------------------------------------------------------- layout (P1)

const VIEWPORTS = [
  [1280, 720],
  [1366, 768],
  [390, 844],
  [360, 640],
];
const TABS = ['character', 'bag', 'shop', 'zones', 'emotes'];
const TAB_NAMES = {
  pt: ['Personagem', 'Bolsa', 'Loja', 'Zonas', 'Emotes'],
  en: ['Character', 'Bag', 'Shop', 'Zones', 'Emotes'],
};

/** Page scroll size, and where the canvas, the open panel and the status line are. */
function measure(page) {
  return page.evaluate(() => {
    const doc = document.scrollingElement;
    const box = (el) => el.getBoundingClientRect();
    const inside = (r) =>
      r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight + 0.5 && r.right <= innerWidth + 0.5;
    const m = {
      scroll: `${doc.scrollWidth}x${doc.scrollHeight}`,
      view: `${innerWidth}x${innerHeight}`,
    };
    m.noScroll = doc.scrollWidth <= innerWidth && doc.scrollHeight <= innerHeight;
    const canvas = document.getElementById('canvas');
    if (canvas.offsetParent === null) return m;
    const c = box(canvas);
    m.canvas = `${Math.round(c.width)}x${Math.round(c.height)}`;
    m.canvasWidth = c.width;
    // The player count line is right-aligned with the canvas (its right edge minus the canvas's).
    const count = document.getElementById('channel');
    if (count.offsetParent !== null) m.countOffset = box(count).right - c.right;
    // Visible and not covered: inside the window, and the top element at its center and corners.
    m.canvasShown =
      inside(c) &&
      [0.5, 0.03, 0.97].every((x) =>
        [0.5, 0.03, 0.97].every(
          (y) => document.elementFromPoint(c.left + c.width * x, c.top + c.height * y) === canvas,
        ),
      );
    const panel = document.querySelector('[role="tabpanel"]:not([hidden])');
    m.panel = panel.id;
    m.panelHeight = Math.round(box(panel).height);
    m.panelShown = inside(box(panel));
    m.panelScrolls = panel.scrollHeight > panel.clientHeight;
    // Content taller than the panel must be reachable by scrolling the panel, never cut off.
    m.panelReachable =
      !m.panelScrolls || ['auto', 'scroll'].includes(getComputedStyle(panel).overflowY);
    const tabs = document.getElementById('tabs');
    m.tabsFit = tabs.scrollWidth <= tabs.clientWidth && inside(box(tabs));
    m.statusShown = inside(box(document.getElementById('status')));
    const claim = document.getElementById('claim');
    if (claim.offsetParent !== null) {
      const k = box(claim);
      m.claimShown =
        inside(k) &&
        [0.5, 0.1, 0.9].every((x) =>
          [0.5, 0.2, 0.8].every(
            (y) => document.elementFromPoint(k.left + k.width * x, k.top + k.height * y) === claim,
          ),
        );
    }
    return m;
  });
}

/**
 * No page scroll, PT or EN, at 1280x720, 1366x768, 390x844 and 360x640: on the start screen and on
 * the game screen with each tab open. The canvas stays whole and uncovered, the open panel, the tabs
 * and the status line stay inside the window (a long panel scrolls inside itself), and switching
 * tabs sends nothing (no HTTP request, no WebSocket message).
 */
async function layout(browser, lang, log) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    extraHTTPHeaders: { 'CF-Connecting-IP': randomIp() },
  });
  const page = await context.newPage();
  const requests = [];
  const sent = [];
  page.on('request', (r) => requests.push(r.url()));
  page.on('websocket', (ws) => ws.on('framesent', (f) => sent.push(String(f.payload))));
  try {
    await page.goto(`${base}/?lang=${lang}`, { waitUntil: 'networkidle' });
    for (const [width, height] of VIEWPORTS) {
      await page.setViewportSize({ width, height });
      const m = await measure(page);
      check(m.noScroll, `start ${width}x${height}: no page scroll (${m.scroll} in ${m.view})`, log);
    }
    await page.getByRole('button', { name: TEXT[lang].play, exact: true }).click();
    await page.locator('#channel', { hasText: '·' }).waitFor();
    const names = await page.getByRole('tab').allTextContents();
    check(names.join(',') === TAB_NAMES[lang].join(','), `tabs: ${names.join(', ')}`, log);
    let switches = 0;
    const before = { requests: requests.length, sent: sent.length };
    for (const [width, height] of VIEWPORTS) {
      await page.setViewportSize({ width, height });
      const inside = [];
      for (const tab of TABS) {
        await page.locator(`#tab-${tab}`).click();
        switches++;
        await page.waitForTimeout(50);
        const m = await measure(page);
        if (m.panelScrolls) inside.push(tab);
        if (tab === 'character') {
          check(
            m.claimShown,
            `${width}x${height}: Claim whole and uncovered with the Character tab open, no scrolling`,
            log,
          );
          if (width === 360) {
            await page.screenshot({ path: join(out, `layout-${lang}-360x640-character.png`) });
          }
          if (width === 1280 || width === 390) {
            check(
              Math.abs(m.countOffset) <= 4,
              `${width}x${height}: the player count line ends at the canvas's right edge (${m.countOffset?.toFixed(1)} px off)`,
              log,
            );
          }
        }
        check(
          m.noScroll &&
            m.canvasShown &&
            m.canvasWidth >= 300 &&
            m.panel === `panel-${tab}` &&
            m.panelShown &&
            m.panelHeight >= 100 &&
            m.panelReachable &&
            m.tabsFit &&
            m.statusShown,
          `${width}x${height} ${tab}: no page scroll (${m.scroll}), canvas ${m.canvas} whole and uncovered, panel ${m.panelHeight} px inside the window${m.panelScrolls ? ' (scrolls inside)' : ''}`,
          log,
        );
      }
      log.push(
        `     ${width}x${height}: panels that scroll inside themselves: ${inside.join(', ') || 'none'}`,
      );
    }
    await page.waitForTimeout(500);
    const extra = requests.slice(before.requests);
    check(
      extra.length === 0 && sent.length === before.sent,
      `${switches} tab switches: ${extra.length} HTTP requests, ${sent.length - before.sent} WebSocket messages`,
      log,
    );
  } finally {
    await context.close();
  }
}

const browser = await chromium.launch({ executablePath });
const results = {};
let failed = false;
for (const lang of values.only === 'all' ? ['pt', 'en'] : []) {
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
const huntCases = [
  ['hunt-pt', (b, log) => hunt(b, 'pt', log)],
  ['reduced-en', (b, log) => reduced(b, 'en', log)],
  ['perf-390', (b, log) => perf(b, log)],
];
const gearCases = ['pt', 'en'].map((lang) => [`gear-${lang}`, (b, log) => gear(b, lang, log)]);
const tradeCases = ['pt', 'en'].map((lang) => [`trade-${lang}`, (b, log) => trade(b, lang, log)]);
const sellAllCases = ['pt', 'en'].flatMap((lang) =>
  [1280, 390].map((width) => [
    `sellall-${lang}-${width}`,
    (b, log) => sellall(b, lang, width, log),
  ]),
);
const cases = [
  ...(values.only === 'all' || values.only === 'keyboard' ? [['keyboard-en-1280', keyboard]] : []),
  ...(values.only === 'all' || values.only === 'hunt' ? huntCases : []),
  ...(values.only === 'all' || values.only === 'gear' ? gearCases : []),
  ...(values.only === 'all' || values.only === 'trade' ? tradeCases : []),
  ...(values.only === 'all' || values.only === 'sellall' ? sellAllCases : []),
  ...(values.only === 'all' || values.only === 'layout'
    ? ['pt', 'en'].map((lang) => [`layout-${lang}`, (b, log) => layout(b, lang, log)])
    : []),
  ...(values.only !== 'all' && values.only !== 'reset'
    ? []
    : ['pt', 'en'].flatMap((lang) => [
        [`reset-${lang}`, (b, log) => reset(b, lang, log)],
        [`outage-${lang}`, (b, log) => outage(b, lang, log)],
      ])),
];
for (const [tag, play] of cases) {
  const log = (results[tag] = []);
  try {
    await play(browser, log);
  } catch (error) {
    failed = true;
    if (!log.at(-1)?.startsWith('FAIL')) log.push(`FAIL ${error.message}`);
  }
  console.log(`== ${tag}\n${log.join('\n')}`);
}
await browser.close();
writeFileSync(join(out, 'e2e.json'), JSON.stringify(results, null, 2));
process.exit(failed ? 1 : 0);
