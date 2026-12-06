// Shapes of the JSON API, shared by the Worker and the client.

export interface GameState {
  name: string;
  /** Palette indexes: skin, hair, tunic. */
  look: number[];
  level: number;
  xp: number;
  xpToNext: number;
  gold: number;
  zone: string;
  weapon: string | null;
  armor: string | null;
  inventory: Record<string, number>;
  stats: { atk: number; def: number };
  /** Server clock (ms) when this state was computed. */
  serverNow: number;
  windowStart: number;
  cooldownMs: number;
  pending: { elapsedMs: number; capped: boolean; kills: number; xp: number; gold: number };
}

export interface ClaimSummary {
  elapsedMs: number;
  usedMs: number;
  capped: boolean;
  kills: number;
  xp: number;
  gold: number;
  levels: number;
  drops: Record<string, number>;
}

export interface StateResponse {
  state: GameState;
}

export interface ActionResponse {
  claim: ClaimSummary | null;
  state: GameState;
}

/** What a channel shows of each player. */
export interface PublicPlayer {
  pid: string;
  name: string;
  look: number[];
  level: number;
  weapon: string | null;
  armor: string | null;
}

/** Messages a channel sends to its clients. */
export type ServerMessage =
  | { t: 'welcome'; zone: string; ch: number; you: string; players: PublicPlayer[] }
  | { t: 'join'; p: PublicPlayer }
  | { t: 'leave'; pid: string }
  /** A player's gear (or level) changed; sent only by the server, after the equip was saved. */
  | { t: 'look'; p: PublicPlayer }
  | { t: 'emote'; from: string; id: string }
  | { t: 'error'; code: string; retryAfterMs?: number };
