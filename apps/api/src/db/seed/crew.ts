import { and, eq, gte, inArray, lte, notInArray, sql } from "drizzle-orm";
import { db } from "../client.ts";
import {
  crewAssignments,
  crewMembers,
  crewQualifications,
  crewTypeRatings,
  crewUnavailability,
  flightInstances,
} from "../schema/index.ts";
import { airportId } from "../ids.ts";
import { ownEveryColumn } from "./upsert.ts";
import type { GeneratedFlight } from "./generate.ts";
import {
  buildCrewPool,
  buildCrewRoster,
  toSeedSectors,
  type RosterResult,
} from "./crew-roster.ts";

/**
 * Writes the crew room and the roster that `crew-roster.ts` builds. The two are
 * apart so the builder can be tested without a database; see there.
 *
 * Each step below says which rows the seed owns. What someone entered through
 * the application is replayed from `seed/recorded/` after this (decision 32).
 */

const SEED_EPOCH = "2026-01-01T00:00:00.000Z";

function chunk<T>(items: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size));
  }
  return batches;
}

export async function seedCrew(
  flights: readonly GeneratedFlight[],
  referenceDate: string,
  now: string,
  timeZoneOf: (iata: string) => string,
): Promise<{
  people: number;
  absences: number;
  roster: RosterResult;
  window: { from: string; to: string };
}> {
  const pool = buildCrewPool(referenceDate, timeZoneOf);
  const roster = buildCrewRoster(pool, toSeedSectors(flights), { referenceDate, now });
  const ids = pool.map((member) => member.id);

  // People this seed used to generate and no longer does. A recorded entry
  // never makes a person -- there is no screen for it -- so the marker is
  // only a guard against a future one.
  await db
    .delete(crewMembers)
    .where(and(eq(crewMembers.createdAt, SEED_EPOCH), notInArray(crewMembers.id, ids)));

  await db
    .insert(crewMembers)
    .values(
      pool.map((member) => ({
        id: member.id,
        employeeId: member.employeeId,
        firstName: member.firstName,
        lastName: member.lastName,
        rank: member.rank,
        baseAirportId: airportId(member.baseIata),
        email: member.email,
        phone: member.phone,
        hiredOn: member.hiredOn,
        languages: member.languages,
        active: true,
        createdAt: SEED_EPOCH,
        updatedAt: SEED_EPOCH,
      })),
    )
    .onConflictDoUpdate({
      target: crewMembers.id,
      set: ownEveryColumn(crewMembers, SEED_EPOCH),
    });

  // What a person holds is a set the seed owns outright: replaced, so a
  // rating or a check dropped from the fixtures is dropped from the table.
  await db.delete(crewTypeRatings).where(inArray(crewTypeRatings.crewMemberId, ids));
  await db.delete(crewQualifications).where(inArray(crewQualifications.crewMemberId, ids));

  const ratingRows = pool.flatMap((member) =>
    member.typeRatings.map((rating) => ({
      ...rating,
      crewMemberId: member.id,
      createdAt: SEED_EPOCH,
      updatedAt: SEED_EPOCH,
    })),
  );
  for (const batch of chunk(ratingRows, 500)) {
    await db.insert(crewTypeRatings).values(batch);
  }

  const qualificationRows = pool.flatMap((member) =>
    member.qualifications.map((item) => ({
      ...item,
      crewMemberId: member.id,
      createdAt: SEED_EPOCH,
      updatedAt: SEED_EPOCH,
    })),
  );
  for (const batch of chunk(qualificationRows, 500)) {
    await db.insert(crewQualifications).values(batch);
  }

  // Absences are recorded through the application too, so only the seed's
  // own are replaced; a scheduler's are replayed from seed/recorded after.
  const absenceRows = pool.flatMap((member) =>
    member.unavailability.map((period) => ({
      ...period,
      crewMemberId: member.id,
      createdAt: SEED_EPOCH,
      updatedAt: SEED_EPOCH,
    })),
  );
  await db.delete(crewUnavailability).where(
    and(
      eq(crewUnavailability.createdAt, SEED_EPOCH),
      notInArray(
        crewUnavailability.id,
        absenceRows.map((row) => row.id),
      ),
    ),
  );
  if (absenceRows.length > 0) {
    await db
      .insert(crewUnavailability)
      .values(absenceRows)
      .onConflictDoUpdate({
        target: crewUnavailability.id,
        set: ownEveryColumn(crewUnavailability, SEED_EPOCH),
      });
  }

  // The roster: the seed's own assignments across the flight window are
  // replaced. An assignment someone made through the application is replayed
  // after the fixtures; one for the same person on the same flight as the
  // seed's is the scheduler's, and takes the seat.
  const window = {
    from: flights[0]?.serviceDate ?? referenceDate,
    to: flights.at(-1)?.serviceDate ?? referenceDate,
  };
  const windowFlights = db
    .select({ id: flightInstances.id })
    .from(flightInstances)
    .where(
      and(
        gte(flightInstances.serviceDate, window.from),
        lte(flightInstances.serviceDate, window.to),
      ),
    );
  const assignmentIds = roster.assignments.map((row) => row.id);
  await db
    .delete(crewAssignments)
    .where(
      and(
        eq(crewAssignments.createdAt, SEED_EPOCH),
        inArray(crewAssignments.flightInstanceId, windowFlights),
        ...(assignmentIds.length > 0 ? [notInArray(crewAssignments.id, assignmentIds)] : []),
      ),
    );

  for (const batch of chunk(roster.assignments, 500)) {
    // A pair the seed rosters may already be held by a row of another id --
    // one the acceptance suite made without recording, say. The seed's wins.
    // Ids are derived from the pair, so "another id" is "not one of these".
    await db.delete(crewAssignments).where(
      and(
        sql`(${crewAssignments.flightInstanceId}, ${crewAssignments.crewMemberId}) in (${sql.join(
          batch.map((row) => sql`(${row.flightId}::uuid, ${row.crewMemberId}::uuid)`),
          sql`, `,
        )})`,
        notInArray(
          crewAssignments.id,
          batch.map((row) => row.id),
        ),
      ),
    );
    await db
      .insert(crewAssignments)
      .values(
        batch.map((row) => ({
          id: row.id,
          flightInstanceId: row.flightId,
          crewMemberId: row.crewMemberId,
          position: row.position,
          notes: null,
          createdAt: SEED_EPOCH,
          updatedAt: SEED_EPOCH,
        })),
      )
      .onConflictDoUpdate({
        target: crewAssignments.id,
        set: ownEveryColumn(crewAssignments, SEED_EPOCH),
      });
  }

  return {
    people: pool.length,
    absences: absenceRows.length,
    roster,
    window,
  };
}
