// Game data shared by the server (rules) and the client (display). Names live in the client's
// translations, keyed by these ids.

export type Slot = 'weapon' | 'armor';

export interface Item {
  id: string;
  slot: Slot;
  atk: number;
  def: number;
}

export interface Drop {
  item: string;
  /** Chance per kill. */
  chance: number;
}

export interface Monster {
  id: string;
  hp: number;
  atk: number;
  xp: number;
  gold: number;
  /** Share of the kills in its zone; the weights of a zone add up to 1. */
  weight: number;
  drops: Drop[];
}

export interface Zone {
  id: string;
  minLevel: number;
  maxLevel: number;
  monsters: Monster[];
}

export const ITEMS: Record<string, Item> = {
  hopper_fang: { id: 'hopper_fang', slot: 'weapon', atk: 3, def: 0 },
};

export const ZONES: Record<string, Zone> = {
  town: { id: 'town', minLevel: 1, maxLevel: 99, monsters: [] },
  meadow: {
    id: 'meadow',
    minLevel: 1,
    maxLevel: 5,
    monsters: [
      {
        id: 'moss_hopper',
        hp: 12,
        atk: 3,
        xp: 6,
        gold: 2,
        weight: 1,
        drops: [{ item: 'hopper_fang', chance: 0.006 }],
      },
    ],
  },
};

export const ZONE_IDS = Object.keys(ZONES);

/** Emote ids. Each client shows them in its own language; the server only checks the id. */
export const EMOTES = [
  'wave',
  'smile',
  'laugh',
  'wow',
  'sad',
  'angry',
  'heart',
  'thumbs',
  'hi',
  'thanks',
  'good_hunt',
  'nice_gear',
  'brb',
  'bye',
] as const;
export type EmoteId = (typeof EMOTES)[number];

/** Character palettes: skin, hair and tunic colors are picked by index at creation. */
export const PALETTE = {
  skin: ['#f1c7a5', '#d9a273', '#a86b44', '#6e4428'],
  hair: ['#2b2118', '#6b3e1f', '#c9a14a', '#b8482e', '#d8d2c8'],
  tunic: ['#3f7fbf', '#3e9a5b', '#b0473f', '#8a5fb8', '#c98a2b'],
} as const;
