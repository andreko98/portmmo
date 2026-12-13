import { SELL } from './content';

export interface SellAllPlan {
  /** The bag after the sale: one copy per equipped slot, and anything the shop does not buy. */
  kept: Record<string, number>;
  /** Copies sold per item. */
  sold: Record<string, number>;
  /** Copies sold in total. */
  count: number;
  /** Gold paid in total, at the SELL prices. */
  gold: number;
}

/**
 * "Sell All" (P5): every copy in the bag is sold at its SELL price except the ones in use. The
 * weapon and armor columns each point at one copy of their item, so one copy per equipped slot stays
 * and spare copies are sold. The server saves exactly this plan; the client shows the same numbers in
 * its confirmation before asking.
 */
export function planSellAll(
  inventory: Record<string, number>,
  weapon: string | null,
  armor: string | null,
): SellAllPlan {
  const kept: [string, number][] = [];
  const sold: [string, number][] = [];
  let count = 0;
  let gold = 0;
  for (const [item, owned] of Object.entries(inventory)) {
    if (!Object.hasOwn(SELL, item) || !Number.isInteger(owned) || owned < 1) {
      kept.push([item, owned]); // not something the shop buys: left as it is
      continue;
    }
    const inUse = Math.min(owned, (weapon === item ? 1 : 0) + (armor === item ? 1 : 0));
    if (inUse > 0) kept.push([item, inUse]);
    if (owned > inUse) {
      sold.push([item, owned - inUse]);
      count += owned - inUse;
      gold += (owned - inUse) * SELL[item]!;
    }
  }
  // fromEntries defines own properties, so an item named like an Object.prototype key stays data.
  return { kept: Object.fromEntries(kept), sold: Object.fromEntries(sold), count, gold };
}
