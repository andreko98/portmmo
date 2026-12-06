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
  // drops
  hopper_fang: { id: 'hopper_fang', slot: 'weapon', atk: 3, def: 0 },
  mole_claw: { id: 'mole_claw', slot: 'weapon', atk: 9, def: 0 },
  ashweave_coat: { id: 'ashweave_coat', slot: 'armor', atk: 0, def: 7 },
  // shop
  oak_club: { id: 'oak_club', slot: 'weapon', atk: 2, def: 0 },
  quilted_vest: { id: 'quilted_vest', slot: 'armor', atk: 0, def: 2 },
  copper_hatchet: { id: 'copper_hatchet', slot: 'weapon', atk: 6, def: 0 },
  riveted_jerkin: { id: 'riveted_jerkin', slot: 'armor', atk: 0, def: 5 },
};

/** The town shop: a fixed list at fixed prices in gold. Drops are never sold here. */
export const SHOP: Record<string, number> = {
  oak_club: 40,
  quilted_vest: 60,
  copper_hatchet: 400,
  riveted_jerkin: 600,
};

/**
 * What the town shop pays for one item. Shop items sell for half their price; drops cannot be
 * bought, so they have their own prices (rare, and stronger than the shop item of their slot).
 */
export const SELL: Record<string, number> = {
  hopper_fang: 25,
  mole_claw: 300,
  ashweave_coat: 450,
  oak_club: 20,
  quilted_vest: 30,
  copper_hatchet: 200,
  riveted_jerkin: 300,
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
  ridge: {
    id: 'ridge',
    minLevel: 5,
    maxLevel: 10,
    monsters: [
      {
        id: 'cinder_mole',
        hp: 40,
        atk: 9,
        xp: 22,
        gold: 6,
        weight: 0.6,
        drops: [{ item: 'mole_claw', chance: 0.004 }],
      },
      {
        id: 'ash_wisp',
        hp: 28,
        atk: 12,
        xp: 26,
        gold: 7,
        weight: 0.4,
        drops: [{ item: 'ashweave_coat', chance: 0.003 }],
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
