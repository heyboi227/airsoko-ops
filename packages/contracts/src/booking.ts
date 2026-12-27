import { z } from "zod";
import {
  bookingStatusSchema,
  cabinClassSchema,
  couponStatusSchema,
  passengerTypeSchema,
  paymentStatusSchema,
  seatStatusSchema,
  ssrCodeSchema,
  type BookingStatus,
  type CouponStatus,
  type PassengerType,
  type SeatStatus,
  type SsrCode,
} from "./enums.ts";
import {
  flightNumberSchema,
  idSchema,
  instantSchema,
  localDateSchema,
  pnrSchema,
} from "./primitives.ts";

/**
 * Bookings, the passengers on them, and the seats they hold.
 *
 * Four nouns, and the one that does the work is the coupon. A booking is the
 * PNR; a segment is one flight of its journey, in one cabin, on one fare
 * product; a passenger is a person on the booking. The coupon is one passenger
 * on one segment, and it is what the inventory counts: its status says whether
 * that person holds a seat on the flight, and its seat label says which.
 *
 * Each fact has one home (decision 50). Check-in lives on the coupon.
 * Disruption lives on the segment, because it is the flight that changed. A
 * booking's status is read off its coupons and segments, never stored beside
 * them. Travel documents are a separate shape, read under their own permission.
 */

// --- Vocabulary ---------------------------------------------------------------

export const COUPON_STATUS_LABELS: Readonly<Record<CouponStatus, string>> = {
  held: "Held",
  confirmed: "Confirmed",
  checked_in: "Checked in",
  standby: "Standby",
  cancelled: "Cancelled",
};

export const BOOKING_STATUS_LABELS: Readonly<Record<BookingStatus, string>> = {
  held: "Held",
  confirmed: "Confirmed",
  checked_in: "Checked in",
  flown: "Flown",
  cancelled: "Cancelled",
  disrupted: "Disrupted",
};

export const PASSENGER_TYPE_LABELS: Readonly<Record<PassengerType, string>> = {
  adult: "Adult",
  child: "Child",
  infant: "Infant on lap",
};

export const SEAT_STATUS_LABELS: Readonly<Record<SeatStatus, string>> = {
  available: "Available",
  occupied: "Occupied",
  blocked: "Blocked",
  unserviceable: "Unserviceable",
};

export const SSR_CODE_LABELS: Readonly<Record<SsrCode, string>> = {
  wheelchair: "Wheelchair assistance",
  special_meal: "Special meal",
  infant: "Infant",
  unaccompanied_minor: "Unaccompanied minor",
  medical_assistance: "Medical assistance",
  extra_baggage: "Extra baggage",
  service_animal: "Service animal",
};

export const SSR_STATUSES = ["requested", "confirmed", "declined"] as const;
export const ssrStatusSchema = z.enum(SSR_STATUSES);
export type SsrStatus = z.infer<typeof ssrStatusSchema>;

export const ANCILLARY_KINDS = ["checked_bag", "extra_legroom", "meal", "lounge"] as const;
export const ancillaryKindSchema = z.enum(ANCILLARY_KINDS);
export type AncillaryKind = z.infer<typeof ancillaryKindSchema>;

// --- Identifiers ----------------------------------------------------------------

/** An electronic ticket number: a three-digit airline prefix and a ten-digit serial. */
export const ticketNumberSchema = z.string().regex(/^\d{13}$/, {
  message: "A ticket number is thirteen digits",
});

const countryCodeSchema = z.string().regex(/^[A-Z]{2}$/);
const money = z.number().nonnegative();

// --- The parts of a booking -----------------------------------------------------

export const passengerSchema = z.object({
  id: idSchema,
  bookingId: idSchema,
  firstName: z.string(),
  lastName: z.string(),
  dateOfBirth: localDateSchema,
  nationality: countryCodeSchema.nullable(),
  passengerType: passengerTypeSchema,
  email: z.string().nullable(),
  phone: z.string().nullable(),
  loyaltyNumber: z.string().nullable(),
  /** Null until the booking is ticketed: a held booking has no ticket yet. */
  ticketNumber: ticketNumberSchema.nullable(),
});
export type Passenger = z.infer<typeof passengerSchema>;

/**
 * A travel document. Restricted data: read only under
 * `passenger:document:read`, kept out of logs, audit values and alert text, and
 * never recorded as seed data.
 */
export const travelDocumentSchema = z.object({
  id: idSchema,
  passengerId: idSchema,
  documentType: z.string(),
  documentNumber: z.string(),
  issuingCountry: countryCodeSchema.nullable(),
  issuedOn: localDateSchema.nullable(),
  expiresOn: localDateSchema,
});
export type TravelDocument = z.infer<typeof travelDocumentSchema>;

/** One flight of the journey: where the booking meets the operation. */
export const bookingSegmentSchema = z.object({
  id: idSchema,
  bookingId: idSchema,
  flightId: idSchema,
  sequence: z.number().int().positive(),
  cabinClass: cabinClassSchema,
  fareProductId: idSchema,
  /**
   * Set when an operational change to the flight disrupted this segment. The
   * one place disruption is kept; a booking reads as disrupted because one of
   * its segments is.
   */
  disruptedAt: instantSchema.nullable(),
  disruptionNote: z.string().nullable(),
});
export type BookingSegment = z.infer<typeof bookingSegmentSchema>;

/** One passenger on one segment: what the inventory counts. */
export const couponSchema = z.object({
  id: idSchema,
  segmentId: idSchema,
  passengerId: idSchema,
  /** Always the segment's flight; the database holds the two together. */
  flightId: idSchema,
  status: couponStatusSchema,
  /**
   * The seat held, by its label. Kept through an aircraft change, so the seat
   * a passenger had is still readable when the new airframe has no seat by
   * that label for them.
   */
  seatLabel: z.string().nullable(),
  /**
   * The physical seat on the flight's airframe. Null with a label means the
   * passenger needs re-seating, or that no airframe is assigned yet.
   */
  seatId: idSchema.nullable(),
  /** Set exactly when the status is `checked_in`. */
  checkedInAt: instantSchema.nullable(),
});
export type Coupon = z.infer<typeof couponSchema>;

export const specialServiceRequestSchema = z.object({
  id: idSchema,
  segmentId: idSchema,
  passengerId: idSchema,
  code: ssrCodeSchema,
  status: ssrStatusSchema,
  note: z.string().nullable(),
});
export type SpecialServiceRequest = z.infer<typeof specialServiceRequestSchema>;

/** Bags, meals, lounge passes: anything sold beyond the seat. */
export const ancillaryServiceSchema = z.object({
  id: idSchema,
  segmentId: idSchema,
  /** Null when it was sold to the booking rather than to one passenger. */
  passengerId: idSchema.nullable(),
  kind: ancillaryKindSchema,
  description: z.string(),
  quantity: z.number().int().positive(),
  amount: money,
});
export type AncillaryService = z.infer<typeof ancillaryServiceSchema>;

/**
 * A booking and everything on it. Travel documents are not part of it: they
 * are read separately, by the roles allowed to.
 */
export const bookingSchema = z.object({
  id: idSchema,
  pnr: pnrSchema,
  /** Derived from the coupons, the segments and their flights. */
  status: bookingStatusSchema,
  paymentStatus: paymentStatusSchema,
  currency: z.string().length(3),
  totalAmount: money,
  contactEmail: z.string(),
  contactPhone: z.string().nullable(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
  passengers: z.array(passengerSchema),
  segments: z.array(bookingSegmentSchema),
  coupons: z.array(couponSchema),
  specialServiceRequests: z.array(specialServiceRequestSchema),
  ancillaryServices: z.array(ancillaryServiceSchema),
});
export type Booking = z.infer<typeof bookingSchema>;

// --- Seat blocks ------------------------------------------------------------------

/**
 * A seat taken off sale on one flight, by hand and with a reason. It belongs to
 * the flight and names the seat by its label, so it follows the flight onto
 * another airframe that has the same seat.
 */
export const seatBlockSchema = z.object({
  id: idSchema,
  flightId: idSchema,
  seatLabel: z.string(),
  /** The physical seat on the flight's airframe; null when none has that label. */
  seatId: idSchema.nullable(),
  reason: z.string(),
  blockedById: idSchema.nullable(),
  blockedAt: instantSchema,
});
export type SeatBlock = z.infer<typeof seatBlockSchema>;

// --- Inventory --------------------------------------------------------------------

/**
 * Where a flight's capacity comes from.
 *
 *  - `aircraft`: the cabins of the airframe assigned to it.
 *  - `planned_type`: no airframe yet, so the type its schedule plans it on,
 *    read from that type's airframes on file. Provisional: it is what the
 *    flight sells against until a tail is assigned.
 *  - `none`: neither, or a flight that carries no passengers -- positioning,
 *    cargo and ferry flights take no bookings -- so nothing is for sale.
 */
export const CAPACITY_SOURCES = ["aircraft", "planned_type", "none"] as const;
export const capacitySourceSchema = z.enum(CAPACITY_SOURCES);
export type CapacitySource = z.infer<typeof capacitySourceSchema>;

/**
 * The seat figures for a cabin, or for a whole flight. Every one is computed by
 * `flightInventory` in the domain package, so a screen that shows them cannot
 * define "sold" differently from the rule that refuses an aircraft change.
 */
export const inventoryFiguresSchema = z.object({
  /** Seats sold against: the airframe's, or the planned type's when provisional. */
  capacity: z.number().int().nonnegative(),
  /** Held, confirmed and checked-in passengers. Lap infants and standby are not. */
  sold: z.number().int().nonnegative(),
  /**
   * Seats off sale: blocked by hand or unserviceable, and the policy's
   * hold-back while there are seats left to hold.
   */
  blocked: z.number().int().nonnegative(),
  /** What can still be sold. */
  available: z.number().int().nonnegative(),
  /** Of the sold, how many have checked in. */
  checkedIn: z.number().int().nonnegative(),
  /** Listed for the flight without a seat in its inventory. */
  standby: z.number().int().nonnegative(),
  /** Lap infants travelling with a sold passenger. */
  infants: z.number().int().nonnegative(),
  /** Sold past capacity. */
  oversold: z.number().int().nonnegative(),
  /** Sold over capacity, as a fraction. Null when there is no capacity to divide by. */
  loadFactor: z.number().nonnegative().nullable(),
});
export type InventoryFigures = z.infer<typeof inventoryFiguresSchema>;

export const cabinInventorySchema = inventoryFiguresSchema.extend({
  cabinClass: cabinClassSchema,
});
export type CabinInventory = z.infer<typeof cabinInventorySchema>;

/** The seat figures by cabin, and their total: for one flight, or for several added up. */
export const inventoryTotalsSchema = z.object({
  /** Every cabin with seats to sell or passengers in it, front of the aircraft first. */
  cabins: z.array(cabinInventorySchema),
  total: inventoryFiguresSchema,
});
export type InventoryTotals = z.infer<typeof inventoryTotalsSchema>;

export const flightInventorySchema = inventoryTotalsSchema.extend({
  capacitySource: capacitySourceSchema,
  /** True when the flight is selling against its planned type rather than a tail. */
  provisional: z.boolean(),
});
export type FlightInventory = z.infer<typeof flightInventorySchema>;

/**
 * How full a flight is, in one line: the total of its inventory, and where its
 * capacity comes from. Every flight carries it, so the board, the live drawer
 * and the flight page read one figure rather than each counting its own. It is
 * read under `flight:read`: seat counts are, and the people in the seats are
 * not in it.
 */
export const flightLoadSchema = inventoryFiguresSchema.extend({
  capacitySource: capacitySourceSchema,
  provisional: z.boolean(),
});
export type FlightLoad = z.infer<typeof flightLoadSchema>;

// --- The seat map -----------------------------------------------------------------

/**
 * Why a coupon or a block holding a seat label has no seat on this airframe:
 * the label is not on it, it is in another cabin here, another passenger holds
 * it, or the seat is unserviceable.
 */
export const UNPLACED_REASONS = ["missing", "cabin_changed", "taken", "unserviceable"] as const;
export const unplacedReasonSchema = z.enum(UNPLACED_REASONS);
export type UnplacedReason = z.infer<typeof unplacedReasonSchema>;

/**
 * One seat, as the map shows it. It names the coupon in it and not the person:
 * seat counts are `flight:read`, names are `booking:read`, and the map is read
 * under the first.
 */
export const seatMapSeatSchema = z.object({
  seatId: idSchema,
  label: z.string(),
  row: z.number().int(),
  letter: z.string(),
  cabinClass: cabinClassSchema,
  isWindow: z.boolean(),
  isAisle: z.boolean(),
  isExitRow: z.boolean(),
  isExtraLegroom: z.boolean(),
  isServiceable: z.boolean(),
  status: seatStatusSchema,
  occupant: z
    .object({
      couponId: idSchema,
      couponStatus: couponStatusSchema,
    })
    .nullable(),
  block: z
    .object({
      blockId: idSchema,
      reason: z.string(),
      blockedById: idSchema.nullable(),
      blockedAt: instantSchema,
    })
    .nullable(),
});
export type SeatMapSeat = z.infer<typeof seatMapSeatSchema>;

export const seatMapSchema = z.object({
  seats: z.array(seatMapSeatSchema),
  /** Coupons holding a seat label this airframe cannot give them: they need re-seating. */
  unplaced: z.array(
    z.object({
      couponId: idSchema,
      seatLabel: z.string(),
      cabinClass: cabinClassSchema,
      reason: unplacedReasonSchema,
    }),
  ),
  /** Blocks on a seat label this airframe does not have, or that a passenger holds. */
  unplacedBlocks: z.array(
    z.object({
      blockId: idSchema,
      seatLabel: z.string(),
      reason: unplacedReasonSchema,
    }),
  ),
});
export type SeatMap = z.infer<typeof seatMapSchema>;

/**
 * One flight's seat map, as `GET /api/flights/:id/seat-map` sends it: read
 * only, and without a name in it (see `seatMapSeatSchema`).
 */
export const flightSeatMapSchema = z.object({
  flight: z.object({ id: idSchema, flightNumber: flightNumberSchema }),
  /** The airframe the map draws. Null until one is assigned, and then there is no map. */
  aircraft: z
    .object({ id: idSchema, registration: z.string(), icaoTypeCode: z.string() })
    .nullable(),
  /** The flight's sold seats, as its inventory counts them. */
  sold: z.number().int().nonnegative(),
  /**
   * Passengers holding a seat number, whether or not this airframe has the
   * seat. Without an airframe, these are the seats the next one is asked for.
   */
  seatNumbersHeld: z.number().int().nonnegative(),
  map: seatMapSchema.nullable(),
});
export type FlightSeatMap = z.infer<typeof flightSeatMapSchema>;
