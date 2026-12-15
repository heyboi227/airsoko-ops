import { z } from "zod";
import { cabinClassSchema, type CabinClass } from "./enums.ts";
import { idSchema } from "./primitives.ts";

/**
 * The commercial catalogue: what is sold, as distinct from where it is sat in.
 *
 * A cabin is a part of the aeroplane; a fare product is a set of rights sold
 * for a seat in one. Economy Light, Standard and Flex are three products in
 * one cabin -- the same seat, with different bags, different change rights and
 * different miles. The reference project had a single `travel_class` of
 * Business and Economy, which is the conflation the brief warns about.
 */

export const CABIN_CLASS_LABELS: Readonly<Record<CabinClass, string>> = {
  business: "Business",
  premium_economy: "Premium Economy",
  economy: "Economy",
};

/** Fare-basis style: capitals and digits, e.g. "ECOLGT". */
export const fareProductCodeSchema = z.string().regex(/^[A-Z0-9]{2,12}$/, {
  message: "A fare product code is two to twelve capitals or digits, such as ECOLGT",
});

const money = z.number().nonnegative();

export const fareProductSchema = z.object({
  id: idSchema,
  code: fareProductCodeSchema,
  name: z.string(),
  cabinClass: cabinClassSchema,
  /** Order within the cabin, cheapest first. */
  tier: z.number().int().positive(),

  checkedBags: z.number().int().nonnegative(),
  checkedBagKg: z.number().int().nonnegative(),
  cabinBags: z.number().int().nonnegative(),
  cabinBagKg: z.number().int().nonnegative(),

  seatSelection: z.boolean(),
  changeable: z.boolean(),
  /** Null when changes are not allowed at all; zero when they are free. */
  changeFee: money.nullable(),
  refundable: z.boolean(),
  /** Null when the fare is not refundable; zero when the refund is in full. */
  refundFee: money.nullable(),

  priorityBoarding: z.boolean(),
  loungeAccess: z.boolean(),
  mealIncluded: z.boolean(),
  /** Frequent-flyer miles earned per mile flown. */
  milesEarningRate: z.number().nonnegative(),

  active: z.boolean(),
});
export type FareProduct = z.infer<typeof fareProductSchema>;
