import { and, asc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  CREW_RANKS,
  crewDisplayName,
  crewSection,
  type CrewDutyPeriod,
  type CrewListItem,
  type CrewProfile,
  type CrewQualification,
  type CrewRank,
  type CrewTypeRating,
  type CrewUnavailability,
  type FlightCrew,
  type RosteredSector,
} from "@airsoko/contracts";
import {
  DEFAULT_POLICY,
  addLocalDays,
  addMinutes,
  complementStanding,
  crewStatusAt,
  dutyPeriods,
  dutyStanding,
  effectiveArrival,
  effectiveDeparture,
  epochMs,
  evaluateCrewStanding,
  heldOn,
  isAugmented,
  openPositions,
  qualificationStanding,
  requiredComplement,
  sectorDuty,
  type CrewFitContext,
  type CrewMemberFacts,
  type CrewOnFlight,
  type RosteredCrewSector,
  type SectorToCrew,
  type UnavailabilityPeriod,
} from "@airsoko/domain";
import { db, type Executor } from "../db/client.ts";
import {
  aircraft,
  aircraftCabins,
  aircraftTypes,
  airports,
  crewAssignments,
  crewMembers,
  crewQualifications,
  crewTypeRatings,
  crewUnavailability,
  flightInstances,
} from "../db/schema/index.ts";

/**
 * Crew, as the routes read it.
 *
 * Every loader here gathers facts; none of them decides anything. The duty a
 * sector asks for, a person's status and a flight's complement are all
 * computed by the kernel from what these return, every time -- which is the
 * point of not storing them (decision 40).
 */

const origin = alias(airports, "crew_origin");
const destination = alias(airports, "crew_destination");
const base = alias(airports, "crew_base");

/** A sector on someone's roster, with what a reader of the roster needs. */
export interface RosterEntry extends RosteredCrewSector {
  assignmentId: string;
  crewMemberId: string;
  serviceDate: string;
  aircraftRegistration: string | null;
}

export interface CrewPerson extends CrewMemberFacts {
  roster: RosterEntry[];
  base: { id: string; iataCode: string; city: string; timeZone: string };
  email: string;
  phone: string | null;
  hiredOn: string;
  languages: string[];
  qualifications: (CrewMemberFacts["qualifications"][number] & { issuedOn: string })[];
  typeRatings: (CrewMemberFacts["typeRatings"][number] & { issuedOn: string })[];
  unavailability: (UnavailabilityPeriod & { note: string | null })[];
}

// --- Sectors -------------------------------------------------------------------

function sectorColumns() {
  return {
    flightId: flightInstances.id,
    flightNumber: flightInstances.flightNumber,
    serviceDate: flightInstances.serviceDate,
    status: flightInstances.status,
    scheduledDeparture: flightInstances.scheduledDeparture,
    estimatedDeparture: flightInstances.estimatedDeparture,
    actualDeparture: flightInstances.actualDeparture,
    scheduledArrival: flightInstances.scheduledArrival,
    estimatedArrival: flightInstances.estimatedArrival,
    actualArrival: flightInstances.actualArrival,
    originIata: origin.iataCode,
    destinationIata: destination.iataCode,
    aircraftId: aircraft.id,
    registration: aircraft.registration,
    typeCode: aircraftTypes.icaoTypeCode,
    typeRating: aircraftTypes.typeRating,
    bodyType: aircraftTypes.bodyType,
    // Summed from the cabins, here as everywhere: capacity is never a column.
    seatCapacity: sql<number>`(
      select coalesce(sum(${aircraftCabins.seatCount}), 0)
      from ${aircraftCabins}
      where ${aircraftCabins.aircraftId} = ${flightInstances.aircraftId}
    )::int`,
  };
}

/** Flights as crew rules read them: times, ends, and the airframe that decides the complement. */
export async function loadSectors(
  where: SQL | undefined,
  executor: Executor = db,
): Promise<SectorToCrew[]> {
  const rows = await executor
    .select(sectorColumns())
    .from(flightInstances)
    .innerJoin(origin, eq(origin.id, flightInstances.originAirportId))
    .innerJoin(destination, eq(destination.id, flightInstances.destinationAirportId))
    .leftJoin(aircraft, eq(aircraft.id, flightInstances.aircraftId))
    .leftJoin(aircraftTypes, eq(aircraftTypes.id, aircraft.aircraftTypeId))
    .where(where);

  return rows.map((row) => ({
    flightId: row.flightId,
    flightNumber: row.flightNumber,
    serviceDate: row.serviceDate,
    status: row.status,
    scheduledDeparture: row.scheduledDeparture,
    estimatedDeparture: row.estimatedDeparture,
    actualDeparture: row.actualDeparture,
    scheduledArrival: row.scheduledArrival,
    estimatedArrival: row.estimatedArrival,
    actualArrival: row.actualArrival,
    originIata: row.originIata,
    destinationIata: row.destinationIata,
    aircraft:
      row.aircraftId && row.registration && row.typeCode && row.typeRating && row.bodyType
        ? {
            id: row.aircraftId,
            registration: row.registration,
            typeCode: row.typeCode,
            typeRating: row.typeRating,
            bodyType: row.bodyType,
            seatCapacity: row.seatCapacity,
          }
        : null,
  }));
}

export async function loadSectorToCrew(
  flightId: string,
  executor: Executor = db,
): Promise<SectorToCrew | null> {
  const [sector] = await loadSectors(eq(flightInstances.id, flightId), executor);
  return sector ?? null;
}

// --- Who is on a flight ------------------------------------------------------------

export interface FlightAssignment extends CrewOnFlight {
  flightId: string;
  employeeId: string;
  firstName: string;
  lastName: string;
  rank: CrewRank;
  baseIata: string;
}

/** Everyone rostered on these flights, flight deck first and by seniority. */
export async function loadCrewOnFlights(
  flightIds: readonly string[],
  executor: Executor = db,
): Promise<Map<string, FlightAssignment[]>> {
  const byFlight = new Map<string, FlightAssignment[]>();
  if (flightIds.length === 0) return byFlight;

  const rows = await executor
    .select({
      assignmentId: crewAssignments.id,
      flightId: crewAssignments.flightInstanceId,
      crewMemberId: crewAssignments.crewMemberId,
      position: crewAssignments.position,
      employeeId: crewMembers.employeeId,
      firstName: crewMembers.firstName,
      lastName: crewMembers.lastName,
      rank: crewMembers.rank,
      baseIata: base.iataCode,
    })
    .from(crewAssignments)
    .innerJoin(crewMembers, eq(crewMembers.id, crewAssignments.crewMemberId))
    .innerJoin(base, eq(base.id, crewMembers.baseAirportId))
    .where(inArray(crewAssignments.flightInstanceId, [...flightIds]))
    .orderBy(asc(crewMembers.lastName), asc(crewMembers.firstName));

  for (const row of rows) {
    const list = byFlight.get(row.flightId) ?? [];
    list.push({ ...row, name: crewDisplayName(row) });
    byFlight.set(row.flightId, list);
  }
  for (const list of byFlight.values()) {
    list.sort((a, b) => CREW_RANKS.indexOf(a.position) - CREW_RANKS.indexOf(b.position));
  }
  return byFlight;
}

export async function loadCrewOnFlight(
  flightId: string,
  executor: Executor = db,
): Promise<FlightAssignment[]> {
  return (await loadCrewOnFlights([flightId], executor)).get(flightId) ?? [];
}

// --- People ---------------------------------------------------------------------------

/**
 * Everything the rules and the screens need about some people, with their
 * roster between two service dates. Five queries however many people are
 * asked about, handed back as a lookup.
 *
 * The roster window is the caller's to choose, and it should reach at least a
 * day either side of whatever is being judged: a duty period chains through
 * any break shorter than the minimum rest, so the sector that makes a duty
 * too long may be on the day before.
 */
export async function loadCrewPeople(
  crewIds: readonly string[] | "all",
  window: { from: string; to: string },
  executor: Executor = db,
): Promise<Map<string, CrewPerson>> {
  const people = new Map<string, CrewPerson>();
  const scope = crewIds === "all" ? undefined : [...crewIds];
  if (scope && scope.length === 0) return people;

  const members = await executor
    .select({
      id: crewMembers.id,
      employeeId: crewMembers.employeeId,
      firstName: crewMembers.firstName,
      lastName: crewMembers.lastName,
      rank: crewMembers.rank,
      active: crewMembers.active,
      email: crewMembers.email,
      phone: crewMembers.phone,
      hiredOn: crewMembers.hiredOn,
      languages: crewMembers.languages,
      baseId: base.id,
      baseIata: base.iataCode,
      baseCity: base.city,
      baseTimeZone: base.timeZone,
    })
    .from(crewMembers)
    .innerJoin(base, eq(base.id, crewMembers.baseAirportId))
    .where(scope ? inArray(crewMembers.id, scope) : undefined);

  if (members.length === 0) return people;
  const ids = members.map((member) => member.id);

  const [ratings, qualifications, absences, roster] = await Promise.all([
    executor
      .select({
        crewMemberId: crewTypeRatings.crewMemberId,
        typeRating: crewTypeRatings.typeRating,
        issuedOn: crewTypeRatings.issuedOn,
        expiresOn: crewTypeRatings.expiresOn,
      })
      .from(crewTypeRatings)
      .where(inArray(crewTypeRatings.crewMemberId, ids))
      .orderBy(asc(crewTypeRatings.typeRating)),
    executor
      .select({
        crewMemberId: crewQualifications.crewMemberId,
        code: crewQualifications.code,
        name: crewQualifications.name,
        issuedOn: crewQualifications.issuedOn,
        expiresOn: crewQualifications.expiresOn,
      })
      .from(crewQualifications)
      .where(inArray(crewQualifications.crewMemberId, ids))
      .orderBy(asc(crewQualifications.code)),
    executor
      .select({
        id: crewUnavailability.id,
        crewMemberId: crewUnavailability.crewMemberId,
        kind: crewUnavailability.kind,
        startsOn: crewUnavailability.startsOn,
        endsOn: crewUnavailability.endsOn,
        startsAt: crewUnavailability.startsAt,
        endsAt: crewUnavailability.endsAt,
        note: crewUnavailability.note,
      })
      .from(crewUnavailability)
      .where(inArray(crewUnavailability.crewMemberId, ids))
      .orderBy(asc(crewUnavailability.startsAt)),
    loadRosters(ids, window, executor),
  ]);

  for (const member of members) {
    people.set(member.id, {
      id: member.id,
      employeeId: member.employeeId,
      firstName: member.firstName,
      lastName: member.lastName,
      rank: member.rank,
      baseIata: member.baseIata,
      active: member.active,
      email: member.email,
      phone: member.phone,
      hiredOn: member.hiredOn,
      languages: member.languages,
      base: {
        id: member.baseId,
        iataCode: member.baseIata,
        city: member.baseCity,
        timeZone: member.baseTimeZone,
      },
      typeRatings: [],
      qualifications: [],
      unavailability: [],
      roster: roster.get(member.id) ?? [],
    });
  }

  for (const rating of ratings) people.get(rating.crewMemberId)?.typeRatings.push(rating);
  for (const item of qualifications) people.get(item.crewMemberId)?.qualifications.push(item);
  for (const absence of absences)
    people.get(absence.crewMemberId)?.unavailability.push(absence);

  return people;
}

/** Sectors on these people's rosters between two service dates, in departure order. */
async function loadRosters(
  crewIds: readonly string[],
  window: { from: string; to: string },
  executor: Executor,
): Promise<Map<string, RosterEntry[]>> {
  const rows = await executor
    .select({
      assignmentId: crewAssignments.id,
      crewMemberId: crewAssignments.crewMemberId,
      position: crewAssignments.position,
      flightId: flightInstances.id,
      flightNumber: flightInstances.flightNumber,
      serviceDate: flightInstances.serviceDate,
      status: flightInstances.status,
      scheduledDeparture: flightInstances.scheduledDeparture,
      estimatedDeparture: flightInstances.estimatedDeparture,
      actualDeparture: flightInstances.actualDeparture,
      scheduledArrival: flightInstances.scheduledArrival,
      estimatedArrival: flightInstances.estimatedArrival,
      actualArrival: flightInstances.actualArrival,
      originIata: origin.iataCode,
      destinationIata: destination.iataCode,
      aircraftRegistration: aircraft.registration,
      bodyType: aircraftTypes.bodyType,
    })
    .from(crewAssignments)
    .innerJoin(flightInstances, eq(flightInstances.id, crewAssignments.flightInstanceId))
    .innerJoin(origin, eq(origin.id, flightInstances.originAirportId))
    .innerJoin(destination, eq(destination.id, flightInstances.destinationAirportId))
    .leftJoin(aircraft, eq(aircraft.id, flightInstances.aircraftId))
    .leftJoin(aircraftTypes, eq(aircraftTypes.id, aircraft.aircraftTypeId))
    .where(
      and(
        inArray(crewAssignments.crewMemberId, [...crewIds]),
        gte(flightInstances.serviceDate, window.from),
        lte(flightInstances.serviceDate, window.to),
      ),
    )
    .orderBy(asc(flightInstances.scheduledDeparture));

  const byPerson = new Map<string, RosterEntry[]>();
  for (const { bodyType, ...row } of rows) {
    const list = byPerson.get(row.crewMemberId) ?? [];
    list.push({
      ...row,
      augmented: isAugmented(bodyType ? { bodyType } : null, DEFAULT_POLICY),
    });
    byPerson.set(row.crewMemberId, list);
  }
  return byPerson;
}

/** The rating codes the fleet is flown on, and the types each covers. */
export async function loadRatingCoverage(
  executor: Executor = db,
): Promise<Map<string, string[]>> {
  const rows = await executor
    .select({ typeRating: aircraftTypes.typeRating, typeCode: aircraftTypes.icaoTypeCode })
    .from(aircraftTypes)
    .orderBy(asc(aircraftTypes.icaoTypeCode));
  const coverage = new Map<string, string[]>();
  for (const row of rows) {
    coverage.set(row.typeRating, [...(coverage.get(row.typeRating) ?? []), row.typeCode]);
  }
  return coverage;
}

/**
 * How far back the rules read a roster to know where someone is.
 *
 * Further than the two days a duty can chain over, because a person is
 * wherever their last sector left them, and a crew can sit at an outstation
 * for days between a long-haul outbound and its return. Read only two days
 * back, that last sector falls outside the window, and the rules conclude the
 * person never left base -- a warning the roster itself contradicts.
 */
export const ROSTER_LOOKBACK_DAYS = 7;

/**
 * The roster the rules read for a sector: back far enough to place the
 * person, forward far enough for a duty to chain into it from either side.
 */
export function windowAround(serviceDate: string) {
  return {
    from: addLocalDays(serviceDate, -ROSTER_LOOKBACK_DAYS),
    to: addLocalDays(serviceDate, 2),
  };
}

// --- Shaping for the wire ------------------------------------------------------------

export function toRosteredSector(entry: RosterEntry): RosteredSector {
  const duty = sectorDuty(entry, DEFAULT_POLICY);
  return {
    assignmentId: entry.assignmentId,
    flightId: entry.flightId,
    flightNumber: entry.flightNumber,
    serviceDate: entry.serviceDate,
    originIata: entry.originIata,
    destinationIata: entry.destinationIata,
    position: entry.position,
    status: entry.status,
    departure: effectiveDeparture(entry),
    arrival: effectiveArrival(entry),
    report: duty.report,
    release: duty.release,
    aircraftRegistration: entry.aircraftRegistration,
  };
}

function typeRatingsOf(
  person: CrewPerson,
  coverage: ReadonlyMap<string, string[]>,
  today: string,
): CrewTypeRating[] {
  return person.typeRatings.map((rating) => ({
    typeRating: rating.typeRating,
    covers: coverage.get(rating.typeRating) ?? [],
    issuedOn: rating.issuedOn,
    expiresOn: rating.expiresOn,
    valid: heldOn(rating.expiresOn, today),
  }));
}

function qualificationsOf(person: CrewPerson, today: string): CrewQualification[] {
  const required = DEFAULT_POLICY.qualifications.required[crewSection(person.rank)];
  return person.qualifications.map((item) => ({
    code: item.code,
    name: item.name,
    issuedOn: item.issuedOn,
    expiresOn: item.expiresOn,
    required: required.includes(item.code),
    ...qualificationStanding(item.expiresOn, today, DEFAULT_POLICY),
  }));
}

/** Required checks lapsed, lapsing soon, or missing altogether. */
function qualificationsNeedingAttention(person: CrewPerson, today: string): number {
  const required = DEFAULT_POLICY.qualifications.required[crewSection(person.rank)];
  return required.filter((code) => {
    const held = person.qualifications.find((item) => item.code === code);
    if (!held) return true;
    return qualificationStanding(held.expiresOn, today, DEFAULT_POLICY).standing !== "valid";
  }).length;
}

export function toListItem(
  person: CrewPerson,
  coverage: ReadonlyMap<string, string[]>,
  now: string,
): CrewListItem {
  const today = now.slice(0, 10);
  const status = crewStatusAt(
    { active: person.active, unavailability: person.unavailability, sectors: person.roster },
    now,
    DEFAULT_POLICY,
  );
  const horizon = epochMs(addMinutes(now, 7 * 24 * 60));
  const ahead = person.roster.filter(
    (entry) =>
      entry.status !== "cancelled" &&
      epochMs(effectiveDeparture(entry)) > epochMs(now) &&
      epochMs(effectiveDeparture(entry)) <= horizon,
  );
  const next = ahead[0];

  return {
    id: person.id,
    employeeId: person.employeeId,
    firstName: person.firstName,
    lastName: person.lastName,
    rank: person.rank,
    section: crewSection(person.rank),
    base: person.base,
    status: status.status,
    statusUntil: status.until,
    typeRatings: typeRatingsOf(person, coverage, today),
    languages: person.languages,
    qualificationsNeedingAttention: qualificationsNeedingAttention(person, today),
    nextSector: next ? toRosteredSector(next) : null,
    upcomingSectors: ahead.length,
    active: person.active,
  };
}

export function toProfile(
  person: CrewPerson,
  coverage: ReadonlyMap<string, string[]>,
  now: string,
): CrewProfile {
  const today = now.slice(0, 10);
  const fortnightAgo = addLocalDays(today, -14);
  const duties: CrewDutyPeriod[] = dutyPeriods(person.roster, DEFAULT_POLICY).map((period) => ({
    report: period.report,
    release: period.release,
    minutes: period.minutes,
    limitMinutes: period.limitMinutes,
    augmented: period.sectors.some((sector) => sector.augmented === true),
    standing: dutyStanding(period.minutes, DEFAULT_POLICY, period.limitMinutes),
    flightNumbers: period.sectors.map((sector) => sector.flightNumber),
  }));
  const unavailability: CrewUnavailability[] = person.unavailability
    .filter((period) => period.endsOn >= fortnightAgo)
    .map((period) => ({
      id: period.id,
      kind: period.kind,
      startsOn: period.startsOn,
      endsOn: period.endsOn,
      startsAt: period.startsAt,
      endsAt: period.endsAt,
      note: period.note,
    }));

  return {
    ...toListItem(person, coverage, now),
    email: person.email,
    phone: person.phone,
    hiredOn: person.hiredOn,
    qualifications: qualificationsOf(person, today),
    unavailability,
    roster: person.roster.map(toRosteredSector),
    duties,
    limits: {
      maxDutyMinutes: DEFAULT_POLICY.duty.maxDutyMinutes,
      augmentedMaxDutyMinutes: DEFAULT_POLICY.duty.augmentedMaxDutyMinutes,
      minimumRestMinutes: DEFAULT_POLICY.duty.minimumRestMinutes,
      disclaimer: DEFAULT_POLICY.disclaimer,
    },
  };
}

// --- A flight's crew -------------------------------------------------------------------

/**
 * Who is on a flight, against what it needs, with each assignment judged again.
 *
 * The judging is the same rule that admitted the assignment, minus the
 * questions only a new assignment asks (is the seat open, may this rank sit
 * in it). A rating that has lapsed since, an absence recorded since, or a
 * delay that has overrun the duty shows here as a finding on the person.
 */
export async function loadFlightCrew(
  sector: SectorToCrew,
  executor: Executor = db,
): Promise<FlightCrew> {
  const assigned = await loadCrewOnFlight(sector.flightId, executor);
  const people = await loadCrewPeople(
    assigned.map((item) => item.crewMemberId),
    windowAround(sector.serviceDate),
    executor,
  );
  const required = sector.aircraft ? requiredComplement(sector.aircraft, DEFAULT_POLICY) : {};
  const standing = complementStanding(required, assigned);
  const duty = sectorDuty(sector, DEFAULT_POLICY);

  return {
    flightId: sector.flightId,
    flightNumber: sector.flightNumber,
    serviceDate: sector.serviceDate,
    status: sector.status,
    aircraft: sector.aircraft,
    complement: standing,
    assigned: assigned.map((item) => {
      const person = people.get(item.crewMemberId);
      return {
        assignmentId: item.assignmentId,
        crewMemberId: item.crewMemberId,
        employeeId: item.employeeId,
        firstName: item.firstName,
        lastName: item.lastName,
        rank: item.rank,
        position: item.position,
        baseIata: item.baseIata,
        findings: person
          ? evaluateCrewStanding(person, item.position, sector, { policy: DEFAULT_POLICY })
              .findings
          : [],
      };
    }),
    openPositions: sector.aircraft ? openPositions(standing) : 0,
    report: duty.report,
    release: duty.release,
    disclaimer: DEFAULT_POLICY.disclaimer,
  };
}

/**
 * The crew on a sector, as an aircraft swap reads them: who sits where, what
 * they are rated on, and the airframe they are rostered against now.
 */
export async function loadCrewFit(
  sector: { flightId: string; serviceDate: string },
  executor: Executor = db,
): Promise<CrewFitContext> {
  const [assigned, current] = await Promise.all([
    loadCrewOnFlight(sector.flightId, executor),
    loadSectorToCrew(sector.flightId, executor),
  ]);
  const ratings =
    assigned.length === 0
      ? []
      : await executor
          .select({
            crewMemberId: crewTypeRatings.crewMemberId,
            typeRating: crewTypeRatings.typeRating,
            expiresOn: crewTypeRatings.expiresOn,
          })
          .from(crewTypeRatings)
          .where(
            inArray(
              crewTypeRatings.crewMemberId,
              assigned.map((item) => item.crewMemberId),
            ),
          );

  return {
    serviceDate: sector.serviceDate,
    current: current?.aircraft ?? null,
    assigned: assigned.map((item) => ({
      crewMemberId: item.crewMemberId,
      firstName: item.firstName,
      lastName: item.lastName,
      rank: item.rank,
      position: item.position,
      typeRatings: ratings.filter((rating) => rating.crewMemberId === item.crewMemberId),
    })),
  };
}

/**
 * Hold a flight, and the people about to change on it, for the rest of the
 * transaction.
 *
 * Two schedulers filling the same captain's seat at once would each see it
 * open and each succeed; two rostering one pilot onto overlapping sectors
 * would each see them free. Locking the rows the evaluation reads makes the
 * second wait for the first and then judge the roster the first one left.
 * Flight before people, always, so two changes never wait on each other.
 */
export async function lockForCrewChange(
  executor: Executor,
  rows: { flightIds?: readonly string[]; crewMemberIds?: readonly string[] },
): Promise<void> {
  const flights = [...new Set(rows.flightIds ?? [])].sort();
  const people = [...new Set(rows.crewMemberIds ?? [])].sort();
  if (flights.length > 0) {
    await executor
      .select({ id: flightInstances.id })
      .from(flightInstances)
      .where(inArray(flightInstances.id, flights))
      .orderBy(asc(flightInstances.id))
      .for("update");
  }
  if (people.length > 0) {
    await executor
      .select({ id: crewMembers.id })
      .from(crewMembers)
      .where(inArray(crewMembers.id, people))
      .orderBy(asc(crewMembers.id))
      .for("update");
  }
}
