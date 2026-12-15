import type { FareProduct } from "@airsoko/contracts";
import { seededId } from "../../ids.ts";

/**
 * The Air Soko fare products: what is sold, cabin by cabin.
 *
 * Authored, like the fleet: the catalogue is the airline's own. Seven products
 * across three cabins, each a set of rights on the same seat -- bags, changes,
 * refunds, miles -- cheapest first within its cabin. The figures are
 * demonstration values in euros, plausible for a European carrier of this
 * size and not taken from any real tariff.
 *
 * Reference data with deterministic ids: `fareProductId("ECOSTD")` is the same
 * UUID on every machine, so a booking seeded or recorded against a product
 * names it the same way everywhere.
 */

export type SeedFareProduct = Omit<FareProduct, "id" | "active">;

const BAG_KG = 23;
const HEAVY_BAG_KG = 32;
const CABIN_BAG_KG = 8;

export const SEED_FARE_PRODUCTS: readonly SeedFareProduct[] = [
  {
    code: "BUSSVR",
    name: "Business Saver",
    cabinClass: "business",
    tier: 1,
    checkedBags: 2,
    checkedBagKg: HEAVY_BAG_KG,
    cabinBags: 2,
    cabinBagKg: CABIN_BAG_KG,
    seatSelection: true,
    changeable: true,
    changeFee: 100,
    refundable: false,
    refundFee: null,
    priorityBoarding: true,
    loungeAccess: true,
    mealIncluded: true,
    milesEarningRate: 2.5,
  },
  {
    code: "BUSFLX",
    name: "Business Flex",
    cabinClass: "business",
    tier: 2,
    checkedBags: 2,
    checkedBagKg: HEAVY_BAG_KG,
    cabinBags: 2,
    cabinBagKg: CABIN_BAG_KG,
    seatSelection: true,
    changeable: true,
    changeFee: 0,
    refundable: true,
    refundFee: 0,
    priorityBoarding: true,
    loungeAccess: true,
    mealIncluded: true,
    milesEarningRate: 3,
  },
  {
    code: "PRESTD",
    name: "Premium Economy Standard",
    cabinClass: "premium_economy",
    tier: 1,
    checkedBags: 2,
    checkedBagKg: BAG_KG,
    cabinBags: 1,
    cabinBagKg: CABIN_BAG_KG,
    seatSelection: true,
    changeable: true,
    changeFee: 75,
    refundable: false,
    refundFee: null,
    priorityBoarding: true,
    loungeAccess: false,
    mealIncluded: true,
    milesEarningRate: 1.5,
  },
  {
    code: "PREFLX",
    name: "Premium Economy Flex",
    cabinClass: "premium_economy",
    tier: 2,
    checkedBags: 2,
    checkedBagKg: BAG_KG,
    cabinBags: 1,
    cabinBagKg: CABIN_BAG_KG,
    seatSelection: true,
    changeable: true,
    changeFee: 0,
    refundable: true,
    refundFee: 0,
    priorityBoarding: true,
    loungeAccess: false,
    mealIncluded: true,
    milesEarningRate: 2,
  },
  {
    code: "ECOLGT",
    name: "Economy Light",
    cabinClass: "economy",
    tier: 1,
    checkedBags: 0,
    checkedBagKg: BAG_KG,
    cabinBags: 1,
    cabinBagKg: CABIN_BAG_KG,
    seatSelection: false,
    changeable: false,
    changeFee: null,
    refundable: false,
    refundFee: null,
    priorityBoarding: false,
    loungeAccess: false,
    mealIncluded: false,
    milesEarningRate: 0.5,
  },
  {
    code: "ECOSTD",
    name: "Economy Standard",
    cabinClass: "economy",
    tier: 2,
    checkedBags: 1,
    checkedBagKg: BAG_KG,
    cabinBags: 1,
    cabinBagKg: CABIN_BAG_KG,
    seatSelection: true,
    changeable: true,
    changeFee: 50,
    refundable: false,
    refundFee: null,
    priorityBoarding: false,
    loungeAccess: false,
    mealIncluded: false,
    milesEarningRate: 1,
  },
  {
    code: "ECOFLX",
    name: "Economy Flex",
    cabinClass: "economy",
    tier: 3,
    checkedBags: 1,
    checkedBagKg: BAG_KG,
    cabinBags: 1,
    cabinBagKg: CABIN_BAG_KG,
    seatSelection: true,
    changeable: true,
    changeFee: 0,
    refundable: true,
    refundFee: 0,
    priorityBoarding: true,
    loungeAccess: false,
    mealIncluded: false,
    milesEarningRate: 1.5,
  },
];

export const fareProductId = (code: string): string => seededId("fare_product", code);

/** The catalogue as the contract describes it: every product, active. */
export function seedFareProductCatalogue(): FareProduct[] {
  return SEED_FARE_PRODUCTS.map((product) => ({
    id: fareProductId(product.code),
    ...product,
    active: true,
  }));
}
