// P3: every item has its own look on the character, drawn by the slot it is worn in.
import { describe, expect, it } from 'vitest';
import { ARMOR_ART, WEAPON_ART } from '../../src/client/gear';
import { ITEMS } from '../../src/shared/content';

const ids = (slot: string) =>
  Object.values(ITEMS)
    .filter((item) => item.slot === slot)
    .map((item) => item.id)
    .sort();

describe('gear art', () => {
  it('has a drawing for every weapon and every armor, and nothing else', () => {
    expect(Object.keys(WEAPON_ART).sort()).toEqual(ids('weapon'));
    expect(Object.keys(ARMOR_ART).sort()).toEqual(ids('armor'));
  });

  it('each drawing is distinct (no item reuses another item drawing)', () => {
    const all = [...Object.values(WEAPON_ART), ...Object.values(ARMOR_ART)];
    expect(new Set(all.map(String)).size).toBe(all.length);
  });
});
