import { describe, expect, it } from "vitest";
import {
  DEFAULT_POLICY,
  addLocalDays,
  complementStanding,
  evaluateCrewStanding,
  requiredComplement,
  type RosteredCrewSector,
} from "@airsoko/domain";
import { resolveStations } from "./reference/index.ts";
import { CREW_CASES } from "./reference/crew.ts";
import { assignRotations, buildFlights, buildRoutes, buildSchedules } from "./generate.ts";
import { unserviceableRegistrations } from "./maintenance-plan.ts";
import {
  ROSTER_DAYS_AFTER,
  ROSTER_DAYS_BEFORE,
  buildCrewPool,
  buildCrewRoster,
  buildPairings,
  toSeedSectors,
  type SeedCrewMember,
  type SeedSector,
} from "./crew-roster.ts";

/**
 * The seeded crew room and roster, judged by the rules the application uses.
 *
 * Two operating days: one in the summer season and one in winter, so the
 * assertions are about the builder rather than one timetable.
 */
const CASES = [
  { referenceDate: "2026-09-05", now: "2026-09-05T12:00:00.000Z" },
  { referenceDate: "2026-12-06", now: "2026-12-06T09:30:00.000Z" },
];

const stations = resolveStations();
const timeZones = new Map(stations.map((station) => [station.iataCode, station.timeZone]));
const timeZoneOf = (iata: string) => timeZones.get(iata) ?? "Europe/Belgrade";

function build(referenceDate: string, now: string) {
  const routes = buildRoutes(stations);
  const flights = buildFlights(
    buildSchedules(routes, stations, referenceDate),
    stations,
    referenceDate,
    now,
  );
  assignRotations(flights, now, unserviceableRegistrations(referenceDate, now));
  const sectors = toSeedSectors(flights);
  const pool = buildCrewPool(referenceDate, timeZoneOf);
  const roster = buildCrewRoster(pool, sectors, { referenceDate, now });
  return { sectors, pool, roster };
}

/** Each person's roster as the rules read it: every sector they were given, in position. */
function rostersOf(
  pool: readonly SeedCrewMember[],
  sectors: readonly SeedSector[],
  assignments: readonly {
    flightId: string;
    crewMemberId: string;
    position: RosteredCrewSector["position"];
  }[],
) {
  const byFlight = new Map(sectors.map((sector) => [sector.flightId, sector]));
  const rosters = new Map<string, RosteredCrewSector[]>(pool.map((member) => [member.id, []]));
  for (const assignment of assignments) {
    const sector = byFlight.get(assignment.flightId);
    if (!sector) throw new Error(`Assignment to unknown flight ${assignment.flightId}`);
    rosters.get(assignment.crewMemberId)?.push({ ...sector, position: assignment.position });
  }
  return rosters;
}

describe.each(CASES)("the seeded crew for $referenceDate", ({ referenceDate, now }) => {
  const { sectors, pool, roster } = build(referenceDate, now);
  const byFlight = new Map(sectors.map((sector) => [sector.flightId, sector]));
  const byPerson = new Map(pool.map((member) => [member.id, member]));
  const rosters = rostersOf(pool, sectors, roster.assignments);

  it("is the same crew room and roster every time", () => {
    const again = build(referenceDate, now);
    expect(again.pool).toEqual(pool);
    expect(again.roster).toEqual(roster);
  });

  it("gives every person a distinct number, name and address", () => {
    const count = pool.length;
    expect(new Set(pool.map((member) => member.employeeId)).size).toBe(count);
    expect(new Set(pool.map((member) => `${member.firstName} ${member.lastName}`)).size).toBe(
      count,
    );
    expect(new Set(pool.map((member) => member.email)).size).toBe(count);
    for (const member of pool) {
      expect(member.email).toMatch(/^[a-z]+\.[a-z]+@crew\.airsoko\.example$/);
    }
  });

  it("rates every pilot on something, and no cabin crew on anything", () => {
    for (const member of pool) {
      const cockpit = ["captain", "first_officer", "relief_pilot"].includes(member.rank);
      expect(member.typeRatings.length > 0).toBe(cockpit);
    }
  });

  it("places the cases the crew pages exist to show", () => {
    const find = (employeeId: string) =>
      pool.find((member) => member.employeeId === employeeId) as SeedCrewMember;

    const lapsed = find(CREW_CASES.lapsedRating.employeeId);
    expect(lapsed.typeRatings.find((rating) => rating.typeRating === "A320")?.expiresOn).toBe(
      addLocalDays(referenceDate, -CREW_CASES.lapsedRating.expiredDaysAgo),
    );

    const check = find(CREW_CASES.lapsedCheck.employeeId);
    expect(check.rank).toBe("first_officer");
    expect(check.qualifications.find((item) => item.code === "LPC")?.expiresOn).toBe(
      addLocalDays(referenceDate, -CREW_CASES.lapsedCheck.expiredDaysAgo),
    );

    expect(find(CREW_CASES.expiringCheck.employeeId).rank).toBe("purser");
    expect(find(CREW_CASES.lapsedCabinCheck.employeeId).rank).toBe("cabin_crew");

    // Somebody flies the turboprop only: Scenario D's captain without the rating.
    expect(
      pool.some(
        (member) =>
          member.rank === "captain" &&
          member.typeRatings.length === 1 &&
          member.typeRatings[0]?.typeRating === "ATR72",
      ),
    ).toBe(true);
  });

  it("cuts no duty longer than the limit it is held to", () => {
    const from = addLocalDays(referenceDate, -ROSTER_DAYS_BEFORE);
    const to = addLocalDays(referenceDate, ROSTER_DAYS_AFTER);
    const pairings = buildPairings(
      sectors.filter((sector) => sector.serviceDate >= from && sector.serviceDate <= to),
    );
    const over = pairings
      .filter(
        (pairing) =>
          pairing.minutes >
          (pairing.sectors.some((sector) => sector.augmented)
            ? DEFAULT_POLICY.duty.augmentedMaxDutyMinutes
            : DEFAULT_POLICY.duty.maxDutyMinutes),
      )
      .map((pairing) => `${pairing.key} ${pairing.minutes}`);
    expect(over).toEqual([]);
  });

  it("crews the published window, short only where it means to be", () => {
    expect(roster.deliberate).toHaveLength(3);
    // A handful of seats the pool cannot reach on a heavy summer day is a
    // real rostering outcome; more than one in a hundred is a pool too small.
    expect(roster.filled).toBeGreaterThanOrEqual(
      Math.floor((roster.required - roster.deliberate.length) * 0.99),
    );
  });

  it("never seats more people in a position than the airframe needs", () => {
    const onFlight = new Map<string, { position: RosteredCrewSector["position"] }[]>();
    for (const assignment of roster.assignments) {
      onFlight.set(assignment.flightId, [
        ...(onFlight.get(assignment.flightId) ?? []),
        { position: assignment.position },
      ]);
    }
    const overfull = [...onFlight.entries()].flatMap(([flightId, crew]) => {
      const sector = byFlight.get(flightId);
      if (!sector?.aircraft) return [`${flightId} has crew and no aircraft`];
      return complementStanding(requiredComplement(sector.aircraft, DEFAULT_POLICY), crew)
        .filter((line) => line.assigned > line.required)
        .map((line) => `${sector.flightNumber} ${sector.serviceDate} ${line.position}`);
    });
    expect(overfull).toEqual([]);
  });

  it("puts nobody anywhere the crew rules would refuse", () => {
    const refused: string[] = [];
    const warned = new Set<string>();

    for (const assignment of roster.assignments) {
      const member = byPerson.get(assignment.crewMemberId) as SeedCrewMember;
      const sector = byFlight.get(assignment.flightId) as SeedSector;
      const evaluation = evaluateCrewStanding(
        {
          ...member,
          active: true,
          roster: rosters.get(member.id) ?? [],
        },
        assignment.position,
        {
          ...sector,
          aircraft: sector.aircraft
            ? { ...sector.aircraft, id: `aircraft:${sector.aircraft.registration}` }
            : null,
        },
        { policy: DEFAULT_POLICY },
      );
      for (const finding of evaluation.findings) {
        if (finding.severity === "blocking") {
          refused.push(
            `${sector.flightNumber} ${sector.serviceDate} ${member.employeeId}: ${finding.title}`,
          );
        } else {
          warned.add(finding.code);
        }
      }
    }

    expect(refused).toEqual([]);
    // The only things the rules may say are about crews placed from base,
    // which positioning -- not modelled -- would explain. Never a duty over
    // the limit, an absence, a lapsed check or a missing rating.
    for (const code of warned) {
      expect(["CREW_BASE_MISMATCH", "CREW_POSITIONING_REQUIRED"]).toContain(code);
    }
  });
});
