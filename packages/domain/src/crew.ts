import type {
  AircraftBodyType,
  CrewDutyStatus,
  CrewRank,
  CrewUnavailabilityKind,
  DutyStanding,
  FlightStatus,
  Id,
  Instant,
  LocalDate,
} from "@airsoko/contracts";
import { CREW_RANKS, crewSection } from "@airsoko/contracts";
import { effectiveArrival, effectiveDeparture, type FlightTimes } from "./flights.ts";
import { requiredCabinCrew, type OperationalPolicy } from "./policy.ts";
import { addLocalDays, addMinutes, epochMs, minutesBetween } from "./time.ts";

/**
 * Crew, as the kernel reasons about them.
 *
 * Three facts here look as if they could be columns, and none of them is.
 * A duty period is the sectors flown between two rests, measured from the
 * first report to the last release; it is a function of the flights, so a
 * delay lengthens it without anyone writing anything. A crew member's status
 * -- on duty, resting, away -- is a function of that and of their
 * unavailability periods. And the complement a flight needs is a function of
 * the airframe flying it. Storing any of them would be storing a second copy
 * of the flights, and the copy would be wrong by the first delay of the day.
 *
 * Everything here is pure and takes `now` as an argument.
 */

// --- Who may sit where --------------------------------------------------------

/**
 * Seniority within a section. A person may fill a position at or below their
 * own rank: a captain may fly as first officer, a purser may work the cabin,
 * and nobody is promoted by being rostered.
 */
const SENIORITY: Readonly<Record<CrewRank, number>> = {
  captain: 3,
  first_officer: 2,
  relief_pilot: 1,
  purser: 3,
  senior_cabin_crew: 2,
  cabin_crew: 1,
};

/** Whether someone holding `rank` may be rostered into `position`. */
export function canFillPosition(rank: CrewRank, position: CrewRank): boolean {
  return crewSection(rank) === crewSection(position) && SENIORITY[rank] >= SENIORITY[position];
}

// --- What a flight needs -------------------------------------------------------

/** Positions required, by position. Absent means none. */
export type CrewComplement = Readonly<Partial<Record<CrewRank, number>>>;

export interface ComplementFacts {
  bodyType: AircraftBodyType;
  /** Installed passenger seats, summed from the cabins. */
  seatCapacity: number;
}

/**
 * The complement an airframe needs.
 *
 * The flight deck follows the airframe's size; the cabin follows its seats,
 * one per `cabinCrewPerSeats` with a floor, and one of them is a purser once
 * the cabin team is large enough to need someone in charge of it.
 */
export function requiredComplement(
  aircraft: ComplementFacts,
  policy: OperationalPolicy,
): CrewComplement {
  const cabin = requiredCabinCrew(aircraft.seatCapacity, policy);
  const purser = cabin >= policy.complement.purserRequiredFrom ? 1 : 0;
  return {
    ...policy.complement.cockpit[aircraft.bodyType],
    ...(purser > 0 ? { purser } : {}),
    cabin_crew: cabin - purser,
  };
}

export interface ComplementStanding {
  position: CrewRank;
  required: number;
  assigned: number;
}

/**
 * Required against assigned, position by position, in rank order. A position
 * held beyond the requirement -- three cabin crew on an aeroplane that now
 * needs two -- is listed rather than hidden.
 */
export function complementStanding(
  required: CrewComplement,
  assigned: readonly { position: CrewRank }[],
): ComplementStanding[] {
  return CREW_RANKS.flatMap((position) => {
    const need = required[position] ?? 0;
    const held = assigned.filter((item) => item.position === position).length;
    return need === 0 && held === 0 ? [] : [{ position, required: need, assigned: held }];
  });
}

/** Required positions with nobody in them. */
export function openPositions(standing: readonly ComplementStanding[]): number {
  return standing.reduce((sum, line) => sum + Math.max(0, line.required - line.assigned), 0);
}

// --- Duty ------------------------------------------------------------------------

/** A sector as the duty rules read it. */
export interface CrewSector extends FlightTimes {
  flightId: Id;
  flightNumber: string;
  originIata: string;
  destinationIata: string;
  status: FlightStatus;
  /**
   * Flown with a relief pilot on board, so the crew can rest in turn and the
   * duty may run to the augmented limit. Absent means not.
   */
  augmented?: boolean;
}

/** Whether an airframe is crewed with a relief pilot, and so flown augmented. */
export function isAugmented(
  aircraft: Pick<ComplementFacts, "bodyType"> | null,
  policy: OperationalPolicy,
): boolean {
  if (!aircraft) return false;
  return (policy.complement.cockpit[aircraft.bodyType].relief_pilot ?? 0) > 0;
}

export interface DutyWindow {
  report: Instant;
  release: Instant;
}

/**
 * The duty one sector asks of its crew.
 *
 * Report is measured from the timetable -- crew report to the published time,
 * and a delay keeps them on duty longer rather than letting them arrive later
 * -- or from the expected departure if that is earlier. Release follows the
 * expected arrival, so a late arrival lengthens the duty and an early one
 * shortens it.
 */
export function sectorDuty(sector: FlightTimes, policy: OperationalPolicy): DutyWindow {
  const departure = effectiveDeparture(sector);
  const from =
    epochMs(departure) < epochMs(sector.scheduledDeparture)
      ? departure
      : sector.scheduledDeparture;
  return {
    report: addMinutes(from, -policy.duty.reportBeforeDepartureMinutes),
    release: addMinutes(effectiveArrival(sector), policy.duty.releaseAfterArrivalMinutes),
  };
}

export interface DutyPeriod<S extends CrewSector = CrewSector> {
  sectors: S[];
  report: Instant;
  release: Instant;
  minutes: number;
  /** The limit this duty is held to: augmented if any sector in it is. */
  limitMinutes: number;
  /**
   * The longest break between two of its sectors, where one is positive.
   * Named because a break shorter than the minimum rest is the reason two
   * sectors that look like separate days count as one duty.
   */
  longestBreak: { minutes: number; after: S } | null;
}

/**
 * A person's sectors, grouped into duty periods.
 *
 * Two sectors are in the same duty unless the crew had at least the minimum
 * rest between them. That is the whole of the grouping rule, and it is why a
 * short night counts against the duty limit rather than resetting it: rest
 * that is too short is not rest. Cancelled sectors are flown by nobody.
 */
export function dutyPeriods<S extends CrewSector>(
  sectors: readonly S[],
  policy: OperationalPolicy,
): DutyPeriod<S>[] {
  const flown = sectors
    .filter((sector) => sector.status !== "cancelled")
    .map((sector) => ({ sector, duty: sectorDuty(sector, policy) }))
    .sort((a, b) => epochMs(a.duty.report) - epochMs(b.duty.report));

  const periods: {
    sectors: S[];
    report: Instant;
    release: Instant;
    longestBreak: DutyPeriod<S>["longestBreak"];
  }[] = [];

  for (const { sector, duty } of flown) {
    const current = periods.at(-1);
    const gap = current ? minutesBetween(current.release, duty.report) : Infinity;

    if (current && gap < policy.duty.minimumRestMinutes) {
      const previous = current.sectors.at(-1) as S;
      if (gap > 0 && (!current.longestBreak || gap > current.longestBreak.minutes)) {
        current.longestBreak = { minutes: Math.round(gap), after: previous };
      }
      current.sectors.push(sector);
      if (epochMs(duty.release) > epochMs(current.release)) current.release = duty.release;
      continue;
    }

    periods.push({
      sectors: [sector],
      report: duty.report,
      release: duty.release,
      longestBreak: null,
    });
  }

  return periods.map((period) => ({
    ...period,
    minutes: Math.round(minutesBetween(period.report, period.release)),
    limitMinutes: period.sectors.some((sector) => sector.augmented)
      ? policy.duty.augmentedMaxDutyMinutes
      : policy.duty.maxDutyMinutes,
  }));
}

/** How a duty of this length sits against its limit -- the standard one unless told otherwise. */
export function dutyStanding(
  minutes: number,
  policy: OperationalPolicy,
  limitMinutes: number = policy.duty.maxDutyMinutes,
): DutyStanding {
  if (minutes > limitMinutes) return "exceeded";
  if (minutes >= limitMinutes - policy.duty.approachingWithinMinutes) return "approaching";
  return "within";
}

/** "13h 05m", as a roster prints a duty. */
export function formatDuration(minutes: number): string {
  const whole = Math.round(Math.abs(minutes));
  const sign = minutes < 0 ? "-" : "";
  return `${sign}${Math.floor(whole / 60)}h ${String(whole % 60).padStart(2, "0")}m`;
}

// --- Availability ----------------------------------------------------------------

export interface UnavailabilityPeriod {
  id: Id;
  kind: CrewUnavailabilityKind;
  /** Inclusive local dates, as entered. */
  startsOn: LocalDate;
  endsOn: LocalDate;
  /** The same period as instants, half-open: [startsAt, endsAt). */
  startsAt: Instant;
  endsAt: Instant;
}

/**
 * The instants a run of local days covers at a base: from the midnight that
 * starts the first day to the midnight that ends the last.
 *
 * Takes the conversion as an argument rather than importing it, so the caller
 * decides which zone database answers and this stays a statement about days.
 */
export function unavailabilityInstants(
  startsOn: LocalDate,
  endsOn: LocalDate,
  midnightAt: (date: LocalDate) => Instant,
): { startsAt: Instant; endsAt: Instant } {
  return { startsAt: midnightAt(startsOn), endsAt: midnightAt(addLocalDays(endsOn, 1)) };
}

export interface CrewStatus {
  status: CrewDutyStatus;
  /** When this status is expected to end, where it has an end. */
  until: Instant | null;
}

/**
 * Where a crew member is right now, from the facts that decide it.
 *
 * In order: someone no longer active is unavailable; an absence that covers
 * now wins over the roster, because a sick pilot is not on duty whatever the
 * roster says; then a duty in progress; then the rest that follows one.
 * Anyone else is available.
 */
export function crewStatusAt(
  person: {
    active: boolean;
    unavailability: readonly UnavailabilityPeriod[];
    sectors: readonly CrewSector[];
  },
  now: Instant,
  policy: OperationalPolicy,
): CrewStatus {
  if (!person.active) return { status: "unavailable", until: null };

  const at = epochMs(now);
  const absence = person.unavailability.find(
    (period) => epochMs(period.startsAt) <= at && at < epochMs(period.endsAt),
  );
  if (absence) return { status: absence.kind, until: absence.endsAt };

  const duties = dutyPeriods(person.sectors, policy);
  const current = duties.find(
    (duty) => epochMs(duty.report) <= at && at < epochMs(duty.release),
  );
  if (current) return { status: "on_duty", until: current.release };

  const last = duties.filter((duty) => epochMs(duty.release) <= at).at(-1);
  if (last) {
    const restedAt = addMinutes(last.release, policy.duty.minimumRestMinutes);
    if (at < epochMs(restedAt)) return { status: "resting", until: restedAt };
  }

  return { status: "available", until: null };
}

// --- Qualifications --------------------------------------------------------------

export type QualificationStandingValue = "valid" | "expiring" | "expired";

/**
 * Whether a qualification is current on a date, and how long it has left.
 * A qualification lapses at the end of its expiry date.
 */
export function qualificationStanding(
  expiresOn: LocalDate | null,
  on: LocalDate,
  policy: OperationalPolicy,
): { standing: QualificationStandingValue; daysRemaining: number | null } {
  if (expiresOn === null) return { standing: "valid", daysRemaining: null };
  const days = Math.round(
    (Date.parse(`${expiresOn}T00:00:00Z`) - Date.parse(`${on}T00:00:00Z`)) / 86_400_000,
  );
  if (days < 0) return { standing: "expired", daysRemaining: days };
  if (days <= policy.qualifications.expiringWithinDays) {
    return { standing: "expiring", daysRemaining: days };
  }
  return { standing: "valid", daysRemaining: days };
}

/** Whether a dated endorsement still holds on a day. */
export function heldOn(expiresOn: LocalDate | null, on: LocalDate): boolean {
  return expiresOn === null || expiresOn >= on;
}
