-- Crew rostering. See docs/DECISIONS.md, decisions 39 to 43.
--
-- The Phase 0 crew tables were drawn before anything read them, and three of
-- their columns stored what the flights already decide. Phase 5 is the first
-- code to use them, so this is where they are corrected:
--
--   * A type rating is a licence endorsement, not an aircraft type. The A319,
--     A320 and A320neo are three types flown on one rating, so ratings are
--     held against a rating code, and each type says which code flies it.
--   * `crew_members.duty_status` is derived from the roster and the
--     unavailability periods every time it is read. Stored, it was wrong by
--     the first delay of the day.
--   * `crew_assignments.report_at` and `release_at` follow the flight's own
--     times. Stored, a delay overran them silently -- and the overlap rule
--     that read them would have let a delayed crew be rostered twice.
--
-- Availability becomes a table of periods, because "on leave" is a fact about
-- some days and not about the person.
--
-- Hand-written, like 0003 to 0007: drizzle-kit does not manage triggers, and
-- the snapshots it diffs against have not tracked the hand-written migrations.

ALTER TABLE "aircraft_types" ADD COLUMN "type_rating" varchar(8);
--> statement-breakpoint

-- The fleet's own types share ratings the way the real ones do. Anything else
-- an operator has added is, until someone says otherwise, its own rating.
UPDATE "aircraft_types" SET "type_rating" = CASE "icao_type_code"
  WHEN 'A319' THEN 'A320'
  WHEN 'A320' THEN 'A320'
  WHEN 'A20N' THEN 'A320'
  WHEN 'A321' THEN 'A320'
  WHEN 'A21N' THEN 'A320'
  WHEN 'AT75' THEN 'ATR72'
  WHEN 'AT76' THEN 'ATR72'
  WHEN 'A332' THEN 'A330'
  WHEN 'A333' THEN 'A330'
  ELSE "icao_type_code"
END;
--> statement-breakpoint
ALTER TABLE "aircraft_types" ALTER COLUMN "type_rating" SET NOT NULL;
--> statement-breakpoint
CREATE INDEX "aircraft_types_type_rating_idx" ON "aircraft_types" USING btree ("type_rating");
--> statement-breakpoint

-- Nothing wrote crew before this phase, so there are no ratings to carry
-- across; the delete says so rather than assuming it.
DELETE FROM "crew_type_ratings";
--> statement-breakpoint
DROP INDEX IF EXISTS "crew_type_ratings_key";
--> statement-breakpoint
DROP INDEX IF EXISTS "crew_type_ratings_type_idx";
--> statement-breakpoint
ALTER TABLE "crew_type_ratings" DROP CONSTRAINT IF EXISTS "crew_type_ratings_aircraft_type_id_aircraft_types_id_fk";
--> statement-breakpoint
ALTER TABLE "crew_type_ratings" DROP COLUMN "aircraft_type_id";
--> statement-breakpoint
ALTER TABLE "crew_type_ratings" ADD COLUMN "type_rating" varchar(8) NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "crew_type_ratings_key" ON "crew_type_ratings" USING btree ("crew_member_id","type_rating");
--> statement-breakpoint
CREATE INDEX "crew_type_ratings_rating_idx" ON "crew_type_ratings" USING btree ("type_rating");
--> statement-breakpoint

DROP INDEX IF EXISTS "crew_members_duty_status_idx";
--> statement-breakpoint
ALTER TABLE "crew_members" DROP COLUMN "duty_status";
--> statement-breakpoint
DROP TYPE "public"."crew_duty_status";
--> statement-breakpoint

DROP INDEX IF EXISTS "crew_assignments_duty_window_idx";
--> statement-breakpoint
ALTER TABLE "crew_assignments" DROP COLUMN "report_at";
--> statement-breakpoint
ALTER TABLE "crew_assignments" DROP COLUMN "release_at";
--> statement-breakpoint

CREATE TYPE "public"."crew_unavailability_kind" AS ENUM('leave', 'sick', 'training', 'unavailable');
--> statement-breakpoint
CREATE TABLE "crew_unavailability" (
	"id" uuid PRIMARY KEY NOT NULL,
	"crew_member_id" uuid NOT NULL,
	"kind" "crew_unavailability_kind" NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crew_unavailability_order_check" CHECK ("crew_unavailability"."ends_on" >= "crew_unavailability"."starts_on")
);
--> statement-breakpoint
ALTER TABLE "crew_unavailability" ADD CONSTRAINT "crew_unavailability_crew_member_id_crew_members_id_fk" FOREIGN KEY ("crew_member_id") REFERENCES "public"."crew_members"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "crew_unavailability_crew_idx" ON "crew_unavailability" USING btree ("crew_member_id","starts_at","ends_at");
--> statement-breakpoint

-- The two crew tables the application writes join the change log, so a
-- roster changed in the console is recorded and replays elsewhere. Crew
-- members, ratings and qualifications are seeded reference data, written by
-- nothing in the application yet. See decision 32.
CREATE OR REPLACE TRIGGER "record_row_change" AFTER INSERT OR UPDATE OR DELETE ON "crew_assignments" FOR EACH ROW EXECUTE FUNCTION record_row_change();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "record_row_change" AFTER INSERT OR UPDATE OR DELETE ON "crew_unavailability" FOR EACH ROW EXECUTE FUNCTION record_row_change();
