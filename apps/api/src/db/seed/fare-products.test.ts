import { describe, expect, it } from "vitest";
import { CABIN_CLASSES, fareProductSchema } from "@airsoko/contracts";
import { seededId } from "../ids.ts";
import {
  SEED_FARE_PRODUCTS,
  fareProductId,
  seedFareProductCatalogue,
} from "./reference/fare-products.ts";

describe("the fare product catalogue", () => {
  it("is the seven products the plan names, two or three to a cabin", () => {
    const byCabin = Object.fromEntries(
      CABIN_CLASSES.map((cabin) => [
        cabin,
        SEED_FARE_PRODUCTS.filter((product) => product.cabinClass === cabin)
          .sort((a, b) => a.tier - b.tier)
          .map((product) => product.name),
      ]),
    );

    expect(byCabin).toEqual({
      business: ["Business Saver", "Business Flex"],
      premium_economy: ["Premium Economy Standard", "Premium Economy Flex"],
      economy: ["Economy Light", "Economy Standard", "Economy Flex"],
    });
  });

  it("describes every product the way the contract does", () => {
    for (const product of seedFareProductCatalogue()) {
      expect(fareProductSchema.parse(product)).toEqual(product);
    }
  });

  it("gives every product the same id on every machine", () => {
    const catalogue = seedFareProductCatalogue();

    expect(fareProductId("ECOSTD")).toBe(seededId("fare_product", "ECOSTD"));
    expect(catalogue.map((product) => product.id)).toEqual(
      SEED_FARE_PRODUCTS.map((product) => seededId("fare_product", product.code)),
    );
    expect(new Set(catalogue.map((product) => product.id)).size).toBe(catalogue.length);
    expect(new Set(catalogue.map((product) => product.code)).size).toBe(catalogue.length);
  });

  it("numbers each cabin's products from 1, cheapest first", () => {
    for (const cabin of CABIN_CLASSES) {
      const tiers = SEED_FARE_PRODUCTS.filter((product) => product.cabinClass === cabin)
        .map((product) => product.tier)
        .sort((a, b) => a - b);
      expect(tiers).toEqual(tiers.map((_, index) => index + 1));
    }
  });

  it("charges a fee only for what the fare allows", () => {
    for (const product of SEED_FARE_PRODUCTS) {
      expect(product.changeFee === null).toBe(!product.changeable);
      expect(product.refundFee === null).toBe(!product.refundable);
    }
  });

  it("never gives a cheaper product in a cabin more than a dearer one", () => {
    for (const cabin of CABIN_CLASSES) {
      const products = SEED_FARE_PRODUCTS.filter(
        (product) => product.cabinClass === cabin,
      ).sort((a, b) => a.tier - b.tier);
      const steps = products
        .slice(1)
        .map((dearer, index) => ({ cheaper: products[index], dearer }));
      for (const { cheaper, dearer } of steps) {
        if (!cheaper) continue;
        expect(dearer.checkedBags).toBeGreaterThanOrEqual(cheaper.checkedBags);
        expect(dearer.milesEarningRate).toBeGreaterThan(cheaper.milesEarningRate);
        if (cheaper.changeable) expect(dearer.changeable).toBe(true);
        if (cheaper.refundable) expect(dearer.refundable).toBe(true);
      }
    }
  });
});
