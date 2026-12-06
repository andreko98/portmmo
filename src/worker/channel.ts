// One channel of one zone: who is here, and emotes. Uses the WebSocket Hibernation API and has no
// timers or alarms, so the object sleeps between events and keeps no state in memory: presence is
// rebuilt from getWebSockets() and each socket's attachment on every event.
//
// Storage: the emote path never touches storage. The only write is on disconnect, and only when the
// player sent an emote less than 3 s before leaving, so that reconnecting cannot skip the rate limit.
// A socket that sends more than a short burst over the rate is closed (4003), and the character's
// blocked_until is written to D1 once, so the lobby refuses its joins without calling any channel.
// Then the object resets itself: a client that ignores the close frame would otherwise keep a
// half-open socket whose every message is still delivered (and billed). The other players in the
// channel get close 4004 first, and their clients rejoin at once and quietly. A socket the server already closed (replaced, moved) can stay half-open the same
// way: it may deliver a burst of frames still in flight, which change nothing; one more gets the same
// cut-off.
import { DurableObject } from 'cloudflare:workers';
import type { PublicPlayer } from '../shared/api';
import { EMOTES } from '../shared/content';
import type { PlayerInfo } from './lobby';

export const EMOTE_COOLDOWN_MS = 3000;
/** Messages a socket may send at once before the 1-per-3 s rate applies; one more closes it. */
export const MESSAGE_BURST = 6;
/** How long a character whose socket flooded a channel cannot join any channel. */
export const FLOOD_BLOCK_MS = 5 * 60_000;

/** The only SQL this object runs (exported so the budget test measures the same statements). */
export const RECENT_EMOTE_SQL = {
  select: 'SELECT at FROM recent_emote WHERE guest_id = ?',
  create:
    'CREATE TABLE IF NOT EXISTS recent_emote (guest_id TEXT PRIMARY KEY, at INTEGER NOT NULL)',
  prune: 'DELETE FROM recent_emote WHERE at < ?',
  upsert: 'INSERT OR REPLACE INTO recent_emote (guest_id, at) VALUES (?, ?)',
};
const MAX_MESSAGE_LENGTH = 64;
const EMOTE_IDS = new Set<string>(EMOTES);

interface Attachment {
  pid: string;
  player: PlayerInfo;
  lastEmoteAt: number;
  /** Message budget state (ms, generic cell rate algorithm): every message counts, valid or not. */
  msgTat?: number;
  /** Set when the server closed the socket (replaced, moved, cut off); its frames change nothing. */
  gone?: boolean;
  /** Frames received after the server closed the socket. */
  late?: number;
  /** Set when the socket is being cut off; the object reset follows. */
  cut?: boolean;
}

function attachment(ws: WebSocket): Attachment | null {
  return (ws.deserializeAttachment() as Attachment | null) ?? null;
}

function publicPlayer({ pid, player }: Attachment): PublicPlayer {
  const { name, look, level, weapon, armor } = player;
  return { pid, name, look, level, weapon, armor };
}

export function channelCap(env: Env): number {
  const n = Number(env.CHANNEL_CAP);
  return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : 40;
}

export class ZoneChannel extends DurableObject<Env> {
  /** Open sockets with their attachments (closing sockets no longer count). */
  private members(except?: WebSocket): { ws: WebSocket; a: Attachment }[] {
    const list: { ws: WebSocket; a: Attachment }[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except || ws.readyState !== WebSocket.OPEN) continue;
      const a = attachment(ws);
      if (a) list.push({ ws, a });
    }
    return list;
  }

  private broadcast(message: object, except?: WebSocket): void {
    const text = JSON.stringify(message);
    for (const { ws } of this.members(except)) {
      try {
        ws.send(text);
      } catch {
        // the close handler cleans up
      }
    }
  }

  override fetch(request: Request): Response {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response(null, { status: 426 });
    const player = JSON.parse(request.headers.get('x-portmmo-player') ?? 'null') as PlayerInfo;
    const channel = JSON.parse(request.headers.get('x-portmmo-channel') ?? 'null') as {
      zone: string;
      n: number;
    };
    // Admission is one synchronous block (no await): nothing else can run in this object between
    // the capacity check and acceptWebSocket, so two joins can never both take the last place.
    const members = this.members();
    const previous = members.filter(({ a }) => a.player.guestId === player.guestId);
    if (members.length - previous.length >= channelCap(this.env)) {
      return new Response(null, { status: 409 });
    }
    // The player's last emote in its previous channel (set by the lobby), or in this one.
    const carried = Number(request.headers.get('x-portmmo-emote-at'));
    let lastEmoteAt = Math.max(this.storedEmoteAt(player.guestId), carried > 0 ? carried : 0);
    for (const { ws, a } of previous) {
      lastEmoteAt = Math.max(lastEmoteAt, a.lastEmoteAt);
      this.broadcast({ t: 'leave', pid: a.pid }, ws);
      ws.serializeAttachment({ ...a, gone: true });
      ws.close(4001, 'replaced');
    }
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    const me: Attachment = { pid: player.pid, player, lastEmoteAt };
    server.serializeAttachment(me);

    const usage = request.headers.get('x-portmmo-usage');
    server.send(
      JSON.stringify({
        t: 'welcome',
        zone: channel.zone,
        ch: channel.n,
        you: me.pid,
        players: this.members().map(({ a }) => publicPlayer(a)),
        ...(usage ? { usage: JSON.parse(usage) } : {}),
      }),
    );
    this.broadcast({ t: 'join', p: publicPlayer(me) }, server);
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void | Promise<void> {
    const found = attachment(ws);
    if (!found || found.cut) return;
    const now = Date.now();
    if (found.gone) {
      // The client ignores the close: a burst of frames in flight is fine, one more is cut off.
      const late = (found.late ?? 0) + 1;
      if (late > MESSAGE_BURST) return this.cutOff(ws, found, now);
      return ws.serializeAttachment({ ...found, late });
    }
    const msgTat = Math.max(found.msgTat ?? 0, now) + EMOTE_COOLDOWN_MS;
    if (msgTat - now > MESSAGE_BURST * EMOTE_COOLDOWN_MS) return this.cutOff(ws, found, now);
    const a = { ...found, msgTat };
    ws.serializeAttachment(a);
    if (typeof message !== 'string' || message.length > MAX_MESSAGE_LENGTH) {
      return this.reject(ws, 'bad_message');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return this.reject(ws, 'bad_message');
    }
    const { t, id, ...rest } = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<
      string,
      unknown
    >;
    if (t !== 'emote' || typeof id !== 'string' || !EMOTE_IDS.has(id) || Object.keys(rest).length) {
      return this.reject(ws, 'bad_emote');
    }
    const wait = a.lastEmoteAt + EMOTE_COOLDOWN_MS - now;
    if (wait > 0) return this.reject(ws, 'rate_limited', { retryAfterMs: wait });
    ws.serializeAttachment({ ...a, lastEmoteAt: now });
    this.broadcast({ t: 'emote', from: a.pid, id });
  }

  override webSocketClose(ws: WebSocket, code: number): void {
    this.leave(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye');
    } catch {
      // already closed
    }
  }

  override webSocketError(ws: WebSocket): void {
    this.leave(ws);
  }

  /**
   * Removes a character that moved to another channel: closes its sockets (4002) and tells the others
   * at once. Returns its last emote time here, so the next channel keeps the rate limit. Sockets,
   * attachments and storage survive hibernation and eviction, so this works after both.
   */
  drop(guestId: string): number {
    let lastEmoteAt = this.storedEmoteAt(guestId);
    for (const { ws, a } of this.members()) {
      if (a.player.guestId !== guestId) continue;
      lastEmoteAt = Math.max(lastEmoteAt, a.lastEmoteAt);
      this.leave(ws);
      ws.serializeAttachment({ ...a, gone: true });
      ws.close(4002, 'moved');
    }
    return lastEmoteAt;
  }

  /**
   * The Worker saved a gear change (P3): updates the character's sockets, so later joins show the new
   * look, and tells everyone here. Values come from the saved D1 row; a client cannot call this, and
   * webSocketMessage accepts emotes only, so no client can set its own look.
   */
  updatePlayer(guestId: string, gear: Pick<PlayerInfo, 'level' | 'weapon' | 'armor'>): void {
    for (const { ws, a } of this.members()) {
      if (a.player.guestId !== guestId || a.gone) continue;
      const next: Attachment = { ...a, player: { ...a.player, ...gear } };
      ws.serializeAttachment(next);
      this.broadcast({ t: 'look', p: publicPlayer(next) });
    }
  }

  /** Closes a socket that sent more than the burst allows; the character is blocked everywhere. */
  private async cutOff(ws: WebSocket, a: Attachment, now: number): Promise<void> {
    this.leave(ws);
    ws.serializeAttachment({ ...a, gone: true, cut: true });
    try {
      ws.close(4003, 'too_many_messages');
    } catch {
      // already closed by the server (replaced, moved)
    }
    // The reset below ends every socket here. Tell the other players first (4004), so their clients
    // rejoin at once and quietly instead of reporting a lost connection.
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      try {
        other.close(4004, 'channel_reset');
      } catch {
        // already closed
      }
    }
    try {
      await this.env.DB.prepare('UPDATE characters SET blocked_until = ? WHERE id = ?')
        .bind(now + FLOOD_BLOCK_MS, a.player.guestId)
        .run();
    } catch (error) {
      console.error('could not record the flood block', error);
    }
    // Ends every socket of this object, including a half-open one (measured: docs/budget.md).
    this.ctx.abort('a socket sent too many messages');
  }

  private leave(ws: WebSocket): void {
    const a = attachment(ws);
    if (!a || a.gone) return;
    if (Date.now() - a.lastEmoteAt < EMOTE_COOLDOWN_MS) this.rememberEmote(a);
    this.broadcast({ t: 'leave', pid: a.pid }, ws);
  }

  private reject(ws: WebSocket, code: string, extra: object = {}): void {
    ws.send(JSON.stringify({ t: 'error', code, ...extra }));
  }

  /** Last emote time of a player who left within the cooldown (0 when none). Read on join only. */
  private storedEmoteAt(guestId: string): number {
    try {
      const row = this.ctx.storage.sql
        .exec<{ at: number }>(RECENT_EMOTE_SQL.select, guestId)
        .toArray()[0];
      return row?.at ?? 0;
    } catch {
      return 0; // table not created yet: nobody left during a cooldown
    }
  }

  private rememberEmote(a: Attachment): void {
    const sql = this.ctx.storage.sql;
    sql.exec(RECENT_EMOTE_SQL.create);
    sql.exec(RECENT_EMOTE_SQL.prune, Date.now() - EMOTE_COOLDOWN_MS);
    sql.exec(RECENT_EMOTE_SQL.upsert, a.player.guestId, a.lastEmoteAt);
  }
}
