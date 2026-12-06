// Lobby: routes a WebSocket to the first channel of the character's zone that admits it. It keeps no
// state and makes no decision: each channel object admits or refuses (409) atomically, so the lobby
// can never over-fill a channel or drift. It stays out of the message path: after the 101 answer the
// socket belongs to the channel.
import { fail } from './http';
import type { CharacterRow, Usage } from './db';

export const MAX_CHANNELS = 50;

/** What the channel shows of a player. The guest id never leaves the server. */
export interface PlayerInfo {
  guestId: string;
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
  usage: Usage,
  reportUsage = false,
): Promise<Response> {
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return fail(426, 'upgrade_required');
  }
  const player: PlayerInfo = {
    guestId: row.id,
    name: row.name,
    look: row.look.split(',').map(Number),
    level: row.level,
    weapon: row.weapon,
    armor: row.armor,
  };
  for (let n = 1; n <= MAX_CHANNELS; n++) {
    const stub = env.CHANNEL.get(env.CHANNEL.idFromName(`${row.zone}:${n}`));
    usage.doRequests += 1;
    // Fresh headers: nothing the client sent reaches the channel except through these fields.
    const headers = new Headers({
      Upgrade: 'websocket',
      'x-portmmo-player': JSON.stringify(player),
      'x-portmmo-channel': JSON.stringify({ zone: row.zone, n }),
    });
    if (reportUsage) headers.set('x-portmmo-usage', JSON.stringify(usage));
    const response = await stub.fetch('https://channel.internal/join', { headers });
    if (response.status !== 409) return response;
  }
  return fail(503, 'all_channels_full');
}
