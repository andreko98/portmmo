// PortMMO client: start screen, game panel and the channel connection. The client only sends
// choices (play, zone, claim, equip, buy, emote id); every number shown comes from the server, except
// the "since your last claim" estimate, which uses the same formula and is replaced by the claim.
import type {
  ActionResponse,
  GameState,
  PublicPlayer,
  ServerMessage,
  StateResponse,
} from '../shared/api';
import { EMOTES, ITEMS, SHOP, ZONE_IDS, type EmoteId } from '../shared/content';
import { computeProgress } from '../shared/progress';
import { api, ApiError } from './api';
import { EMOJI, emoteText, STRINGS, type Lang, type Strings } from './i18n';
import { Scene, type SceneEvent } from './scene';

const EMOTE_LOCK_MS = 3000;
const params = new URLSearchParams(location.search);
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function stored(key: string): string | null {
  try {
    return localStorage.getItem(`portmmo:${key}`);
  } catch {
    return null;
  }
}

function store(key: string, value: string): void {
  try {
    localStorage.setItem(`portmmo:${key}`, value);
  } catch {
    // storage blocked: the cookie still keeps the character
  }
}

const requested = params.get('lang');
let lang: Lang =
  requested === 'en' || requested === 'pt' ? requested : stored('lang') === 'en' ? 'en' : 'pt';
let s: Strings = STRINGS[lang];
let state: GameState | null = null;
let stateAt = 0;
let clockOffset = 0;
let channel: { n: number; players: Map<string, PublicPlayer>; you: string } | null = null;
let socket: WebSocket | null = null;
let socketZone = '';
let retry = 0;
/** After a channel reset (close 4004): rejoining quietly, until the welcome arrives. */
let rejoining = false;
/** Players from before a reset who have not rejoined yet; they stay listed for RETURN_GRACE_MS. */
let returning = new Set<string>();
let returningTimer = 0;
const RETURN_GRACE_MS = 5000;
let emoteLockedUntil = 0;
let scene: Scene | null = null;

// ---------------------------------------------------------------- tabs

/**
 * The panels are tabs (WAI-ARIA tabs pattern, selection follows focus): Left/Right move to the
 * previous/next tab and wrap, Home/End to the first/last; only the selected tab is in the Tab order.
 * The tabs are never re-rendered, so a server update cannot change the open tab or move focus.
 */
const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];

function selectTab(tab: HTMLButtonElement): void {
  for (const t of tabs) {
    const selected = t === tab;
    t.setAttribute('aria-selected', String(selected));
    t.tabIndex = selected ? 0 : -1;
    $(t.getAttribute('aria-controls')!).hidden = !selected;
  }
}

const TAB_KEYS: Record<string, (i: number) => number> = {
  ArrowRight: (i) => (i + 1) % tabs.length,
  ArrowLeft: (i) => (i - 1 + tabs.length) % tabs.length,
  Home: () => 0,
  End: () => tabs.length - 1,
};

for (const [i, tab] of tabs.entries()) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', (event) => {
    const move = TAB_KEYS[event.key];
    if (!move) return;
    event.preventDefault();
    const next = tabs[move(i)]!;
    selectTab(next);
    next.focus();
  });
}

// ---------------------------------------------------------------- rendering

function text(id: string, value: string): void {
  $(id).textContent = value;
}

/** A button rebuilt on each render; `key` lets keepFocus find it again. */
function button(
  label: string,
  onClick: () => void,
  key: string,
  extra: Partial<HTMLButtonElement> = {},
) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'button';
  b.textContent = label;
  b.dataset['key'] = key;
  Object.assign(b, extra);
  b.addEventListener('click', onClick);
  return b;
}

/** Runs a render that replaces buttons and puts keyboard focus back on the same button. */
function keepFocus(render: () => void): void {
  const key = (document.activeElement as HTMLElement | null)?.dataset['key'];
  render();
  if (key) document.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)?.focus();
}

function renderStatic(): void {
  document.documentElement.lang = s.htmlLang;
  for (const el of document.querySelectorAll<HTMLElement>('[data-t]')) {
    const value = s[el.dataset['t'] as keyof Strings];
    if (typeof value === 'string') el.textContent = value;
  }
  for (const el of document.querySelectorAll<HTMLElement>('[data-lang-toggle]')) {
    el.textContent = s.switchLang;
    el.setAttribute('aria-label', s.switchLangLabel);
  }
  const name = stored('name');
  text('play', name ? s.continueAs(name) : s.play);
  $('tabs').setAttribute('aria-label', s.panels);
  for (const tab of tabs)
    tab.textContent = s[tab.dataset['tab'] as 'character' | 'bag' | 'shop' | 'zone' | 'emotes'];
  text('progress-title', s.progress);
  text('gear-title', s.equipment);
  text('bag-title', s.bag);
  text('players-title', s.playersHere);
  text('dev-title', s.devClock);
  text('advance', s.advance);
  renderEmoteBar();
  if (connectionText) showConnection(connectionText);
  if (state) renderGame();
}

function renderGame(): void {
  keepFocus(renderGameNow);
}

function renderGameNow(): void {
  if (!state) return;
  const st = state;
  text('who', `${st.name} · ${s.level} ${st.level}`);
  text('scene-title', s.zones[st.zone] ?? st.zone);
  const stats = $('stats');
  stats.replaceChildren();
  for (const [label, value] of [
    [s.level, String(st.level)],
    [s.xp, `${st.xp} / ${st.xpToNext}`],
    [s.gold, String(st.gold)],
    [s.atk, String(st.stats.atk)],
    [s.def, String(st.stats.def)],
  ] as const) {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = value;
    dd.dataset['stat'] = label;
    stats.append(dt, dd);
  }
  const bar = $<HTMLProgressElement>('xp-bar');
  bar.max = st.xpToNext;
  bar.value = st.xp;
  bar.setAttribute('aria-label', `${s.xp} ${st.xp} / ${st.xpToNext}`);

  const zones = $('zones');
  zones.replaceChildren(
    ...ZONE_IDS.map((zone) =>
      button(
        `${s.zones[zone] ?? zone} (${s.zoneHint[zone] ?? ''})`,
        () => void changeZone(zone),
        `zone:${zone}`,
        { ariaPressed: String(zone === st.zone) },
      ),
    ),
  );

  const itemName = (id: string | null) => (id ? (s.items[id] ?? id) : s.nothing);
  text('gear', `${s.weapon}: ${itemName(st.weapon)} · ${s.armor}: ${itemName(st.armor)}`);
  const bag = $('bag');
  const owned = Object.entries(st.inventory).filter(([, count]) => count > 0);
  bag.replaceChildren(
    ...(owned.length === 0
      ? [Object.assign(document.createElement('li'), { textContent: s.bagEmpty })]
      : owned.map(([id, count]) => {
          const li = document.createElement('li');
          const label = document.createElement('span');
          label.textContent = `${itemName(id)} ×${count} (${bonusText(id)})`;
          const slot = ITEMS[id]?.slot;
          const equipped = slot !== undefined && st[slot] === id;
          li.append(
            label,
            button(
              equipped ? s.unequip : s.equip,
              () => {
                if (slot) void equip(slot, equipped ? null : id);
              },
              `bag:${id}`,
            ),
          );
          return li;
        })),
  );
  renderShop(itemName, st);
  renderPending();
}

function bonusText(id: string): string {
  const item = ITEMS[id];
  if (!item) return '';
  return [item.atk && `+${item.atk} ${s.atk}`, item.def && `+${item.def} ${s.def}`]
    .filter(Boolean)
    .join(', ');
}

function renderShop(itemName: (id: string) => string, st: GameState): void {
  $('shop').replaceChildren(
    ...Object.entries(SHOP).map(([id, price]) => {
      const li = document.createElement('li');
      const label = document.createElement('span');
      const owned = st.inventory[id] ?? 0;
      label.textContent = `${itemName(id)} (${bonusText(id)})${owned ? ` ×${owned}` : ''}`;
      li.append(
        label,
        button(s.buy(price), () => void buy(id), `shop:${id}`, {
          ...(st.gold < price ? { ariaDisabled: 'true' } : {}),
        }),
      );
      return li;
    }),
  );
}

function renderPending(): void {
  if (!state) return;
  const now = Date.now() + clockOffset;
  if (state.zone === 'town') {
    text('pending', s.pendingTown);
  } else {
    const p = computeProgress({
      level: state.level,
      xp: state.xp,
      zone: state.zone,
      weapon: state.weapon,
      armor: state.armor,
      seed: 0,
      windowStart: state.windowStart,
      now,
    });
    const minutes = Math.floor(Math.min(p.elapsedMs, 12 * 3_600_000) / 60_000);
    text(
      'pending',
      s.pending(minutes, p.kills, p.xpGained, p.goldGained) + (p.capped ? ` ${s.capped}` : ''),
    );
  }
  const wait = Math.ceil(Math.max(0, state.cooldownMs - (Date.now() - stateAt)) / 1000);
  text('claim', wait > 0 ? s.wait(wait) : s.claim);
}

type ConnectionText = 'connecting' | 'reconnecting' | 'replaced' | 'flooded';
let connectionText: ConnectionText | null = null;

/**
 * Connection problems (connecting, lost, replaced, flooded) have their own polite live region, so they
 * are announced and the player count is not. While one is shown, it replaces the count on screen.
 */
function showConnection(key: ConnectionText | null): void {
  connectionText = key;
  const value = key ? s[key] : '';
  if ($('connection').textContent !== value) text('connection', value);
  $('channel').hidden = key !== null;
}

function renderChannel(): void {
  if (!channel) return;
  text('channel', s.channel(channel.n, channel.players.size));
  const list = $('players');
  list.replaceChildren(
    ...[...channel.players.values()].map((p) =>
      Object.assign(document.createElement('li'), {
        textContent: `${p.name} · ${s.level} ${p.level}`,
      }),
    ),
  );
}

function renderEmoteBar(): void {
  keepFocus(renderEmoteBarNow);
}

function renderEmoteBarNow(): void {
  const locked = Date.now() < emoteLockedUntil;
  $('emote-bar').replaceChildren(
    ...EMOTES.map((id) =>
      button(EMOJI[id] ?? s.emoteNames[id], () => sendEmote(id), `emote:${id}`, {
        ariaLabel: s.emoteNames[id],
        title: s.emoteNames[id],
        ...(locked ? { ariaDisabled: 'true' } : {}),
      }),
    ),
  );
}

function status(message: string): void {
  text('status', message);
}

function setState(next: GameState): void {
  state = next;
  stateAt = Date.now();
  clockOffset = next.serverNow - Date.now();
  store('name', next.name);
  showSelf(next);
  renderGame();
}

/**
 * The own character takes the server's answer (gear, level) at once, so the next frame draws it and
 * the fight pace follows it; the channel's look event brings the same values to everyone else.
 */
function showSelf(next: GameState): void {
  const me = channel?.players.get(channel.you);
  if (!channel || !me) return;
  const p = { ...me, level: next.level, weapon: next.weapon, armor: next.armor };
  channel.players.set(p.pid, p);
  scene?.add(p, true);
}

function errorText(error: unknown): string {
  const code = error instanceof ApiError ? error.code : 'generic';
  return s.errors[code] ?? s.errors['generic']!;
}

// ---------------------------------------------------------------- actions

async function play(): Promise<void> {
  const errorBox = $('start-error');
  errorBox.hidden = true;
  try {
    const { state: next } = await api<StateResponse>('/api/guest', {});
    $('start').hidden = true;
    $('game').hidden = false;
    $('scene-title').focus(); // the Play button is gone: keep keyboard focus in the game
    scene ??= new Scene($<HTMLCanvasElement>('canvas'));
    scene.setZone(next.zone);
    scene.start();
    setState(next);
    connect();
    void setUpDevClock();
  } catch (error) {
    errorBox.textContent = errorText(error);
    errorBox.hidden = false;
  }
}

function describeClaim(response: ActionResponse): string {
  const c = response.claim;
  if (!c) return '';
  const parts = [s.claimed(c.kills, c.xp, c.gold)];
  if (c.levels > 0) parts.push(s.levelUp(response.state.level));
  const drops = Object.entries(c.drops).map(([id, n]) => `${s.items[id] ?? id} ×${n}`);
  if (drops.length) parts.push(s.found(drops.join(', ')));
  return parts.join(' ');
}

async function claim(): Promise<void> {
  try {
    const response = await api<ActionResponse>('/api/claim', {});
    setState(response.state);
    status(describeClaim(response));
  } catch (error) {
    if (error instanceof ApiError && error.code === 'cooldown') {
      const body = error.body as { retryAfterMs: number; state: GameState };
      setState(body.state);
      status(s.cooldown(Math.ceil(body.retryAfterMs / 1000)));
    } else {
      status(errorText(error));
    }
  }
}

async function changeZone(zone: string): Promise<void> {
  try {
    const response = await api<ActionResponse>('/api/zone', { zone });
    setState(response.state);
    status(describeClaim(response));
    if (response.state.zone !== socketZone) connect();
  } catch (error) {
    status(errorText(error));
  }
}

async function equip(slot: 'weapon' | 'armor', item: string | null): Promise<void> {
  try {
    const response = await api<ActionResponse>('/api/equip', { slot, item });
    setState(response.state);
    status(describeClaim(response));
  } catch (error) {
    status(errorText(error));
  }
}

async function buy(item: string): Promise<void> {
  try {
    const response = await api<ActionResponse>('/api/buy', { item });
    setState(response.state);
    status(s.bought(s.items[item] ?? item));
  } catch (error) {
    status(errorText(error));
  }
}

function sendEmote(id: EmoteId): void {
  if (Date.now() < emoteLockedUntil || socket?.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ t: 'emote', id }));
  emoteLockedUntil = Date.now() + EMOTE_LOCK_MS;
  renderEmoteBar();
  window.setTimeout(renderEmoteBar, EMOTE_LOCK_MS + 50);
}

// ---------------------------------------------------------------- channel connection

function connect(quiet = false): void {
  if (!state) return;
  if (socket) {
    socket.onclose = null;
    socket.close(1000, 'moving');
  }
  socketZone = state.zone;
  rejoining = quiet;
  // A retry keeps "Lost… Retrying…", so an outage is announced once, not on every attempt.
  if (!quiet && connectionText !== 'reconnecting') showConnection('connecting');
  const ws = new WebSocket(
    `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws`,
  );
  socket = ws;
  ws.onmessage = (event) => onMessage(JSON.parse(String(event.data)) as ServerMessage);
  ws.onclose = (event) => {
    if (socket !== ws) return;
    socket = null;
    // 4001: another tab joined; 4002: the character changed zone (this tab's changeZone reconnects).
    if (event.code === 4001 || event.code === 4002) {
      showConnection('replaced');
      return;
    }
    if (event.code === 4003) {
      showConnection('flooded'); // too many messages: the server refuses joins for 5 min
      return;
    }
    // 4004: the server reset the channel because another player was cut off. Rejoin at once and
    // quietly; the list stays until the new welcome. A rejoin that fails falls through to below.
    if (event.code === 4004 && !rejoining) {
      connect(true);
      return;
    }
    rejoining = false;
    showConnection('reconnecting');
    const delay = Math.min(30_000, 1000 * 2 ** retry++);
    window.setTimeout(() => {
      if (!socket) connect();
    }, delay);
  };
}

function onMessage(message: ServerMessage): void {
  switch (message.t) {
    case 'welcome': {
      retry = 0;
      showConnection(null);
      const players = new Map(message.players.map((p) => [p.pid, p]));
      // After a reset, the players who were here and have not rejoined yet stay listed for a moment,
      // so the list does not shrink while everyone reconnects.
      const before = rejoining && channel?.n === message.ch ? channel.players : null;
      rejoining = false;
      window.clearTimeout(returningTimer);
      returning = new Set();
      for (const [pid, p] of before ?? []) {
        if (players.has(pid)) continue;
        players.set(pid, p);
        returning.add(pid);
      }
      if (returning.size) returningTimer = window.setTimeout(forgetReturning, RETURN_GRACE_MS);
      channel = { n: message.ch, you: message.you, players };
      if (!before) scene?.setZone(message.zone);
      scene?.setPlayers([...players.values()], message.you);
      break;
    }
    case 'join':
      returning.delete(message.p.pid);
      channel?.players.set(message.p.pid, message.p);
      scene?.add(message.p);
      break;
    case 'look':
      // Sent only by the server, after a saved equip; the own tab already has it from the answer.
      if (channel?.players.has(message.p.pid)) {
        channel.players.set(message.p.pid, message.p);
        scene?.add(message.p, message.p.pid === channel.you);
      }
      break;
    case 'leave':
      returning.delete(message.pid);
      channel?.players.delete(message.pid);
      scene?.remove(message.pid);
      break;
    case 'emote':
      if ((EMOTES as readonly string[]).includes(message.id)) {
        scene?.emote(message.from, emoteText(message.id as EmoteId, s));
      }
      break;
    case 'error':
      status(s.errors[message.code] ?? s.errors['generic']!);
      break;
  }
  renderChannel();
}

/** Players from before a reset who did not rejoin within the grace time have left. */
function forgetReturning(): void {
  for (const pid of returning) {
    channel?.players.delete(pid);
    scene?.remove(pid);
  }
  returning = new Set();
  renderChannel();
}

// ---------------------------------------------------------------- dev clock (local only)

async function setUpDevClock(): Promise<void> {
  if (params.get('dev') !== '1') return;
  try {
    await api('/api/dev/clock');
    $('dev').hidden = false;
    // e2e hook, dev server only (the route above does not exist in production): a read-only log of
    // the cosmetic fights and a copy of the scene's positions. Nothing in it changes the game.
    const events: SceneEvent[] = [];
    if (scene) scene.onEvent = (event) => events.push(event);
    Object.defineProperty(window, 'portmmoTest', {
      value: Object.freeze({
        events: () => structuredClone(events),
        scene: () => scene?.debug(),
      }),
    });
  } catch {
    // production: the route does not exist
  }
}

async function advance(): Promise<void> {
  await api('/api/dev/clock', { advanceMs: 2 * 3_600_000 });
  setState((await api<StateResponse>('/api/me')).state);
}

// ---------------------------------------------------------------- start

$('play').addEventListener('click', () => void play());
$('claim').addEventListener('click', () => void claim());
$('advance').addEventListener('click', () => void advance());
for (const el of document.querySelectorAll('[data-lang-toggle]')) {
  el.addEventListener('click', () => {
    lang = lang === 'pt' ? 'en' : 'pt';
    s = STRINGS[lang];
    store('lang', lang);
    renderStatic();
    renderChannel();
  });
}
window.setInterval(renderPending, 1000);
renderStatic();
