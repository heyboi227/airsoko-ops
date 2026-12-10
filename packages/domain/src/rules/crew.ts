import type {
  CrewRank,
  CrewUnavailabilityKind,
  Id,
  Instant,
  LocalDate,
} from "@airsoko/contracts";
import {
  CREW_RANKS,
  CREW_RANK_LABELS,
  CREW_SECTION_LABELS,
  crewDisplayName,
  crewSection,
} from "@airsoko/contracts";
import {
  EvaluationBuilder,
  blocking,
  consequence,
  resourceRef,
  warning,
  type Evaluation,
} from "../intent.ts";
import {
  canFillPosition,
  complementStanding,
  dutyPeriods,
  formatDuration,
  heldOn,
  isAugmented,
  openPositions,
  requiredComplement,
  sectorDuty,
  type ComplementFacts,
  type CrewComplement,
  type CrewSector,
  type UnavailabilityPeriod,
} from "../crew.ts";
import { effectiveArrival, effectiveDeparture, hasDeparted } from "../flights.ts";
import { epochMs, intervalsOverlap } from "../time.ts";
import type { OperationalPolicy } from "../policy.ts";

/**
 * Whether a person may be rostered on a flight in a position.
 *
 * Scenario D is decided here: a pilot without the rating for the airframe, or
 * already on another sector at the time, is refused with a reason that names
 * the type, the rating held and the conflicting flight. The order of the
 * checks is the order a scheduler thinks in -- can the flight take crew at
 * all, may this person sit in that seat, can they work, are they rated and
 * current, are they free, will they be in the right place, and how long a day
 * it makes.
 *
 * Everything is pure. The caller gathers the facts; nothing is written.
 */

// --- Facts -----------------------------------------------------------------------

export interface CrewTypeRatingFacts {
  typeRating: string;
  expiresOn: LocalDate;
}

export interface CrewQualificationFacts {
  code: string;
  name: string;
  expiresOn: LocalDate | null;
}

/** A sector already on someone's roster. */
export interface RosteredCrewSector extends CrewSector {
  position: CrewRank;
}

export interface CrewMemberFacts {
  id: Id;
  employeeId: string;
  firstName: string;
  lastName: string;
  rank: CrewRank;
  baseIata: string;
  active: boolean;
  typeRatings: readonly CrewTypeRatingFacts[];
  qualifications: readonly CrewQualificationFacts[];
  unavailability: readonly UnavailabilityPeriod[];
  /**
   * Sectors already on this person's roster around the one being judged. The
   * sector itself may be among them -- it is when an existing assignment is
   * judged again -- and is ignored.
   */
  roster: readonly RosteredCrewSector[];
}

/** The airframe on a sector, as crew rules read it. */
export interface CrewedAircraft extends ComplementFacts {
  id: Id;
  registration: string;
  typeCode: string;
  /** The licence endorsement the type is flown on: "A320" for an A319. */
  typeRating: string;
}

export interface SectorToCrew extends CrewSector {
  serviceDate: LocalDate;
  aircraft: CrewedAircraft | null;
}

/** Someone already holding a position on the flight. */
export interface CrewOnFlight {
  assignmentId: Id;
  crewMemberId: Id;
  name: string;
  position: CrewRank;
}

export interface AssignCrewContext {
  now: Instant;
  policy: OperationalPolicy;
  /** Who else is on the flight. The person being judged is not among them. */
  crewOnFlight: readonly CrewOnFlight[];
}

// --- Wording -----------------------------------------------------------------------

const ABSENCE: Readonly<Record<CrewUnavailabilityKind, { title: string; phrase: string }>> = {
  leave: { title: "On leave", phrase: "on leave" },
  sick: { title: "Off sick", phrase: "off sick" },
  training: { title: "In training", phrase: "in training" },
  unavailable: { title: "Unavailable", phrase: "unavailable" },
};

function positionLabel(position: CrewRank): string {
  return CREW_RANK_LABELS[position].toLowerCase();
}

/** "05:10Z", for times within one sector's day. */
function clock(instant: Instant): string {
  return `${instant.slice(11, 16)}Z`;
}

/** "05:10Z on 2026-12-06", for a duty that may cross midnight. */
function stamp(instant: Instant): string {
  return `${clock(instant)} on ${instant.slice(0, 10)}`;
}

function article(word: string): string {
  return /^[AEIOU]/i.test(word) ? "an" : "a";
}

function listed(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function counted(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function periodSpan(period: { startsOn: LocalDate; endsOn: LocalDate }): string {
  return period.startsOn === period.endsOn
    ? `on ${period.startsOn}`
    : `from ${period.startsOn} to ${period.endsOn}`;
}

/** "a captain, a first officer and 3 cabin crew" -- a complement, or a shortfall, in words. */
export function describeComplement(complement: CrewComplement): string {
  const parts = CREW_RANKS.flatMap((position) => {
    const count = complement[position] ?? 0;
    if (count === 0) return [];
    const label = positionLabel(position);
    if (position === "cabin_crew" || position === "senior_cabin_crew") {
      return [`${count} ${label}`];
    }
    return [count === 1 ? `${article(label)} ${label}` : `${count} ${label}s`];
  });
  return parts.length === 0 ? "nobody" : listed(parts);
}

// --- Can the flight take crew changes? ---------------------------------------------

/**
 * The flight's half of the question, asked before anyone's name comes up.
 * Each of these has one fix, and none of them is "choose someone else".
 */
export function evaluateCrewableSector(sector: SectorToCrew): Evaluation {
  const subject = resourceRef("flight", sector.flightId, sector.flightNumber);

  if (hasDeparted(sector.status)) {
    return new EvaluationBuilder()
      .add(
        blocking(
          "FLIGHT_ALREADY_DEPARTED",
          `${sector.flightNumber} has departed`,
          `${sector.flightNumber} left the gate with the crew it had. Who operated it is part of the record now, and the roster cannot change it.`,
          { subject },
        ),
      )
      .build();
  }

  if (sector.status === "cancelled") {
    return new EvaluationBuilder()
      .add(
        blocking(
          "FLIGHT_STATUS_TRANSITION_INVALID",
          `${sector.flightNumber} is cancelled`,
          `A cancelled flight is not crewed. Roster the replacement sector instead.`,
          { subject },
        ),
      )
      .build();
  }

  if (!sector.aircraft) {
    return new EvaluationBuilder()
      .add(
        blocking(
          "FLIGHT_NO_AIRCRAFT_ASSIGNED",
          `${sector.flightNumber} has no aircraft`,
          `The airframe decides both who may fly ${sector.flightNumber} -- the type rating -- and how many crew it needs. Assign one before rostering crew.`,
          { subject },
        ),
      )
      .build();
  }

  return { findings: [], consequences: [] };
}

// --- Assigning ------------------------------------------------------------------------

/**
 * Rostering one person into one position on one flight.
 *
 * The flight is asked first, and a flight that cannot take crew is refused on
 * that alone: whether a captain is rated on an aeroplane that has already
 * pushed back is not a question worth answering.
 */
export function evaluateCrewAssignment(
  member: CrewMemberFacts,
  position: CrewRank,
  sector: SectorToCrew,
  context: AssignCrewContext,
): Evaluation {
  const crewable = evaluateCrewableSector(sector);
  if (crewable.findings.length > 0 || !sector.aircraft) return crewable;

  const builder = new EvaluationBuilder();
  const aircraft = sector.aircraft;
  const name = crewDisplayName(member);
  const subject = resourceRef("crew_member", member.id, name);
  const flight = resourceRef("flight", sector.flightId, sector.flightNumber);

  // --- May this person sit there at all? --------------------------------------
  if (!canFillPosition(member.rank, position)) {
    const sameSection = crewSection(member.rank) === crewSection(position);
    builder.add(
      blocking(
        "CREW_RANK_INELIGIBLE",
        `${article(positionLabel(member.rank))} ${positionLabel(member.rank)} cannot fill the ${positionLabel(position)} position`,
        sameSection
          ? `${name} is ${article(positionLabel(member.rank))} ${positionLabel(member.rank)}. The ${positionLabel(position)} position on ${sector.flightNumber} needs that rank or above, and nobody is promoted by being rostered.`
          : `${name} is ${CREW_SECTION_LABELS[crewSection(member.rank)].toLowerCase()} crew, and the ${positionLabel(position)} position on ${sector.flightNumber} is on the ${CREW_SECTION_LABELS[crewSection(position)].toLowerCase()}.`,
        { subject, related: [flight] },
      ),
    );
  }

  // --- Is the position open? ----------------------------------------------------
  const required = requiredComplement(aircraft, context.policy);
  const need = required[position] ?? 0;
  const holders = context.crewOnFlight.filter((item) => item.position === position);
  if (holders.length >= need) {
    builder.add(
      blocking(
        "CREW_POSITION_NOT_OPEN",
        need === 0
          ? `${sector.flightNumber} has no ${positionLabel(position)} position`
          : `The ${positionLabel(position)} position on ${sector.flightNumber} is filled`,
        need === 0
          ? `${aircraft.registration} is ${article(aircraft.typeCode)} ${aircraft.typeCode} with ${aircraft.seatCapacity} seats, which needs ${describeComplement(required)}. There is no ${positionLabel(position)} position to fill.`
          : `${aircraft.registration} needs ${counted(need, positionLabel(position), position === "cabin_crew" ? positionLabel(position) : undefined)}, and ${listed(holders.map((item) => item.name))} ${holders.length === 1 ? "holds it" : "hold them"}. Take someone off first to change who flies.`,
        { subject, related: [flight] },
      ),
    );
  }

  builder.merge(evaluateCrewStanding(member, position, sector, context));

  const after = openPositions(
    complementStanding(required, [...context.crewOnFlight, { position }]),
  );
  builder.expect(
    consequence(
      "crew_assigned",
      `${name} joins ${sector.flightNumber} (${sector.originIata}-${sector.destinationIata}) as ${positionLabel(position)}. ${
        after === 0
          ? "The complement is then complete."
          : `${counted(after, "required position")} still open.`
      }`,
      { related: [subject] },
    ),
  );

  return builder.build();
}

/**
 * Everything about the person, as distinct from the seat.
 *
 * Split out because it is asked twice: once when someone is rostered, and
 * again every time a flight's crew is read. A rating that has lapsed or a
 * delay that has overrun a duty since the assignment was made shows up on the
 * flight then, rather than waiting for the next person to try a change.
 */
export function evaluateCrewStanding(
  member: CrewMemberFacts,
  position: CrewRank,
  sector: SectorToCrew,
  context: Pick<AssignCrewContext, "policy">,
): Evaluation {
  const builder = new EvaluationBuilder();
  const { policy } = context;
  const name = crewDisplayName(member);
  const subject = resourceRef("crew_member", member.id, name);
  const duty = sectorDuty(sector, policy);
  const section = crewSection(position);

  // --- Can they work at all? ------------------------------------------------------
  if (!member.active) {
    builder.add(
      blocking(
        "CREW_UNAVAILABLE",
        `${name} is not active`,
        `${name} is no longer on the active roster and cannot fly ${sector.flightNumber}.`,
        { subject },
      ),
    );
  }

  for (const period of member.unavailability) {
    if (
      intervalsOverlap(
        { start: period.startsAt, end: period.endsAt },
        { start: duty.report, end: duty.release },
      )
    ) {
      builder.add(
        blocking(
          "CREW_UNAVAILABLE",
          `${ABSENCE[period.kind].title} ${periodSpan(period)}`,
          `${name} is ${ABSENCE[period.kind].phrase} ${periodSpan(period)} (${member.baseIata} calendar), which covers the duty ${sector.flightNumber} asks for, from ${stamp(duty.report)} to ${stamp(duty.release)}.`,
          { subject },
        ),
      );
    }
  }

  // --- Rated on this aeroplane? ------------------------------------------------------
  // Type ratings bind the flight deck. Cabin crew are qualified by their
  // safety training, which the checks below cover.
  if (section === "cockpit" && sector.aircraft) {
    const aircraft = sector.aircraft;
    const rating = member.typeRatings.find((item) => item.typeRating === aircraft.typeRating);
    const aircraftRef = resourceRef("aircraft", aircraft.id, aircraft.registration);

    if (!rating) {
      const held = member.typeRatings
        .filter((item) => heldOn(item.expiresOn, sector.serviceDate))
        .map((item) => item.typeRating);
      builder.add(
        blocking(
          "CREW_MISSING_TYPE_RATING",
          `Not rated on the ${aircraft.typeRating}`,
          `${sector.flightNumber} is flown by ${aircraft.registration}, ${article(aircraft.typeCode)} ${aircraft.typeCode}, which needs the ${aircraft.typeRating} type rating. ${name} ${
            held.length === 0
              ? "holds no current type rating"
              : `holds the ${listed(held)} rating${held.length === 1 ? "" : "s"} only`
          }.`,
          { subject, related: [aircraftRef] },
        ),
      );
    } else if (!heldOn(rating.expiresOn, sector.serviceDate)) {
      builder.add(
        blocking(
          "CREW_MISSING_TYPE_RATING",
          `${aircraft.typeRating} rating lapsed on ${rating.expiresOn}`,
          `${name}'s ${aircraft.typeRating} type rating expired on ${rating.expiresOn}, before ${sector.flightNumber} on ${sector.serviceDate}. ${aircraft.registration} (${aircraft.typeCode}) needs it current, and a lapsed rating is not a rating.`,
          { subject, related: [aircraftRef] },
        ),
      );
    }
  }

  // --- Current on the checks the section requires? -----------------------------------
  for (const code of policy.qualifications.required[section]) {
    const held = member.qualifications.find((item) => item.code === code);
    if (!held) {
      builder.add(
        blocking(
          "CREW_QUALIFICATION_EXPIRED",
          `No ${code} on record`,
          `${name} has no ${code} recorded. It is required to operate on the ${CREW_SECTION_LABELS[section].toLowerCase()}, and must be current on ${sector.serviceDate} for ${sector.flightNumber}.`,
          { subject },
        ),
      );
    } else if (!heldOn(held.expiresOn, sector.serviceDate)) {
      builder.add(
        blocking(
          "CREW_QUALIFICATION_EXPIRED",
          `${held.name} lapsed on ${held.expiresOn}`,
          `${name}'s ${held.name} (${code}) expired on ${held.expiresOn}, before ${sector.flightNumber} on ${sector.serviceDate}. It must be renewed before they operate.`,
          { subject },
        ),
      );
    }
  }

  // --- Already somewhere else? -------------------------------------------------------
  const others = member.roster.filter(
    (item) => item.status !== "cancelled" && item.flightId !== sector.flightId,
  );
  const block = { start: effectiveDeparture(sector), end: effectiveArrival(sector) };
  const overlapping = others.filter((item) =>
    intervalsOverlap(block, { start: effectiveDeparture(item), end: effectiveArrival(item) }),
  );

  for (const other of overlapping) {
    builder.add(
      blocking(
        "CREW_OVERLAPPING_DUTY",
        `Already on ${other.flightNumber}`,
        `${name} is rostered on ${other.flightNumber} (${other.originIata}-${other.destinationIata}) as ${positionLabel(other.position)} from ${clock(effectiveDeparture(other))} to ${stamp(effectiveArrival(other))}, which overlaps ${sector.flightNumber} from ${clock(block.start)} to ${stamp(block.end)}. Nobody flies two sectors at once.`,
        { subject, related: [resourceRef("flight", other.flightId, other.flightNumber)] },
      ),
    );
  }

  // --- Will they be in the right place? ----------------------------------------------
  // Only the sectors either side can answer it: where the person is when this
  // one starts is decided by the last sector before it, and where they need
  // to be afterwards by the first one after. With nothing before, they start
  // from home.
  const clear = others.filter((item) => !overlapping.includes(item));
  const before = clear
    .filter((item) => epochMs(effectiveArrival(item)) <= epochMs(block.start))
    .sort((a, b) => epochMs(effectiveArrival(a)) - epochMs(effectiveArrival(b)))
    .at(-1);
  const after = clear
    .filter((item) => epochMs(effectiveDeparture(item)) >= epochMs(block.end))
    .sort((a, b) => epochMs(effectiveDeparture(a)) - epochMs(effectiveDeparture(b)))
    .at(0);

  if (before && before.destinationIata !== sector.originIata) {
    builder.add(
      warning(
        "CREW_POSITIONING_REQUIRED",
        `In ${before.destinationIata} after ${before.flightNumber}`,
        `${name} lands in ${before.destinationIata} on ${before.flightNumber} at ${stamp(effectiveArrival(before))}, and ${sector.flightNumber} departs ${sector.originIata} at ${stamp(block.start)}. Nothing on the roster takes them to ${sector.originIata} in between.`,
        { subject, related: [resourceRef("flight", before.flightId, before.flightNumber)] },
      ),
    );
  } else if (!before && member.baseIata !== sector.originIata) {
    builder.add(
      warning(
        "CREW_BASE_MISMATCH",
        `Based at ${member.baseIata}, not ${sector.originIata}`,
        `${name} is based at ${member.baseIata}, and nothing on their roster brings them to ${sector.originIata} before ${sector.flightNumber} departs at ${stamp(block.start)}.`,
        { subject },
      ),
    );
  }

  if (after && after.originIata !== sector.destinationIata) {
    builder.add(
      warning(
        "CREW_POSITIONING_REQUIRED",
        `${after.flightNumber} departs ${after.originIata}, not ${sector.destinationIata}`,
        `${sector.flightNumber} leaves ${name} in ${sector.destinationIata}, but their next sector, ${after.flightNumber}, departs ${after.originIata} at ${stamp(effectiveDeparture(after))}.`,
        { subject, related: [resourceRef("flight", after.flightId, after.flightNumber)] },
      ),
    );
  }

  // --- How long a day does it make? ---------------------------------------------------
  const periods = dutyPeriods<RosteredCrewSector>(
    [...others, { ...sector, position, augmented: isAugmented(sector.aircraft, policy) }],
    policy,
  );
  const mine = periods.find((period) =>
    period.sectors.some((item) => item.flightId === sector.flightId),
  );
  if (mine && mine.minutes > mine.limitMinutes) {
    const first = mine.sectors[0] ?? sector;
    const last = mine.sectors.at(-1) ?? sector;
    const shortRest = mine.longestBreak
      ? ` The ${formatDuration(mine.longestBreak.minutes)} break after ${mine.longestBreak.after.flightNumber} is shorter than the ${formatDuration(policy.duty.minimumRestMinutes)} minimum rest, so it does not end the duty.`
      : "";
    builder.add(
      warning(
        "CREW_DUTY_LIMIT_EXCEEDED",
        `${formatDuration(mine.minutes)} duty, over the ${formatDuration(mine.limitMinutes)} limit`,
        `With ${sector.flightNumber}, ${name}'s duty runs from report at ${stamp(mine.report)} for ${first.flightNumber} to release at ${stamp(mine.release)} after ${last.flightNumber}: ${formatDuration(mine.minutes)} against ${formatDuration(mine.limitMinutes)}${
          mine.limitMinutes === policy.duty.augmentedMaxDutyMinutes
            ? " for an augmented crew"
            : ""
        }.${shortRest}`,
        {
          subject,
          related: mine.sectors
            .filter((item) => item.flightId !== sector.flightId)
            .map((item) => resourceRef("flight", item.flightId, item.flightNumber)),
        },
      ),
    );
  }

  return builder.build();
}

// --- Taking someone off --------------------------------------------------------------

/**
 * Removing one person from a flight.
 *
 * The mirror image of assigning, with one question of its own: what is left.
 * A position that removal empties is said out loud and acknowledged, because
 * a flight without a captain is not a flight that can operate.
 */
export function evaluateCrewRelease(
  member: { id: Id; firstName: string; lastName: string; rank: CrewRank },
  position: CrewRank,
  sector: SectorToCrew,
  context: {
    policy: OperationalPolicy;
    /** Everyone on the flight, the person coming off included. */
    crewOnFlight: readonly CrewOnFlight[];
    assignmentId: Id;
  },
): Evaluation {
  const builder = new EvaluationBuilder();
  const name = crewDisplayName(member);
  const flight = resourceRef("flight", sector.flightId, sector.flightNumber);

  if (hasDeparted(sector.status)) {
    return builder
      .add(
        blocking(
          "FLIGHT_ALREADY_DEPARTED",
          `${sector.flightNumber} has departed`,
          `${name} operated ${sector.flightNumber} as ${positionLabel(position)}. Who flew it is part of the record, and taking them off would rewrite it.`,
          { subject: flight },
        ),
      )
      .build();
  }

  if (sector.status !== "cancelled" && sector.aircraft) {
    const required = requiredComplement(sector.aircraft, context.policy);
    const need = required[position] ?? 0;
    const remaining = context.crewOnFlight.filter(
      (item) => item.assignmentId !== context.assignmentId && item.position === position,
    ).length;

    if (remaining < need) {
      builder.add(
        warning(
          "CREW_POSITION_UNFILLED",
          need === 1
            ? `${sector.flightNumber} is left without ${article(positionLabel(position))} ${positionLabel(position)}`
            : `${sector.flightNumber} is left with ${remaining} of ${need} ${positionLabel(position)}`,
          `Taking ${name} off leaves the ${positionLabel(position)} position on ${sector.flightNumber} ${
            need === 1 ? "empty" : `${need - remaining} short`
          }. ${sector.aircraft.registration} (${sector.aircraft.typeCode}) cannot operate the sector until it is filled.`,
          { subject: flight },
        ),
      );
      builder.expect(
        consequence(
          "alerts_raised",
          `${sector.flightNumber} raises an open-position alert until someone is rostered`,
          { count: 1 },
        ),
      );
    }
  }

  builder.expect(
    consequence("crew_released", `${name} comes off ${sector.flightNumber}`, {
      related: [resourceRef("crew_member", member.id, name)],
    }),
  );

  return builder.build();
}

/**
 * The alert a position left open raises.
 *
 * One wording whichever change left it open -- someone taken off, or an
 * absence recorded over the sector -- so the feed reads the same either way
 * and the scheduler sees the seat, not the cause, first.
 */
export function openPositionAlert(
  sector: {
    flightId: Id;
    flightNumber: string;
    originIata: string;
    destinationIata: string;
    serviceDate: LocalDate;
  },
  position: CrewRank,
  cause: string,
) {
  return {
    severity: "critical" as const,
    code: "CREW_POSITION_UNFILLED" as const,
    title: `${CREW_RANK_LABELS[position]} position open on ${sector.flightNumber}`,
    detail: `${cause} The ${positionLabel(position)} position on ${sector.flightNumber} ${sector.originIata}-${sector.destinationIata} on ${sector.serviceDate} stays open until someone is rostered into it.`,
    resource: resourceRef("flight", sector.flightId, sector.flightNumber),
  };
}

// --- Changing the aircraft under a crew -------------------------------------------------

export interface CrewForFit {
  crewMemberId: Id;
  firstName: string;
  lastName: string;
  rank: CrewRank;
  position: CrewRank;
  typeRatings: readonly CrewTypeRatingFacts[];
}

export interface CrewFitContext {
  serviceDate: LocalDate;
  /** Who is rostered on the sector now. */
  assigned: readonly CrewForFit[];
  /** The airframe on the sector now, if any. */
  current: ComplementFacts | null;
}

/**
 * Whether the crew already rostered on a sector can fly a different airframe.
 *
 * An aircraft swap is a crew change too: a captain rated on the A320 does not
 * come with the A330, and an A330 needs a relief pilot and two more cabin
 * crew. The rating is a block -- the result would be an assignment the rules
 * refuse -- and the extra positions a warning, because a swap is often how the
 * gap is found and the crew follows.
 *
 * Only what the swap changes is said. A sector that was already short of a
 * purser does not become a finding about the new airframe.
 */
export function evaluateCrewFit(
  aircraft: CrewedAircraft,
  sector: { flightId: Id; flightNumber: string },
  crew: CrewFitContext,
  policy: OperationalPolicy,
): Evaluation {
  const builder = new EvaluationBuilder();
  if (crew.assigned.length === 0) return builder.build();

  const aircraftRef = resourceRef("aircraft", aircraft.id, aircraft.registration);

  for (const person of crew.assigned) {
    if (crewSection(person.position) !== "cockpit") continue;
    const rating = person.typeRatings.find(
      (item) =>
        item.typeRating === aircraft.typeRating && heldOn(item.expiresOn, crew.serviceDate),
    );
    if (rating) continue;

    const name = crewDisplayName(person);
    const held = person.typeRatings
      .filter((item) => heldOn(item.expiresOn, crew.serviceDate))
      .map((item) => item.typeRating);
    builder.add(
      blocking(
        "CREW_MISSING_TYPE_RATING",
        `${name} is not rated on the ${aircraft.typeRating}`,
        `${name} is rostered as ${positionLabel(person.position)} on ${sector.flightNumber}. ${aircraft.registration} is ${article(aircraft.typeCode)} ${aircraft.typeCode}, flown on the ${aircraft.typeRating} rating, and ${name} ${
          held.length === 0 ? "holds no current rating" : `holds the ${listed(held)} rating`
        }. Change the flight deck first, or choose an airframe they are rated on.`,
        {
          subject: resourceRef("crew_member", person.crewMemberId, name),
          related: [aircraftRef, resourceRef("flight", sector.flightId, sector.flightNumber)],
        },
      ),
    );
  }

  const next = requiredComplement(aircraft, policy);
  const previous = crew.current ? requiredComplement(crew.current, policy) : null;
  const shortfall: Partial<Record<CrewRank, number>> = {};
  for (const position of CREW_RANKS) {
    const held = crew.assigned.filter((item) => item.position === position).length;
    const shortNow = previous ? Math.max(0, (previous[position] ?? 0) - held) : 0;
    const shortAfter = Math.max(0, (next[position] ?? 0) - held);
    if (shortAfter > shortNow) shortfall[position] = shortAfter - shortNow;
  }

  if (Object.keys(shortfall).length > 0) {
    builder.add(
      warning(
        "CREW_COMPLEMENT_INSUFFICIENT",
        `${aircraft.registration} needs more crew than ${sector.flightNumber} has`,
        `${aircraft.registration} (${aircraft.typeCode}, ${aircraft.seatCapacity} seats) needs ${describeComplement(next)}. The crew rostered on ${sector.flightNumber} is ${describeComplement(shortfall)} short of that.`,
        { subject: resourceRef("flight", sector.flightId, sector.flightNumber) },
      ),
    );
  }

  return builder.build();
}

// --- Recording an absence ----------------------------------------------------------------

/** A sector the absence reaches, as the recording reads it. */
export interface AffectedSector extends RosteredCrewSector {
  assignmentId: Id;
}

/**
 * Recording that someone cannot work for a stretch of days.
 *
 * An assignment the rules would now refuse is not left standing: the person
 * comes off every sector the absence covers, and each sector raises an alert
 * for the position it leaves open. That is said before it happens and
 * acknowledged, so it is a decision the scheduler made rather than one the
 * system made for them. Sectors already flown are not touched.
 */
export function evaluateRecordUnavailability(
  member: { id: Id; firstName: string; lastName: string; rank: CrewRank },
  period: {
    kind: CrewUnavailabilityKind;
    startsOn: LocalDate;
    endsOn: LocalDate;
  },
  affected: readonly AffectedSector[],
): Evaluation {
  const builder = new EvaluationBuilder();
  const name = crewDisplayName(member);
  const subject = resourceRef("crew_member", member.id, name);

  if (affected.length > 0) {
    const flights = affected.map((item) => item.flightNumber);
    builder.add(
      warning(
        "CREW_UNAVAILABLE",
        `${counted(affected.length, "rostered sector")} in this period`,
        `${name} is rostered on ${listed(flights.slice(0, 4))}${
          flights.length > 4 ? ` and ${flights.length - 4} more` : ""
        } ${periodSpan(period)}. Recording this takes them off ${
          affected.length === 1 ? "it" : "each of them"
        }, and every sector left short raises an alert until someone is rostered.`,
        {
          subject,
          related: affected
            .slice(0, 10)
            .map((item) => resourceRef("flight", item.flightId, item.flightNumber)),
        },
      ),
    );
    builder.expect(
      consequence("crew_released", `${name} comes off ${counted(affected.length, "sector")}`, {
        count: affected.length,
      }),
      consequence("alerts_raised", `An open-position alert for each sector`, {
        count: affected.length,
      }),
    );
  }

  builder.expect(
    consequence(
      "crew_availability_changed",
      `${name} shows as ${ABSENCE[period.kind].phrase} ${periodSpan(period)} and cannot be rostered then`,
      { related: [subject] },
    ),
  );

  return builder.build();
}

/** Withdrawing an absence: nothing is refused, and nobody is put back on a flight. */
export function evaluateWithdrawUnavailability(
  member: { id: Id; firstName: string; lastName: string; rank: CrewRank },
  period: { kind: CrewUnavailabilityKind; startsOn: LocalDate; endsOn: LocalDate },
): Evaluation {
  const name = crewDisplayName(member);
  return new EvaluationBuilder()
    .expect(
      consequence(
        "crew_availability_changed",
        `${name} can be rostered ${periodSpan(period)} again. Sectors they came off stay as they are.`,
        { related: [resourceRef("crew_member", member.id, name)] },
      ),
    )
    .build();
}
