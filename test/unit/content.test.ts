// Content consistency: every id used by zones, drops and the shop exists, weights add up, and the
// client has a Portuguese and an English name for every item, zone and emote.
import { describe, expect, it } from 'vitest';
import { STRINGS } from '../../src/client/i18n';
import { EMOTES, ITEMS, SELL, SHOP, ZONE_IDS, ZONES } from '../../src/shared/content';

describe('content', () => {
  it('monster weights of each hunting zone add up to 1', () => {
    for (const zone of Object.values(ZONES)) {
      if (zone.monsters.length === 0) continue;
      const total = zone.monsters.reduce((sum, m) => sum + m.weight, 0);
      expect(total, zone.id).toBeCloseTo(1, 9);
    }
  });

  it('every drop and every shop entry is a known item; prices are positive integers', () => {
    for (const zone of Object.values(ZONES)) {
      for (const m of zone.monsters) {
        for (const d of m.drops) {
          expect(ITEMS, `${zone.id}/${m.id}`).toHaveProperty(d.item);
          expect(d.chance).toBeGreaterThan(0);
          expect(d.chance).toBeLessThan(1);
        }
      }
    }
    expect(Object.keys(SHOP).length).toBeGreaterThanOrEqual(4);
    for (const [item, price] of Object.entries(SHOP)) {
      expect(ITEMS, item).toHaveProperty(item);
      expect(Number.isInteger(price) && price > 0, item).toBe(true);
    }
  });

  it('every item has a sale price; every shop item sells for less than it costs', () => {
    expect(Object.keys(SELL).sort()).toEqual(Object.keys(ITEMS).sort());
    for (const [item, price] of Object.entries(SELL)) {
      expect(Number.isInteger(price) && price > 0, item).toBe(true);
    }
    for (const [item, price] of Object.entries(SHOP)) expect(SELL[item]!, item).toBeLessThan(price);
  });

  it('shop items and drops are separate: drops cannot be bought', () => {
    const drops = Object.values(ZONES).flatMap((z) => z.monsters.flatMap((m) => m.drops));
    for (const d of drops) expect(Object.hasOwn(SHOP, d.item), d.item).toBe(false);
  });

  it('the client names every item, zone and emote in PT and EN', () => {
    for (const s of Object.values(STRINGS)) {
      for (const id of Object.keys(ITEMS)) expect(s.items[id], `${s.htmlLang} ${id}`).toBeTruthy();
      for (const id of ZONE_IDS) {
        expect(s.zones[id], `${s.htmlLang} ${id}`).toBeTruthy();
        expect(s.zoneHint[id], `${s.htmlLang} ${id}`).toBeTruthy();
      }
      for (const id of EMOTES) expect(s.emoteNames[id], `${s.htmlLang} ${id}`).toBeTruthy();
      for (const code of [
        'level_too_low',
        'stack_full',
        'not_enough_gold',
        'bad_item',
        'too_many_actions',
        'not_in_town',
        'not_owned',
        'item_in_use',
        'nothing_to_sell',
        'would_forfeit',
      ]) {
        expect(s.errors[code], `${s.htmlLang} ${code}`).toBeTruthy();
      }
    }
  });
});
