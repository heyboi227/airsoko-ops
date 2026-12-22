import { sql } from "drizzle-orm";
import {
  check,
  date,
  foreignKey,
  index,
  integer,
  numeric,
  pgTable,
  text,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { instant, lifecycle } from "./common.ts";
import {
  cabinClassEnum,
  couponStatusEnum,
  passengerTypeEnum,
  paymentStatusEnum,
  ssrCodeEnum,
} from "./enums.ts";
import { fareProducts } from "./commercial.ts";
import { seats } from "./fleet.ts";
import { users } from "./identity.ts";
import { countries } from "./network.ts";
import { flightInstances } from "./scheduling.ts";

/**
 * A booking is the container the reference project never had: it had tickets
 * with no PNR above them, so there was nothing to hold a multi-passenger,
 * multi-segment journey together.
 *
 * It stores no status (decision 50). Who is travelling, who has checked in and
 * which flights were disrupted are kept on its coupons and segments, and the
 * booking's status is read off them by `bookingStatus` in the domain package.
 */
export const bookings = pgTable(
  "bookings",
  {
    id: uuid("id").primaryKey(),
    /** Six characters, ambiguous glyphs excluded. */
    pnr: varchar("pnr", { length: 6 }).notNull(),
    paymentStatus: paymentStatusEnum("payment_status").notNull().default("paid"),
    currency: varchar("currency", { length: 3 }).notNull().default("EUR"),
    totalAmount: numeric("total_amount", { precision: 10, scale: 2 }).notNull(),
    contactEmail: text("contact_email").notNull(),
    contactPhone: text("contact_phone"),
    ...lifecycle,
  },
  (table) => [
    uniqueIndex("bookings_pnr_key").on(table.pnr),
    index("bookings_contact_email_idx").on(table.contactEmail),
  ],
);

export const passengers = pgTable(
  "passengers",
  {
    id: uuid("id").primaryKey(),
    bookingId: uuid("booking_id")
      .notNull()
      .references(() => bookings.id, { onDelete: "cascade" }),
    firstName: text("first_name").notNull(),
    lastName: text("last_name").notNull(),
    dateOfBirth: date("date_of_birth").notNull(),
    nationality: varchar("nationality", { length: 2 }).references(() => countries.code),
    /** An infant is a lap infant: no seat, so nothing in the inventory. */
    passengerType: passengerTypeEnum("passenger_type").notNull().default("adult"),
    email: text("email"),
    phone: text("phone"),
    /** Frequent-flyer number, when they gave one. */
    loyaltyNumber: varchar("loyalty_number", { length: 20 }),
    /** The e-ticket: thirteen digits, set when the booking is ticketed. */
    ticketNumber: varchar("ticket_number", { length: 13 }),
    ...lifecycle,
  },
  (table) => [
    index("passengers_booking_idx").on(table.bookingId),
    index("passengers_last_name_idx").on(table.lastName),
    uniqueIndex("passengers_ticket_number_key").on(table.ticketNumber),
    check("passengers_ticket_number_check", sql`${table.ticketNumber} ~ '^[0-9]{13}$'`),
  ],
);

/**
 * Travel documents, in their own table on purpose.
 *
 * The brief restricts this data to authorised roles and excludes it from
 * ordinary logs. A separate table means a query that does not join it cannot
 * leak it, `passenger:document:read` gates the join, and the logger redacts
 * these field names globally.
 */
export const travelDocuments = pgTable(
  "travel_documents",
  {
    id: uuid("id").primaryKey(),
    passengerId: uuid("passenger_id")
      .notNull()
      .references(() => passengers.id, { onDelete: "cascade" }),
    documentType: varchar("document_type", { length: 16 }).notNull(),
    documentNumber: text("document_number").notNull(),
    issuingCountry: varchar("issuing_country", { length: 2 }).references(() => countries.code),
    issuedOn: date("issued_on"),
    expiresOn: date("expires_on").notNull(),
    ...lifecycle,
  },
  (table) => [index("travel_documents_passenger_idx").on(table.passengerId)],
);

/**
 * One flight of a booking's journey, in one cabin, on one fare product. A
 * return trip is two of these.
 *
 * Disruption is kept here and nowhere else: it is the flight that changed, so
 * it is the segment on that flight that was disrupted, and a booking reads as
 * disrupted because one of its segments is.
 */
export const bookingSegments = pgTable(
  "booking_segments",
  {
    id: uuid("id").primaryKey(),
    bookingId: uuid("booking_id")
      .notNull()
      .references(() => bookings.id, { onDelete: "cascade" }),
    flightInstanceId: uuid("flight_instance_id")
      .notNull()
      .references(() => flightInstances.id),
    sequence: integer("sequence").notNull(),
    cabinClass: cabinClassEnum("cabin_class").notNull(),
    fareProductId: uuid("fare_product_id")
      .notNull()
      .references(() => fareProducts.id),
    /** Set when an operational change to the flight disrupted this segment. */
    disruptedAt: instant("disrupted_at"),
    disruptionNote: text("disruption_note"),
    ...lifecycle,
  },
  (table) => [
    uniqueIndex("booking_segments_sequence_key").on(table.bookingId, table.sequence),
    // What the coupons' reference lands on, so a coupon's flight is always its
    // segment's flight.
    uniqueIndex("booking_segments_flight_key").on(table.id, table.flightInstanceId),
    index("booking_segments_flight_idx").on(table.flightInstanceId),
    index("booking_segments_booking_idx").on(table.bookingId),
    check(
      "booking_segments_disruption_check",
      sql`${table.disruptionNote} IS NULL OR ${table.disruptedAt} IS NOT NULL`,
    ),
  ],
);

/**
 * A flight coupon: one passenger on one segment. This is what the inventory
 * counts, and the one place check-in is kept (decision 50).
 *
 * `flightInstanceId` repeats the segment's flight so the inventory can be read
 * by flight without the join, and the reference to the segment includes it,
 * so the two cannot disagree: moving a segment to another flight moves its
 * coupons with it.
 *
 * `seatId` points at the physical seat and goes null when the aircraft changes
 * and the new one has no seat for the passenger, or when the airframe is
 * released -- the coupon survives as a record that they need re-seating, which
 * is what stops a capacity reduction silently losing people. `seatLabel` is
 * kept so the seat they had is still readable after that, and the next airframe
 * seats them by it (decision 51).
 *
 * Until Phase 6 this table was `seat_assignments`, and its status borrowed the
 * seat map's vocabulary; see migration 0009.
 */
export const coupons = pgTable(
  "coupons",
  {
    id: uuid("id").primaryKey(),
    bookingSegmentId: uuid("booking_segment_id").notNull(),
    passengerId: uuid("passenger_id")
      .notNull()
      .references(() => passengers.id, { onDelete: "cascade" }),
    flightInstanceId: uuid("flight_instance_id")
      .notNull()
      .references(() => flightInstances.id, { onDelete: "cascade" }),
    status: couponStatusEnum("status").notNull(),
    seatId: uuid("seat_id").references(() => seats.id, { onDelete: "set null" }),
    seatLabel: varchar("seat_label", { length: 4 }),
    /** Set exactly when the status is `checked_in`. */
    checkedInAt: instant("checked_in_at"),
    ...lifecycle,
  },
  (table) => [
    foreignKey({
      name: "coupons_segment_flight_fk",
      columns: [table.bookingSegmentId, table.flightInstanceId],
      foreignColumns: [bookingSegments.id, bookingSegments.flightInstanceId],
    })
      .onUpdate("cascade")
      .onDelete("cascade"),
    uniqueIndex("coupons_passenger_key").on(table.bookingSegmentId, table.passengerId),
    // One seat, one occupant, per flight: by the physical seat, and by its
    // label, which is what a passenger keeps through an aircraft change.
    uniqueIndex("coupons_seat_key").on(table.flightInstanceId, table.seatId),
    uniqueIndex("coupons_seat_label_key")
      .on(table.flightInstanceId, table.seatLabel)
      .where(sql`${table.seatLabel} IS NOT NULL`),
    index("coupons_flight_idx").on(table.flightInstanceId),
    // Deleting a passenger looks their coupons up by passenger, and the seed
    // deletes tens of thousands of them at once.
    index("coupons_passenger_idx").on(table.passengerId),
    check(
      "coupons_checked_in_check",
      sql`(${table.status} = 'checked_in') = (${table.checkedInAt} IS NOT NULL)`,
    ),
    // Standby and cancelled passengers hold no seat on the flight.
    check(
      "coupons_seat_held_check",
      sql`${table.status} NOT IN ('standby', 'cancelled') OR (${table.seatId} IS NULL AND ${table.seatLabel} IS NULL)`,
    ),
    check(
      "coupons_seat_label_check",
      sql`${table.seatId} IS NULL OR ${table.seatLabel} IS NOT NULL`,
    ),
  ],
);

/**
 * A seat taken off sale on one flight, by hand, with a reason and a name.
 *
 * It belongs to the flight, not the airframe -- an airframe's broken seats are
 * `seats.is_serviceable` -- and names the seat by its label, so it follows the
 * flight onto another airframe that has the same seat in the same cabin.
 * `seatId` is that seat on the flight's current airframe. An aircraft change
 * lifts a block the new airframe has no such seat for, and releasing the
 * airframe lifts them all (decision 51), so `seatId` goes null only when the
 * seat itself is removed from the airframe.
 */
export const flightSeatBlocks = pgTable(
  "flight_seat_blocks",
  {
    id: uuid("id").primaryKey(),
    flightInstanceId: uuid("flight_instance_id")
      .notNull()
      .references(() => flightInstances.id, { onDelete: "cascade" }),
    seatId: uuid("seat_id").references(() => seats.id, { onDelete: "set null" }),
    seatLabel: varchar("seat_label", { length: 4 }).notNull(),
    reason: text("reason").notNull(),
    blockedById: uuid("blocked_by_id").references(() => users.id, { onDelete: "set null" }),
    blockedAt: instant("blocked_at").notNull(),
    ...lifecycle,
  },
  (table) => [
    // One block per seat per flight.
    uniqueIndex("flight_seat_blocks_seat_key").on(table.flightInstanceId, table.seatLabel),
    check("flight_seat_blocks_reason_check", sql`btrim(${table.reason}) <> ''`),
  ],
);

/** Bags, meals, lounge passes -- anything sold beyond the seat. */
export const ancillaryServices = pgTable(
  "ancillary_services",
  {
    id: uuid("id").primaryKey(),
    bookingSegmentId: uuid("booking_segment_id")
      .notNull()
      .references(() => bookingSegments.id, { onDelete: "cascade" }),
    passengerId: uuid("passenger_id").references(() => passengers.id, { onDelete: "cascade" }),
    /** "checked_bag", "extra_legroom", "meal", "lounge". */
    kind: varchar("kind", { length: 24 }).notNull(),
    description: text("description").notNull(),
    quantity: integer("quantity").notNull().default(1),
    amount: numeric("amount", { precision: 10, scale: 2 }).notNull().default("0.00"),
    ...lifecycle,
  },
  (table) => [
    index("ancillary_services_segment_idx").on(table.bookingSegmentId),
    index("ancillary_services_passenger_idx").on(table.passengerId),
  ],
);

export const specialServiceRequests = pgTable(
  "special_service_requests",
  {
    id: uuid("id").primaryKey(),
    bookingSegmentId: uuid("booking_segment_id")
      .notNull()
      .references(() => bookingSegments.id, { onDelete: "cascade" }),
    passengerId: uuid("passenger_id")
      .notNull()
      .references(() => passengers.id, { onDelete: "cascade" }),
    code: ssrCodeEnum("code").notNull(),
    /** "requested", "confirmed", "declined". */
    status: varchar("status", { length: 12 }).notNull().default("requested"),
    note: text("note"),
    ...lifecycle,
  },
  (table) => [
    index("ssr_segment_idx").on(table.bookingSegmentId),
    index("ssr_passenger_idx").on(table.passengerId),
    index("ssr_code_idx").on(table.code),
  ],
);
