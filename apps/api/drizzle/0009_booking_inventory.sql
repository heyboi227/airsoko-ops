-- Booking inventory. See docs/DECISIONS.md, decision 50.
--
-- The Phase 0 booking tables were drawn before anything counted a seat, and
-- they kept the same facts in more than one place:
--
--   * A booking, each of its segments and each seat assignment had a status
--     of its own. A booking could read "checked in" while its passengers had
--     not, or "cancelled" while its seats were still sold. Check-in now lives
--     on the coupon alone, and a booking's status is read off its coupons,
--     its segments and their flights.
--   * Disruption was stamped on the booking, though it is a flight that
--     changes. It now lives on the segment on that flight.
--   * The seat assignment's status was the seat map's vocabulary, so a
--     passenger could be "available" and a seat could be "standby". The
--     assignment becomes the coupon -- one passenger on one segment, which is
--     what the inventory counts -- with a status of its own. What a seat is
--     doing on the map is derived on every read, and has no type.
--
-- Also new: a passenger's ticket number, their type as a type rather than
-- free text (a lap infant takes no seat, so the inventory has to be able to
-- rely on it), and seats blocked by hand on one flight.
--
-- Nothing has written a booking before this phase, so the statements that
-- carry data across move none in practice. They are written out anyway, so
-- that what each old value means now is said here rather than assumed.
--
-- None of these tables is recorded (decision 32): nothing in the application
-- writes them yet. They join the change log when bookings are recorded.
--
-- Hand-written, like 0003 to 0008: the snapshots drizzle-kit diffs against
-- stop at 0006, so it would emit the hand-written migrations again.

CREATE TYPE "public"."coupon_status" AS ENUM('held', 'confirmed', 'checked_in', 'standby', 'cancelled');
--> statement-breakpoint
CREATE TYPE "public"."passenger_type" AS ENUM('adult', 'child', 'infant');
--> statement-breakpoint

-- Passengers. A value the new type does not have stops the migration rather
-- than being guessed at.
ALTER TABLE "passengers" ALTER COLUMN "passenger_type" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "passengers" ALTER COLUMN "passenger_type" SET DATA TYPE "public"."passenger_type" USING "passenger_type"::text::"public"."passenger_type";
--> statement-breakpoint
ALTER TABLE "passengers" ALTER COLUMN "passenger_type" SET DEFAULT 'adult';
--> statement-breakpoint
ALTER TABLE "passengers" ADD COLUMN "ticket_number" varchar(13);
--> statement-breakpoint
ALTER TABLE "passengers" ADD CONSTRAINT "passengers_ticket_number_check" CHECK ("passengers"."ticket_number" ~ '^[0-9]{13}$');
--> statement-breakpoint
CREATE UNIQUE INDEX "passengers_ticket_number_key" ON "passengers" USING btree ("ticket_number");
--> statement-breakpoint

-- Disruption moves to the segment. Which of a booking's segments a disruption
-- stamped on the booking was about is not recorded, so it goes to each.
ALTER TABLE "booking_segments" ADD COLUMN "disrupted_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "booking_segments" ADD COLUMN "disruption_note" text;
--> statement-breakpoint
UPDATE "booking_segments" AS "segment"
SET "disrupted_at" = "booking"."disrupted_at", "disruption_note" = "booking"."disruption_note"
FROM "bookings" AS "booking"
WHERE "booking"."id" = "segment"."booking_id" AND "booking"."disrupted_at" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "booking_segments" ADD CONSTRAINT "booking_segments_disruption_check" CHECK ("booking_segments"."disruption_note" IS NULL OR "booking_segments"."disrupted_at" IS NOT NULL);
--> statement-breakpoint

-- The seat assignment is the coupon.
ALTER TABLE "seat_assignments" RENAME TO "coupons";
--> statement-breakpoint
ALTER TABLE "coupons" RENAME CONSTRAINT "seat_assignments_pkey" TO "coupons_pkey";
--> statement-breakpoint
ALTER TABLE "coupons" RENAME CONSTRAINT "seat_assignments_passenger_id_passengers_id_fk" TO "coupons_passenger_id_passengers_id_fk";
--> statement-breakpoint
ALTER TABLE "coupons" RENAME CONSTRAINT "seat_assignments_flight_instance_id_flight_instances_id_fk" TO "coupons_flight_instance_id_flight_instances_id_fk";
--> statement-breakpoint
ALTER TABLE "coupons" RENAME CONSTRAINT "seat_assignments_seat_id_seats_id_fk" TO "coupons_seat_id_seats_id_fk";
--> statement-breakpoint
ALTER INDEX "seat_assignments_passenger_key" RENAME TO "coupons_passenger_key";
--> statement-breakpoint
ALTER INDEX "seat_assignments_seat_key" RENAME TO "coupons_seat_key";
--> statement-breakpoint
ALTER INDEX "seat_assignments_flight_idx" RENAME TO "coupons_flight_idx";
--> statement-breakpoint

-- Its status, read from the three that are going: cancelled anywhere above it
-- is cancelled; checked in and standby were the passenger's own; a booking or
-- segment still held is held; anything else on a live booking is confirmed.
-- The seat states ("available", "blocked", "unserviceable") said nothing about
-- the passenger, so they read as whatever the booking says.
ALTER TABLE "coupons" ADD COLUMN "coupon_status" "public"."coupon_status";
--> statement-breakpoint
UPDATE "coupons"
SET "coupon_status" = (CASE
  WHEN "booking"."status" = 'cancelled' OR "segment"."status" = 'cancelled' THEN 'cancelled'
  WHEN "coupons"."status" = 'checked_in' THEN 'checked_in'
  WHEN "coupons"."status" = 'standby' THEN 'standby'
  WHEN "booking"."status" = 'held' OR "segment"."status" = 'held' THEN 'held'
  ELSE 'confirmed'
END)::"public"."coupon_status"
FROM "booking_segments" AS "segment", "bookings" AS "booking"
WHERE "segment"."id" = "coupons"."booking_segment_id" AND "booking"."id" = "segment"."booking_id";
--> statement-breakpoint
ALTER TABLE "coupons" DROP COLUMN "status";
--> statement-breakpoint
ALTER TABLE "coupons" RENAME COLUMN "coupon_status" TO "status";
--> statement-breakpoint
ALTER TABLE "coupons" ALTER COLUMN "status" SET NOT NULL;
--> statement-breakpoint
DROP TYPE "public"."seat_status";
--> statement-breakpoint

-- The statuses and the disruption stamp that are now read, not stored.
DROP INDEX IF EXISTS "bookings_status_idx";
--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "status";
--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "disrupted_at";
--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "disruption_note";
--> statement-breakpoint
ALTER TABLE "booking_segments" DROP COLUMN "status";
--> statement-breakpoint
DROP TYPE "public"."booking_status";
--> statement-breakpoint

-- Check-in is the status and its time together, and only a passenger who
-- holds inventory holds a seat. The updates make the old rows say so before
-- the constraints are added.
UPDATE "coupons"
SET "checked_in_at" = CASE WHEN "status" = 'checked_in' THEN coalesce("checked_in_at", "updated_at") END;
--> statement-breakpoint
UPDATE "coupons" SET "seat_id" = NULL, "seat_label" = NULL WHERE "status" IN ('standby', 'cancelled');
--> statement-breakpoint
UPDATE "coupons" SET "seat_label" = "seat"."label"
FROM "seats" AS "seat"
WHERE "seat"."id" = "coupons"."seat_id" AND "coupons"."seat_label" IS NULL;
--> statement-breakpoint
ALTER TABLE "coupons" ADD CONSTRAINT "coupons_checked_in_check" CHECK (("coupons"."status" = 'checked_in') = ("coupons"."checked_in_at" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "coupons" ADD CONSTRAINT "coupons_seat_held_check" CHECK ("coupons"."status" NOT IN ('standby', 'cancelled') OR ("coupons"."seat_id" IS NULL AND "coupons"."seat_label" IS NULL));
--> statement-breakpoint
ALTER TABLE "coupons" ADD CONSTRAINT "coupons_seat_label_check" CHECK ("coupons"."seat_id" IS NULL OR "coupons"."seat_label" IS NOT NULL);
--> statement-breakpoint

-- One seat label, one passenger, per flight: the label is what a passenger
-- keeps through an aircraft change, so two of them must never share one.
CREATE UNIQUE INDEX "coupons_seat_label_key" ON "coupons" USING btree ("flight_instance_id","seat_label") WHERE "coupons"."seat_label" IS NOT NULL;
--> statement-breakpoint

-- A coupon's flight is its segment's flight. The reference to the segment
-- carries the flight too, so the database refuses a coupon on any other, and
-- a segment moved to another flight takes its coupons with it.
CREATE UNIQUE INDEX "booking_segments_flight_key" ON "booking_segments" USING btree ("id","flight_instance_id");
--> statement-breakpoint
ALTER TABLE "coupons" DROP CONSTRAINT "seat_assignments_booking_segment_id_booking_segments_id_fk";
--> statement-breakpoint
ALTER TABLE "coupons" ADD CONSTRAINT "coupons_segment_flight_fk" FOREIGN KEY ("booking_segment_id","flight_instance_id") REFERENCES "public"."booking_segments"("id","flight_instance_id") ON DELETE cascade ON UPDATE cascade;
--> statement-breakpoint

-- Seats blocked by hand on one flight. An airframe's broken seats are already
-- `seats.is_serviceable`; this is the flight's own: a seat kept free for crew
-- rest, a deportee and escort, or a fault found on the day.
CREATE TABLE "flight_seat_blocks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"flight_instance_id" uuid NOT NULL,
	"seat_id" uuid,
	"seat_label" varchar(4) NOT NULL,
	"reason" text NOT NULL,
	"blocked_by_id" uuid,
	"blocked_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "flight_seat_blocks_reason_check" CHECK (btrim("flight_seat_blocks"."reason") <> '')
);
--> statement-breakpoint
ALTER TABLE "flight_seat_blocks" ADD CONSTRAINT "flight_seat_blocks_flight_instance_id_flight_instances_id_fk" FOREIGN KEY ("flight_instance_id") REFERENCES "public"."flight_instances"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "flight_seat_blocks" ADD CONSTRAINT "flight_seat_blocks_seat_id_seats_id_fk" FOREIGN KEY ("seat_id") REFERENCES "public"."seats"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "flight_seat_blocks" ADD CONSTRAINT "flight_seat_blocks_blocked_by_id_users_id_fk" FOREIGN KEY ("blocked_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "flight_seat_blocks_seat_key" ON "flight_seat_blocks" USING btree ("flight_instance_id","seat_label");
