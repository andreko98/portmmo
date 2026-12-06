// Lobby: routes a WebSocket to the first channel of the character's zone that admits it. It makes no
// admission decision: each channel object admits or refuses (409) atomically, so the lobby can never
// over-fill a channel. It records the admitting channel on the character (D1, only when it changes)
// so that a zone change can remove the character from it. It stays out of the message path: after
// the 101 answer the socket belongs to the channel.
import { fail, json } from './http';
import type { CharacterRow, Db } from './db';

export const MAX_CHANNELS = 50;

/** What the channel shows of a player. The guest id never leaves the server. */
export interface PlayerInfo {
  guestId: string;
  /** Public id, the same on every join of this character (see publicId). */
  pid: string;
  name: string;
  look: number[];
  level: number;
  weapon: string | null;
  armor: string | null;
}

export async function joinChannel(
  request: Request,
  env: Env,
  row: CharacterRow,
  db: Db,
  reportUsage = false,
): Promise<Response> {
  const usage = db.usage;
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return fail(426, 'upgrade_required');
  }
  // A character whose socket flooded a channel is refused here, without calling any channel.
  const blockedMs = row.blocked_until - Date.now();
  if (blockedMs > 0) {
    return json({ error: 'blocked', retryAfterMs: blockedMs }, 429, {
      'Retry-After': String(Math.ceil(blockedMs / 1000)),
    });
  }
  const player: PlayerInfo = {
    guestId: row.id,
    pid: await publicId(row.id),
    name: row.name,
    look: row.look.split(',').map(Number),
    level: row.level,
    weapon: row.weapon,
    armor: row.armor,
  };
  let lastEmoteAt: number | null = null;
  for (let n = 1; n <= MAX_CHANNELS; n++) {
    const name = `${row.zone}:${n}`;
    if (row.channel && name !== row.channel && lastEmoteAt === null) {
      // Joining another channel than the last one: leave that one first and bring the last emote
      // time along, so the 3 s limit holds per player and not per channel.
      usage.doRequests += 1;
      lastEmoteAt = await leaveChannel(env, row.channel, row.id);
    }
    const stub = env.CHANNEL.get(env.CHANNEL.idFromName(name));
    usage.doRequests += 1;
    // Fresh headers: nothing the client sent reaches the channel except through these fields.
    const headers = new Headers({
      Upgrade: 'websocket',
      'x-portmmo-player': JSON.stringify(player),
      'x-portmmo-channel': JSON.stringify({ zone: row.zone, n }),
      'x-portmmo-emote-at': String(lastEmoteAt ?? 0),
    });
    if (reportUsage) headers.set('x-portmmo-usage', JSON.stringify(usage));
    const response = await stub.fetch('https://channel.internal/join', { headers });
    if (response.status === 409) continue;
    // Remember where the character is, so a zone change can remove it from this channel.
    if (response.status === 101 && name !== row.channel) await db.setChannel(row.id, name);
    return response;
  }
  return fail(503, 'all_channels_full');
}

/**
 * A character's public id in channels: the first 8 hex digits of SHA-256 over its guest id. It stays
 * the same across reconnects, so after a channel reset the others can match a returning player; it
 * cannot be turned back into the secret guest id.
 */
async function publicId(guestId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`pid:${guestId}`));
  return [...new Uint8Array(digest, 0, 4)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Drops the character from a channel and returns its last emote time there. When that channel
 * fails, the join still goes ahead: the limit then assumes an emote just now (at most a 3 s wait),
 * and the old socket's ghost goes away when that socket closes.
 */
async function leaveChannel(env: Env, channel: string, guestId: string): Promise<number> {
  try {
    return await env.CHANNEL.get(env.CHANNEL.idFromName(channel)).drop(guestId);
  } catch (error) {
    console.error('could not remove the character from its previous channel', error);
    return Date.now();
  }
}
