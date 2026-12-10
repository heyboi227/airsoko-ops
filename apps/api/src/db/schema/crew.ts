import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  pgTable,
  text,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { instant, lifecycle } from "./common.ts";
import { crewRankEnum, crewUnavailabilityKindEnum } from "./enums.ts";
import { airports } from "./network.ts";
import { flightInstances } from "./scheduling.ts";

/**
 * Crew.
 *
 * What is stored here is what nothing else can tell you: who a person is,
 * what they are rated and qualified for, when they cannot work, and which
 * flights they are rostered on. What is *not* stored is anything the flights
 * already decide -- a person's duty status, the duty period an assignment
 * asks of them, the complement a flight needs. Those are derived in
 * `packages/domain/src/crew.ts` every time they are read. See decision 40.
 */

export const crewMembers = pgTable(
  "crew_members",
  {
    id: uuid("id").primaryKey(),
    employeeId: varchar("employee_id", { length: 12 }).notNull(),
    firstName: text("first_name").notNull(),
    lastName: text("last_name").notNull(),
    rank: crewRankEnum("rank").notNull(),
    baseAirportId: uuid("base_airport_id")
      .notNull()
      .references(() => airports.id),
    email: text("email").notNull(),
    phone: text("phone"),
    hiredOn: date("hired_on").notNull(),
    /** ISO 639-1 codes. Cabin crew language cover is a real rostering constraint. */
    languages: varchar("languages", { length: 2 }).array().notNull().default([]),
    active: boolean("active").notNull().default(true),
    ...lifecycle,
  },
  (table) => [
    uniqueIndex("crew_members_employee_id_key").on(table.employeeId),
    index("crew_members_rank_idx").on(table.rank),
    index("crew_members_base_idx").on(table.baseAirportId),
  ],
);

/**
 * Which airframes a pilot may fly, as the licence states it.
 *
 * Held against a rating code -- `aircraft_types.type_rating` -- rather than a
 * type, because one rating covers several types: a pilot endorsed on the A320
 * flies the A319 and the A320neo too. Scenario D turns on this table:
 * rostering a captain onto an airframe they are not rated on is refused with
 * the type and the rating held, not a generic error.
 */
export const crewTypeRatings = pgTable(
  "crew_type_ratings",
  {
    id: uuid("id").primaryKey(),
    crewMemberId: uuid("crew_member_id")
      .notNull()
      .references(() => crewMembers.id, { onDelete: "cascade" }),
    typeRating: varchar("type_rating", { length: 8 }).notNull(),
    issuedOn: date("issued_on").notNull(),
    /** Ratings lapse. A rating that expired yesterday is not a rating. */
    expiresOn: date("expires_on").notNull(),
    ...lifecycle,
  },
  (table) => [
    uniqueIndex("crew_type_ratings_key").on(table.crewMemberId, table.typeRating),
    index("crew_type_ratings_crew_idx").on(table.crewMemberId),
    index("crew_type_ratings_rating_idx").on(table.typeRating),
  ],
);

/** Non-type qualifications: medical, proficiency check, safety training, first aid. */
export const crewQualifications = pgTable(
  "crew_qualifications",
  {
    id: uuid("id").primaryKey(),
    crewMemberId: uuid("crew_member_id")
      .notNull()
      .references(() => crewMembers.id, { onDelete: "cascade" }),
    code: varchar("code", { length: 16 }).notNull(),
    name: text("name").notNull(),
    issuedOn: date("issued_on").notNull(),
    expiresOn: date("expires_on"),
    ...lifecycle,
  },
  (table) => [
    uniqueIndex("crew_qualifications_key").on(table.crewMemberId, table.code),
    index("crew_qualifications_expiry_idx").on(table.expiresOn),
  ],
);

/**
 * A stretch of days someone cannot be rostered: leave, sickness, training.
 *
 * Stored twice over, deliberately. The local dates are what was entered and
 * what a person reads -- "on leave 10 to 14 December" -- and the instants are
 * the same period at the base's midnights, which is what an overlap with a
 * duty period is measured against. The base's zone turns one into the other
 * when the period is recorded; nothing changes either afterwards.
 */
export const crewUnavailability = pgTable(
  "crew_unavailability",
  {
    id: uuid("id").primaryKey(),
    crewMemberId: uuid("crew_member_id")
      .notNull()
      .references(() => crewMembers.id, { onDelete: "cascade" }),
    kind: crewUnavailabilityKindEnum("kind").notNull(),
    startsOn: date("starts_on").notNull(),
    endsOn: date("ends_on").notNull(),
    startsAt: instant("starts_at").notNull(),
    endsAt: instant("ends_at").notNull(),
    note: text("note"),
    ...lifecycle,
  },
  (table) => [
    index("crew_unavailability_crew_idx").on(table.crewMemberId, table.startsAt, table.endsAt),
    check("crew_unavailability_order_check", sql`${table.endsOn} >= ${table.startsOn}`),
  ],
);

/**
 * One person, one position, one flight.
 *
 * The duty this asks of them -- report before departure, release after
 * arrival -- is not a column. It follows the flight's own times, so a delay
 * lengthens it without anything here changing. See decision 40.
 */
export const crewAssignments = pgTable(
  "crew_assignments",
  {
    id: uuid("id").primaryKey(),
    flightInstanceId: uuid("flight_instance_id")
      .notNull()
      .references(() => flightInstances.id, { onDelete: "cascade" }),
    crewMemberId: uuid("crew_member_id")
      .notNull()
      .references(() => crewMembers.id, { onDelete: "cascade" }),
    /** The position filled, which need not equal the person's substantive rank. */
    position: crewRankEnum("position").notNull(),
    notes: text("notes"),
    ...lifecycle,
  },
  (table) => [
    uniqueIndex("crew_assignments_key").on(table.flightInstanceId, table.crewMemberId),
    index("crew_assignments_flight_idx").on(table.flightInstanceId),
    index("crew_assignments_crew_idx").on(table.crewMemberId),
  ],
);
