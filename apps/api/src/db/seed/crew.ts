import { createHash } from "node:crypto";
import { and, eq, gte, inArray, lte, notInArray, sql } from "drizzle-orm";
import {
  CREW_RANKS,
  crewSection,
  type AircraftBodyType,
  type CrewRank,
  type CrewUnavailabilityKind,
  type FlightStatus,
} from "@airsoko/contracts";
import {
  DEFAULT_POLICY,
  addLocalDays,
  canFillPosition,
  epochMs,
  heldOn,
  intervalsOverlap,
  isAugmented,
  minutesBetween,
  requiredComplement,
  sectorDuty,
  unavailabilityInstants,
  zonedTimeToInstant,
  type CrewComplement,
  type OperationalPolicy,
} from "@airsoko/domain";
import { db } from "../client.ts";
import {
  crewAssignments,
  crewMembers,
  crewQualifications,
  crewTypeRatings,
  crewUnavailability,
  flightInstances,
} from "../schema/index.ts";
import { airportId, seededId } from "../ids.ts";
import { ownEveryColumn } from "./upsert.ts";
import type { GeneratedFlight } from "./generate.ts";
import { SEED_AIRCRAFT, SEED_AIRCRAFT_TYPES } from "./reference/fleet.ts";
import {
  CREW_ABSENCES,
  CREW_CASES,
  CREW_GROUPS,
  DAY_OFF_SHARE,
  DRAWN_ABSENCE_SHARE,
  EXTRA_LANGUAGES,
  GIVEN_NAMES,
  QUALIFICATIONS,
  SURNAMES,
  TYPE_RATING_VALIDITY_MONTHS,
} from "./reference/crew.ts";

/**
 * Crew: the people, and the roster the seed publishes for them.
 *
 * The roster is built the way a crew planner builds one. Each airframe's day
 * is cut into duties at the bases, short enough to stay inside the duty limit
 * with a margin; the people for each duty are then chosen from those who are
 * where it starts, rested, rated, current, not away and not on a day off.
 * Nobody is placed anywhere the crew rules would refuse -- the roster test runs
 * every assignment back through them -- because the rules that refuse an
 * assignment apply to the seed's assignments too.
 *
 * Five days are published: two flown, today, and two ahead. The days beyond
 * are left for the scheduler, which is also what gives the acceptance suite
 * flights to roster onto without disturbing anyone.
 */

const SEED_EPOCH = "2026-01-01T00:00:00.000Z";
/** Hire dates are drawn back from a fixed day, so a person's service does not move daily. */
const HIRE_ANCHOR = "2026-01-01";
const HUBS: ReadonlySet<string> = new Set(["BEG", "INI"]);

/** The published roster, in days either side of the reference date. */
export const ROSTER_DAYS_BEFORE = 2;
export const ROSTER_DAYS_AFTER = 2;

// --- Hashing -------------------------------------------------------------------

function unit(key: string): number {
  return createHash("sha256").update(key).digest().readUInt32BE(0) / 0x1_0000_0000;
}

function pick(key: string, min: number, max: number): number {
  return min + Math.floor(unit(key) * (max - min + 1));
}

function choose<T>(key: string, options: readonly T[]): T {
  const option = options[Math.floor(unit(key) * options.length)];
  if (option === undefined) throw new Error(`Nothing to choose from for ${key}.`);
  return option;
}

function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1 + months, d)).toISOString().slice(0, 10);
}

const TRANSLITERATION: Readonly<Record<string, string>> = {
  č: "c",
  ć: "c",
  š: "s",
  ž: "z",
  đ: "dj",
};

function ascii(name: string): string {
  return [...name.toLowerCase()].map((letter) => TRANSLITERATION[letter] ?? letter).join("");
}

// --- The pool ----------------------------------------------------------------------

export interface SeedTypeRating {
  id: string;
  typeRating: string;
  issuedOn: string;
  expiresOn: string;
}

export interface SeedQualification {
  id: string;
  code: string;
  name: string;
  issuedOn: string;
  expiresOn: string | null;
}

export interface SeedAbsence {
  id: string;
  kind: CrewUnavailabilityKind;
  startsOn: string;
  endsOn: string;
  startsAt: string;
  endsAt: string;
  note: string | null;
}

export interface SeedCrewMember {
  id: string;
  employeeId: string;
  firstName: string;
  lastName: string;
  rank: CrewRank;
  baseIata: string;
  email: string;
  phone: string;
  hiredOn: string;
  languages: string[];
  typeRatings: SeedTypeRating[];
  qualifications: SeedQualification[];
  unavailability: SeedAbsence[];
}

/** Years of service a rank is drawn from: nobody makes captain in their first year. */
const SERVICE_YEARS: Readonly<Record<CrewRank, [number, number]>> = {
  captain: [8, 26],
  first_officer: [1, 12],
  relief_pilot: [1, 6],
  purser: [6, 22],
  senior_cabin_crew: [3, 15],
  cabin_crew: [0, 9],
};

/**
 * Everyone, with what they hold and when they are away. Pure: the same
 * reference date gives the same people, byte for byte.
 */
export function buildCrewPool(
  referenceDate: string,
  timeZoneOf: (iata: string) => string,
): SeedCrewMember[] {
  const taken = new Set<string>();
  const people: SeedCrewMember[] = [];
  const fixedAbsences = new Map<string, (typeof CREW_ABSENCES)[number][]>();
  for (const absence of CREW_ABSENCES) {
    fixedAbsences.set(absence.employeeId, [
      ...(fixedAbsences.get(absence.employeeId) ?? []),
      absence,
    ]);
  }

  for (const group of CREW_GROUPS) {
    for (let index = 0; index < group.count; index += 1) {
      const employeeId = `SO-${group.firstNumber + index}`;
      const key = `${group.key}:${employeeId}`;
      const section = crewSection(group.rank);

      // A full name is not repeated: two people called the same thing on one
      // roster is the sort of thing a real crew room works around, and the
      // demo has no reason to.
      const women = unit(`gender:${key}`) < group.womenShare;
      const draw = (attempt: number) => ({
        firstName: choose(
          `given:${key}:${attempt}`,
          women ? GIVEN_NAMES.women : GIVEN_NAMES.men,
        ),
        lastName: choose(`surname:${key}:${attempt}`, SURNAMES),
      });
      let attempt = 0;
      let drawn = draw(attempt);
      while (taken.has(`${drawn.firstName} ${drawn.lastName}`)) {
        attempt += 1;
        drawn = draw(attempt);
      }
      const { firstName, lastName } = drawn;
      taken.add(`${firstName} ${lastName}`);

      const [fewest, most] = SERVICE_YEARS[group.rank];
      const hiredOn = addLocalDays(
        HIRE_ANCHOR,
        -pick(`hired:${key}`, fewest * 365 + 60, most * 365),
      );

      const languages = ["sr", "en"];
      if (section === "cabin" || unit(`lang:${key}`) < 0.15) {
        for (const slot of [0, 1]) {
          if (unit(`lang:${slot}:${key}`) < (slot === 0 ? 0.6 : 0.2)) {
            const extra = choose(`langpick:${slot}:${key}`, EXTRA_LANGUAGES);
            if (!languages.includes(extra)) languages.push(extra);
          }
        }
      }

      const typeRatings = group.typeRatings.map((typeRating) => {
        const lapsed =
          CREW_CASES.lapsedRating.employeeId === employeeId &&
          CREW_CASES.lapsedRating.typeRating === typeRating;
        const expiresOn = lapsed
          ? addLocalDays(referenceDate, -CREW_CASES.lapsedRating.expiredDaysAgo)
          : addLocalDays(referenceDate, pick(`rating:${key}:${typeRating}`, 20, 360));
        return {
          id: seededId("crew_type_rating", `${employeeId}:${typeRating}`),
          typeRating,
          issuedOn: addMonths(expiresOn, -TYPE_RATING_VALIDITY_MONTHS),
          expiresOn,
        };
      });

      const qualifications = QUALIFICATIONS[section].map((definition) => {
        const code = definition.code;
        let expiresOn: string | null = null;
        if (definition.validityMonths !== null) {
          if (
            CREW_CASES.lapsedCheck.employeeId === employeeId &&
            CREW_CASES.lapsedCheck.code === code
          ) {
            expiresOn = addLocalDays(referenceDate, -CREW_CASES.lapsedCheck.expiredDaysAgo);
          } else if (
            CREW_CASES.lapsedCabinCheck.employeeId === employeeId &&
            CREW_CASES.lapsedCabinCheck.code === code
          ) {
            expiresOn = addLocalDays(
              referenceDate,
              -CREW_CASES.lapsedCabinCheck.expiredDaysAgo,
            );
          } else if (
            CREW_CASES.expiringCheck.employeeId === employeeId &&
            CREW_CASES.expiringCheck.code === code
          ) {
            expiresOn = addLocalDays(referenceDate, CREW_CASES.expiringCheck.daysLeft);
          } else if (unit(`expiring:${key}:${code}`) < 0.03) {
            // Due within the month: the crew page's "needs attention", not a block.
            expiresOn = addLocalDays(referenceDate, pick(`soon:${key}:${code}`, 6, 28));
          } else {
            const span = definition.validityMonths * 30;
            expiresOn = addLocalDays(referenceDate, pick(`valid:${key}:${code}`, 35, span - 5));
          }
        }
        return {
          id: seededId("crew_qualification", `${employeeId}:${code}`),
          code,
          name: definition.name,
          issuedOn: addMonths(
            expiresOn ?? addLocalDays(referenceDate, -pick(`issued:${key}:${code}`, 30, 900)),
            -(definition.validityMonths ?? 0),
          ),
          expiresOn,
        };
      });

      const timeZone = timeZoneOf(group.baseIata);
      const absence = (
        kind: CrewUnavailabilityKind,
        from: number,
        to: number,
        note: string | null,
      ): SeedAbsence => {
        const startsOn = addLocalDays(referenceDate, from);
        const endsOn = addLocalDays(referenceDate, to);
        return {
          id: seededId("crew_unavailability", `${employeeId}:${kind}:${from}`),
          kind,
          startsOn,
          endsOn,
          ...unavailabilityInstants(
            startsOn,
            endsOn,
            (date) => zonedTimeToInstant(date, "00:00", timeZone).instant,
          ),
          note,
        };
      };

      const unavailability = (fixedAbsences.get(employeeId) ?? []).map((item) =>
        absence(item.kind, item.from, item.to, item.note),
      );
      if (unavailability.length === 0 && unit(`absent:${key}`) < DRAWN_ABSENCE_SHARE) {
        const kind = choose<CrewUnavailabilityKind>(`absentkind:${key}`, [
          "leave",
          "leave",
          "sick",
          "training",
        ]);
        const from = pick(`absentfrom:${key}`, -6, 6);
        const length =
          kind === "leave"
            ? pick(`absentlen:${key}`, 4, 10)
            : kind === "sick"
              ? pick(`absentlen:${key}`, 1, 4)
              : pick(`absentlen:${key}`, 1, 3);
        unavailability.push(
          absence(
            kind,
            from,
            from + length - 1,
            kind === "leave"
              ? "Annual leave"
              : kind === "training"
                ? "Recurrent training"
                : null,
          ),
        );
      }

      people.push({
        id: seededId("crew_member", employeeId),
        employeeId,
        firstName,
        lastName,
        rank: group.rank,
        baseIata: group.baseIata,
        email: `${ascii(firstName)}.${ascii(lastName)}@crew.airsoko.example`,
        phone: `+381 6${choose(`phone0:${key}`, ["0", "1", "2", "3", "4", "5", "6", "9"])} ${String(
          pick(`phone1:${key}`, 100, 999),
        )} ${String(pick(`phone2:${key}`, 1000, 9999))}`,
        hiredOn,
        languages,
        typeRatings,
        qualifications,
        unavailability,
      });
    }
  }

  return people;
}

// --- Sectors and duties ---------------------------------------------------------------

export interface SeedCrewedAircraft {
  registration: string;
  typeCode: string;
  typeRating: string;
  bodyType: AircraftBodyType;
  seatCapacity: number;
}

/** A flight as the roster builder reads it: times, ends, and its airframe. */
export interface SeedSector {
  flightId: string;
  flightNumber: string;
  serviceDate: string;
  originIata: string;
  destinationIata: string;
  status: FlightStatus;
  scheduledDeparture: string;
  estimatedDeparture: string | null;
  actualDeparture: string | null;
  scheduledArrival: string;
  estimatedArrival: string | null;
  actualArrival: string | null;
  aircraft: SeedCrewedAircraft | null;
  /** Flown with a relief pilot, and so held to the augmented duty limit. */
  augmented: boolean;
}

/** The fleet as the complement and rating rules read it, by registration. */
export function seedAircraftFacts(): Map<string, SeedCrewedAircraft> {
  const types = new Map(SEED_AIRCRAFT_TYPES.map((type) => [type.icaoTypeCode, type]));
  const facts = new Map<string, SeedCrewedAircraft>();
  for (const entry of SEED_AIRCRAFT) {
    const type = types.get(entry.icaoTypeCode);
    if (!type) continue;
    facts.set(entry.registration, {
      registration: entry.registration,
      typeCode: type.icaoTypeCode,
      typeRating: type.typeRating,
      bodyType: type.bodyType,
      seatCapacity: type.cabins.reduce(
        (sum, cabin) => sum + (cabin.lastRow - cabin.firstRow + 1) * cabin.seatLetters.length,
        0,
      ),
    });
  }
  return facts;
}

export function toSeedSectors(flights: readonly GeneratedFlight[]): SeedSector[] {
  const fleet = seedAircraftFacts();
  return flights.map((flight) => ({
    flightId: flight.id,
    flightNumber: flight.flightNumber,
    serviceDate: flight.serviceDate,
    originIata: flight.originIata,
    destinationIata: flight.destinationIata,
    status: flight.status,
    scheduledDeparture: flight.scheduledDeparture,
    estimatedDeparture: flight.estimatedDeparture,
    actualDeparture: flight.actualDeparture,
    scheduledArrival: flight.scheduledArrival,
    estimatedArrival: flight.estimatedArrival,
    actualArrival: flight.actualArrival,
    aircraft: flight.registration ? (fleet.get(flight.registration) ?? null) : null,
    augmented: isAugmented(
      flight.registration ? (fleet.get(flight.registration) ?? null) : null,
      DEFAULT_POLICY,
    ),
  }));
}

/** One crew's work: consecutive sectors of one airframe between two rests. */
export interface Pairing {
  key: string;
  aircraft: SeedCrewedAircraft;
  sectors: SeedSector[];
  startIata: string;
  endIata: string;
  report: string;
  release: string;
  minutes: number;
  complement: CrewComplement;
}

function chainDuty(sectors: readonly SeedSector[], policy: OperationalPolicy) {
  const first = sectors[0];
  const last = sectors.at(-1);
  if (!first || !last) throw new Error("A duty needs at least one sector.");
  const report = sectorDuty(first, policy).report;
  const release = sectorDuty(last, policy).release;
  return { report, release, minutes: Math.round(minutesBetween(report, release)) };
}

/**
 * Cut every airframe's flying into crew duties.
 *
 * A duty runs on while the aeroplane does, for as long as it stays inside
 * the duty limit less its margin, and is cut where the crew can be relieved:
 * at a base. A rotation that cannot be cut at a base before the margin --
 * an out-and-back to the Gulf -- runs on to the limit itself rather than
 * leave a crew stranded abroad with nobody to take the aeroplane home. An
 * overnight away from base is a night-stop: the crew rest there and carry
 * on in the morning.
 */
export function buildPairings(
  sectors: readonly SeedSector[],
  policy: OperationalPolicy = DEFAULT_POLICY,
): Pairing[] {
  const byTail = new Map<string, SeedSector[]>();
  for (const sector of sectors) {
    if (sector.status === "cancelled" || !sector.aircraft) continue;
    const list = byTail.get(sector.aircraft.registration) ?? [];
    list.push(sector);
    byTail.set(sector.aircraft.registration, list);
  }

  const pairings: Pairing[] = [];
  const close = (chain: SeedSector[]) => {
    const first = chain[0];
    const last = chain.at(-1);
    if (!first || !last || !first.aircraft) return;
    const duty = chainDuty(chain, policy);
    pairings.push({
      key: `${first.aircraft.registration}:${first.flightId}`,
      aircraft: first.aircraft,
      sectors: chain,
      startIata: first.originIata,
      endIata: last.destinationIata,
      report: duty.report,
      release: duty.release,
      minutes: duty.minutes,
      complement: requiredComplement(first.aircraft, policy),
    });
  };

  for (const [, tail] of [...byTail.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    tail.sort(
      (a, b) => epochMs(sectorDuty(a, policy).report) - epochMs(sectorDuty(b, policy).report),
    );
    let chain: SeedSector[] = [];

    for (const sector of tail) {
      const last = chain.at(-1);
      if (!last) {
        chain = [sector];
        continue;
      }

      const rest = minutesBetween(
        sectorDuty(last, policy).release,
        sectorDuty(sector, policy).report,
      );
      if (
        last.destinationIata !== sector.originIata ||
        rest >= policy.duty.minimumRestMinutes
      ) {
        close(chain);
        chain = [sector];
        continue;
      }

      // An augmented airframe's crew is held to the augmented limit, anyone
      // else to the standard one -- less the margin the roster keeps in hand.
      const limit = sector.augmented
        ? policy.duty.augmentedMaxDutyMinutes
        : policy.duty.maxDutyMinutes;
      const target = limit - policy.duty.approachingWithinMinutes;
      const extended = chainDuty([...chain, sector], policy).minutes;
      if (extended <= target) {
        chain.push(sector);
        continue;
      }
      if (HUBS.has(last.destinationIata)) {
        close(chain);
        chain = [sector];
        continue;
      }

      // The last base the chain passed through, if it passed through one.
      let cut = -1;
      for (let index = chain.length - 2; index >= 0; index -= 1) {
        if (HUBS.has(chain[index]?.destinationIata ?? "")) {
          cut = index;
          break;
        }
      }
      if (cut >= 0) {
        close(chain.slice(0, cut + 1));
        // What is left after the base may still be too long with this sector
        // on it -- a long sit at an outstation does that -- in which case it
        // is a duty of its own, and this sector starts the next.
        const remainder = chain.slice(cut + 1);
        if (chainDuty([...remainder, sector], policy).minutes <= limit) {
          chain = [...remainder, sector];
        } else {
          close(remainder);
          chain = [sector];
        }
        continue;
      }

      if (extended <= limit && HUBS.has(sector.destinationIata)) {
        chain.push(sector);
        continue;
      }

      close(chain);
      chain = [sector];
    }
    close(chain);
  }

  return pairings.sort(
    (a, b) => epochMs(a.report) - epochMs(b.report) || a.key.localeCompare(b.key),
  );
}

// --- The roster ----------------------------------------------------------------------------

export interface SeedAssignment {
  id: string;
  flightId: string;
  crewMemberId: string;
  employeeId: string;
  position: CrewRank;
}

export interface RosterResult {
  assignments: SeedAssignment[];
  pairings: number;
  required: number;
  filled: number;
  /** Positions left open on purpose, for the scheduler to find. */
  deliberate: { flightNumbers: string[]; position: CrewRank }[];
  /** Positions nobody could fill, by position. */
  unfilled: Partial<Record<CrewRank, number>>;
}

interface PersonState {
  member: SeedCrewMember;
  at: string;
  /** When they have rested enough to report again. */
  freeFrom: number;
  /** Release from their last duty, or null before their first. */
  lastRelease: number | null;
}

/** Which positions are left open on purpose, and on how many duties. */
const DELIBERATE_GAPS: readonly CrewRank[] = ["first_officer", "purser", "cabin_crew"];

function qualifiedFor(
  member: SeedCrewMember,
  position: CrewRank,
  pairing: Pairing,
  policy: OperationalPolicy,
): boolean {
  const section = crewSection(position);
  return pairing.sectors.every((sector) => {
    const date = sector.serviceDate;
    const current = policy.qualifications.required[section].every((code) => {
      const held = member.qualifications.find((item) => item.code === code);
      return held !== undefined && heldOn(held.expiresOn, date);
    });
    if (!current) return false;
    if (section !== "cockpit") return true;
    return member.typeRatings.some(
      (rating) =>
        rating.typeRating === pairing.aircraft.typeRating && heldOn(rating.expiresOn, date),
    );
  });
}

/**
 * Crew every duty in the published window.
 *
 * Duties are filled in report order, positions by seniority. For each seat
 * the builder takes, among the people who could sit in it, someone of that
 * rank before someone senior to it, someone based where the duty starts,
 * and then whoever has been off longest -- which spreads the work and keeps
 * reserves honest.
 *
 * Some duties start away from base with nobody there to fly them: on the
 * window's first morning, where the roster before it would have left a crew,
 * and on the long-haul routes that do not operate daily, where the crew who
 * flew out cannot rest in the ninety minutes the aeroplane turns in and the
 * next service is days away. An airline positions a crew on another
 * carrier's flight. Positioning is not modelled here, so a crew is placed
 * from base -- with a day in hand -- and the rules name what is missing: a
 * base mismatch, or a positioning gap, on each of them.
 */
export function buildCrewRoster(
  pool: readonly SeedCrewMember[],
  sectors: readonly SeedSector[],
  options: {
    referenceDate: string;
    now: string;
    policy?: OperationalPolicy;
  },
): RosterResult {
  const policy = options.policy ?? DEFAULT_POLICY;
  const from = addLocalDays(options.referenceDate, -ROSTER_DAYS_BEFORE);
  const to = addLocalDays(options.referenceDate, ROSTER_DAYS_AFTER);
  const rest = policy.duty.minimumRestMinutes * 60_000;

  const pairings = buildPairings(
    sectors.filter((sector) => sector.serviceDate >= from && sector.serviceDate <= to),
    policy,
  );

  // Positions left open on purpose: on narrow-body duties out of Belgrade that
  // report comfortably after now, today or tomorrow, so the gap is one the
  // scheduler can still fill.
  const soon = epochMs(options.now) + 3 * 60 * 60_000;
  const gapCandidates = pairings
    .filter(
      (pairing) =>
        pairing.startIata === "BEG" &&
        pairing.aircraft.bodyType === "narrow_body" &&
        epochMs(pairing.report) > soon &&
        (pairing.sectors[0]?.serviceDate === options.referenceDate ||
          pairing.sectors[0]?.serviceDate === addLocalDays(options.referenceDate, 1)),
    )
    .sort((a, b) => unit(`gap:${a.key}`) - unit(`gap:${b.key}`));
  const gaps = new Map<string, CrewRank>();
  DELIBERATE_GAPS.forEach((position, index) => {
    const pairing = gapCandidates[index];
    if (pairing) gaps.set(pairing.key, position);
  });

  const states = pool.map<PersonState>((member) => ({
    member,
    at: member.baseIata,
    freeFrom: Number.NEGATIVE_INFINITY,
    lastRelease: null,
  }));

  const assignments: SeedAssignment[] = [];
  const unfilled: Partial<Record<CrewRank, number>> = {};
  const deliberate: RosterResult["deliberate"] = [];
  let required = 0;
  let filled = 0;

  for (const pairing of pairings) {
    const report = epochMs(pairing.report);
    const release = epochMs(pairing.release);
    const window = { start: pairing.report, end: pairing.release };
    const firstDate = pairing.sectors[0]?.serviceDate ?? from;
    const chosen = new Set<string>();

    for (const position of CREW_RANKS) {
      const need = pairing.complement[position] ?? 0;
      for (let seat = 0; seat < need; seat += 1) {
        required += 1;
        if (seat === 0 && gaps.get(pairing.key) === position) {
          deliberate.push({
            flightNumbers: pairing.sectors.map((sector) => sector.flightNumber),
            position,
          });
          continue;
        }

        const eligible = (state: PersonState, positioned: boolean) => {
          const { member } = state;
          if (chosen.has(member.id)) return false;
          if (!canFillPosition(member.rank, position)) return false;
          if (report < state.freeFrom) return false;
          if (positioned) {
            // Placed from home, with a day in hand to get there.
            if (state.at !== member.baseIata) return false;
            if (report - 24 * 60 * 60_000 < state.freeFrom) return false;
          } else if (state.at !== pairing.startIata) {
            return false;
          }
          const home = state.at === member.baseIata && !positioned;
          if (home && unit(`off:${member.employeeId}:${firstDate}`) < DAY_OFF_SHARE)
            return false;
          if (
            member.unavailability.some((period) =>
              intervalsOverlap({ start: period.startsAt, end: period.endsAt }, window),
            )
          ) {
            return false;
          }
          return qualifiedFor(member, position, pairing, policy);
        };

        const rank = (state: PersonState) => [
          state.member.rank === position ? 0 : 1,
          state.member.baseIata === pairing.startIata ? 0 : 1,
          state.lastRelease ?? Number.NEGATIVE_INFINITY,
          unit(`pick:${pairing.key}:${state.member.employeeId}`),
        ];
        const byPreference = (a: PersonState, b: PersonState) => {
          const left = rank(a);
          const right = rank(b);
          for (let index = 0; index < left.length; index += 1) {
            const difference = (left[index] ?? 0) - (right[index] ?? 0);
            if (difference !== 0) return difference;
          }
          return 0;
        };

        let candidates = states.filter((state) => eligible(state, false));
        if (candidates.length === 0 && !HUBS.has(pairing.startIata)) {
          candidates = states.filter((state) => eligible(state, true));
        }
        const person = candidates.sort(byPreference)[0];
        if (!person) {
          unfilled[position] = (unfilled[position] ?? 0) + 1;
          continue;
        }

        chosen.add(person.member.id);
        person.at = pairing.endIata;
        person.lastRelease = release;
        person.freeFrom = release + rest;
        filled += 1;
        for (const sector of pairing.sectors) {
          assignments.push({
            id: seededId("crew_assignment", `${sector.flightId}:${person.member.employeeId}`),
            flightId: sector.flightId,
            crewMemberId: person.member.id,
            employeeId: person.member.employeeId,
            position,
          });
        }
      }
    }
  }

  return { assignments, pairings: pairings.length, required, filled, deliberate, unfilled };
}

// --- Writing it ------------------------------------------------------------------------------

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
