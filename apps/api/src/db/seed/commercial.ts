import { db } from "../client.ts";
import { fareProducts } from "../schema/index.ts";
import { seedFareProductCatalogue } from "./reference/fare-products.ts";
import { ownEveryColumn } from "./upsert.ts";

/**
 * The commercial catalogue: the fare products every booking is sold on.
 *
 * Reference data, upserted whole on each run -- the seed owns every column of
 * a product it defines, so a reseed puts the catalogue back the way
 * `reference/fare-products.ts` says it is.
 */

const SEED_EPOCH = "2026-01-01T00:00:00.000Z";

const money = (value: number | null): string | null =>
  value === null ? null : value.toFixed(2);

export async function seedFareProducts(): Promise<{ products: number; cabins: number }> {
  const catalogue = seedFareProductCatalogue();
  const rows = catalogue.map((product) => ({
    ...product,
    changeFee: money(product.changeFee),
    refundFee: money(product.refundFee),
    milesEarningRate: product.milesEarningRate.toFixed(2),
    createdAt: SEED_EPOCH,
    updatedAt: SEED_EPOCH,
  }));

  await db
    .insert(fareProducts)
    .values(rows)
    .onConflictDoUpdate({
      target: fareProducts.id,
      set: ownEveryColumn(fareProducts, SEED_EPOCH),
    });

  return {
    products: rows.length,
    cabins: new Set(catalogue.map((product) => product.cabinClass)).size,
  };
}
