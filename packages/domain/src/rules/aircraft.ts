import type {
  AircraftBodyType,
  AircraftServiceability,
  CabinClass,
  Id,
  Instant,
} from "@airsoko/contracts";
import {
  CABIN_CLASSES,
  CABIN_CLASS_LABELS,
  SERVICEABILITY_LABELS,
  UNSERVICEABLE,
} from "@airsoko/contracts";
import { EvaluationBuilder, blocking, consequence, resourceRef, warning } from "../intent.ts";
import type { Evaluation } from "../intent.ts";
import { distanceNm } from "../geo.ts";
import { counted, grouped, listed } from "../format.ts";
import {
  seatChange,
  type FlightSeating,
  type LayoutSeat,
  type SeatChange,
  type UnseatedPassenger,
} from "../inventory.ts";
import { epochMs, gapMinutes, intervalsOverlap, minutesBetween } from "../time.ts";
import { maintenanceStanding, type MaintenanceLimits } from "../fleet.ts";
import type { OperationalPolicy } from "../policy.ts";
import { evaluateCrewFit, type CrewFitContext } from "./crew.ts";

/**
 * Whether a given airframe may fly a given sector.
 *
 * Phase 2's gate is that an unavailable aircraft is never *silently*
 * assignable, so the rule lands here now, tested, ahead of the Phase 3 screens
 * that will call it. Everything is pure: the caller gathers the facts, this
 * decides, and nothing is written.
 *
 * The order below is the order a controller would think in -- can it fly at
 * all, is it already busy, can it physically get there, will it hold the
 * passengers.
 */

export interface CandidateAircraft {
  id: Id;
  registration: string;
  serviceability: AircraftServiceability;
  typeCode: string;
  /** The licence endorsement the type is flown on: "A320" for an A319. */
  typeRating: string;
  bodyType: AircraftBodyType;
  rangeNm: number;
  minimumTurnaroundMinutes: number;
  /** Total installed seats, summed from the cabins. Never a stored figure. */
  seatCapacity: number;
  seatsByCabin: Readonly<Record<string, number>>;
  totalHours: number;
  totalCycles: number;
  maintenance: MaintenanceLimits;
}

export interface SectorToFly {
  flightId: Id;
  flightNumber: string;
  originIata: string;
  destinationIata: string;
  origin: { latitude: number; longitude: number };
  destination: { latitude: number; longitude: number };
  scheduledDeparture: Instant;
  scheduledArrival: Instant;
  /** Seats already sold, by cabin, as the inventory kernel counts them. */
  soldByCabin: Readonly<Record<string, number>>;
  /**
   * The type the recurring schedule plans this sector on, when it came from
   * one. Absent for an ad-hoc flight, which is planned on nothing.
   */
  plannedTypeCode?: string;
  /**
   * The airframe flying the sector now. A shortfall it already has is one a
   * change carries over rather than makes (decision 51). Absent or null for a
   * sector with no airframe, which has nothing to carry over.
   */
  currentAircraft?: {
    id: Id;
    registration: string;
    seatsByCabin: Readonly<Record<string, number>>;
  } | null;
  /**
   * The passengers and blocks holding a seat on the sector. A change carries
   * them onto the new airframe by seat label; without them the rule says
   * nothing about seats.
   */
  seating?: FlightSeating;
}

/** Another sector the same airframe is already committed to. */
export interface ExistingCommitment {
  flightId: Id;
  flightNumber: string;
  originIata: string;
  destinationIata: string;
  departure: Instant;
  arrival: Instant;
}

export interface MaintenanceWindow {
  id: Id;
  checkType: string;
  start: Instant;
  end: Instant;
}

export interface AssignAircraftContext {
  now: Instant;
  policy: OperationalPolicy;
  /** Sectors this airframe already flies, excluding the one being assigned. */
  commitments: readonly ExistingCommitment[];
  /** Planned hangar time for this airframe. */
  maintenanceWindows: readonly MaintenanceWindow[];
  /**
   * The crew already rostered on the sector. When given, the swap is judged
   * against them too: a new airframe must be one the flight deck is rated on,
   * and its complement may ask for more people than are rostered.
   */
  crew?: CrewFitContext;
  /**
   * The candidate's physical seats, for carrying the sector's seating onto it.
   * Given whenever the sector has someone or something in a seat.
   */
  layout?: readonly LayoutSeat[];
}

export function evaluateAircraftAssignment(
  aircraft: CandidateAircraft,
  sector: SectorToFly,
  context: AssignAircraftContext,
): Evaluation {
  const builder = new EvaluationBuilder();
  const subject = resourceRef("aircraft", aircraft.id, aircraft.registration);
  const { policy } = context;

  // --- Can it fly at all? --------------------------------------------------
  if (UNSERVICEABLE.includes(aircraft.serviceability as (typeof UNSERVICEABLE)[number])) {
    builder.add(
      blocking(
        "AIRCRAFT_UNAVAILABLE",
        `${aircraft.registration} is ${SERVICEABILITY_LABELS[aircraft.serviceability].toLowerCase()}`,
        `${aircraft.registration} is marked ${SERVICEABILITY_LABELS[aircraft.serviceability].toLowerCase()} and cannot be assigned to ${sector.flightNumber}. Return it to service first, or choose another airframe.`,
        { subject },
      ),
    );
  }

  // --- Is it already busy? -------------------------------------------------
  const sectorWindow = { start: sector.scheduledDeparture, end: sector.scheduledArrival };

  const overlapping: ExistingCommitment[] = [];
  const clear: ExistingCommitment[] = [];

  for (const commitment of context.commitments) {
    if (
      intervalsOverlap(sectorWindow, { start: commitment.departure, end: commitment.arrival })
    ) {
      overlapping.push(commitment);
    } else {
      clear.push(commitment);
    }
  }

  for (const commitment of overlapping) {
    builder.add(
      blocking(
        "AIRCRAFT_OVERLAPPING_ASSIGNMENT",
        `Already flying ${commitment.flightNumber}`,
        `${aircraft.registration} is committed to ${commitment.flightNumber} (${commitment.originIata}-${commitment.destinationIata}) between ${commitment.departure.slice(11, 16)}Z and ${commitment.arrival.slice(11, 16)}Z, which overlaps ${sector.flightNumber}.`,
        {
          subject,
          related: [resourceRef("flight", commitment.flightId, commitment.flightNumber)],
        },
      ),
    );
  }

  // Touching intervals are not an overlap -- they are a turnaround question,
  // which is a different finding with a different fix.
  //
  // Only the two *adjacent* sectors can answer it. An earlier version compared
  // the new sector against every commitment in the window, which meant a tail
  // flying a normal day raised "cannot be in two places" against each of its
  // own sectors eighteen hours away -- and no aircraft in a rotation could ever
  // be assigned to anything. Where the aeroplane is when this sector starts is
  // decided by the last flight before it, and where it needs to be afterwards
  // by the first flight after it; everything else is downstream of those two.
  const before = clear
    .filter((commitment) => epochOrder(commitment.arrival, sector.scheduledDeparture))
    .sort((a, b) => epochMs(a.arrival) - epochMs(b.arrival))
    .at(-1);

  const after = clear
    .filter((commitment) => !epochOrder(commitment.arrival, sector.scheduledDeparture))
    .sort((a, b) => epochMs(a.departure) - epochMs(b.departure))
    .at(0);

  for (const [commitment, isBefore] of [
    [before, true],
    [after, false],
  ] as const) {
    if (!commitment) continue;

    const commitmentWindow = { start: commitment.departure, end: commitment.arrival };
    const gap = isBefore
      ? gapMinutes(commitmentWindow, sectorWindow)
      : gapMinutes(sectorWindow, commitmentWindow);

    const arrivesAt = isBefore ? commitment.destinationIata : sector.destinationIata;
    const departsFrom = isBefore ? sector.originIata : commitment.originIata;

    if (arrivesAt !== departsFrom) {
      builder.add(
        blocking(
          "AIRCRAFT_IMPOSSIBLE_REPOSITIONING",
          `Cannot be in two places`,
          `${aircraft.registration} is at ${arrivesAt} after ${isBefore ? commitment.flightNumber : sector.flightNumber}, but ${isBefore ? sector.flightNumber : commitment.flightNumber} departs from ${departsFrom} ${Math.round(gap)} minutes later. Add a positioning sector or choose another airframe.`,
          {
            subject,
            related: [resourceRef("flight", commitment.flightId, commitment.flightNumber)],
          },
        ),
      );
      continue;
    }

    const minimum = aircraft.minimumTurnaroundMinutes;
    if (gap < minimum) {
      builder.add(
        blocking(
          "AIRCRAFT_INSUFFICIENT_TURNAROUND",
          `Only ${Math.round(gap)} minutes on the ground`,
          `A ${aircraft.typeCode} needs ${minimum} minutes between sectors at ${arrivesAt}. This leaves ${Math.round(gap)}.`,
          {
            subject,
            related: [resourceRef("flight", commitment.flightId, commitment.flightNumber)],
          },
        ),
      );
    } else if (gap < minimum + policy.turnaround.warnWithinMinutes) {
      builder.add(
        warning(
          "AIRCRAFT_INSUFFICIENT_TURNAROUND",
          `Tight turnaround at ${arrivesAt}`,
          `${Math.round(gap)} minutes on the ground against a ${minimum}-minute minimum. Any inbound delay will push ${sector.flightNumber}.`,
          {
            subject,
            related: [resourceRef("flight", commitment.flightId, commitment.flightNumber)],
          },
        ),
      );
    }
  }

  // --- Is it in the hangar when this flies? --------------------------------
  for (const window of context.maintenanceWindows) {
    if (intervalsOverlap(sectorWindow, { start: window.start, end: window.end })) {
      builder.add(
        blocking(
          "MAINTENANCE_LIMIT_EXCEEDED",
          `In maintenance during this sector`,
          `${aircraft.registration} has a ${window.checkType.replace(/_/g, " ")} scheduled from ${window.start.slice(0, 16).replace("T", " ")}Z to ${window.end.slice(0, 16).replace("T", " ")}Z, which covers ${sector.flightNumber}.`,
          { subject },
        ),
      );
    }
  }

  // --- Will the airframe reach the destination? ----------------------------
  const distance = distanceNm(sector.origin, sector.destination);
  const usableRange = aircraft.rangeNm * policy.range.usableFraction;

  if (distance > usableRange) {
    builder.add(
      blocking(
        "AIRCRAFT_RANGE_INSUFFICIENT",
        `${sector.originIata}-${sector.destinationIata} is beyond this type's range`,
        `${grouped(distance)} nm against ${grouped(usableRange)} nm usable for a ${aircraft.typeCode} (${Math.round(policy.range.usableFraction * 100)}% of a published ${grouped(aircraft.rangeNm)} nm).`,
        { subject },
      ),
    );
  } else if (
    distance >
    aircraft.rangeNm * policy.range.warnWithinFraction * policy.range.usableFraction
  ) {
    builder.add(
      warning(
        "AIRCRAFT_RANGE_INSUFFICIENT",
        `Close to the range limit`,
        `${grouped(distance)} nm leaves little margin against ${grouped(usableRange)} nm usable. Headwinds or a diversion would make this marginal.`,
        { subject },
      ),
    );
  }

  // --- Will it hold the passengers already sold? ---------------------------
  // Judged against the airframe on the sector now. A change that leaves more
  // passengers without a seat than today is refused: it makes the shortfall,
  // or makes it deeper. One that leaves no more than today carries over a
  // shortfall the flight already has, and is a warning -- an oversold flight
  // can still take a tail the size of its own. A sector with no airframe has
  // nothing to carry over, so any shortfall is the change's own (decision 51).
  // The airframe already on the sector changes nothing about its seats: when
  // it is offered again to carry it onto the return leg, the leg's capacity
  // is the question, not this sector's.
  const current = sector.currentAircraft ?? null;
  const changesAirframe = current?.id !== aircraft.id;
  const totalSold = changesAirframe ? seatTotal(sector.soldByCabin) : 0;
  const totalShort = Math.max(0, totalSold - aircraft.seatCapacity);
  const currentCapacity = current ? seatTotal(current.seatsByCabin) : 0;
  const totalShortNow = current ? Math.max(0, totalSold - currentCapacity) : 0;

  if (totalShort > totalShortNow) {
    const deeper =
      current && totalShortNow > 0
        ? ` ${current.registration} has ${currentCapacity}, ${totalShortNow} short already.`
        : "";
    builder.add(
      blocking(
        "AIRCRAFT_CAPACITY_BELOW_SOLD",
        `${totalShort} passengers more than seats`,
        `${sector.flightNumber} has ${totalSold} seats sold; ${aircraft.registration} has ${aircraft.seatCapacity}.${deeper} Offloading passengers is not something this system will do implicitly.`,
        { subject },
      ),
    );
  } else if (current && totalShort > 0) {
    builder.add(
      warning(
        "AIRCRAFT_CAPACITY_BELOW_SOLD",
        `Still ${totalShort} passengers more than seats`,
        `${sector.flightNumber} has ${totalSold} seats sold; ${aircraft.registration} has ${aircraft.seatCapacity}, and ${current.registration} has ${currentCapacity} now. The change carries the shortfall over without adding to it, and those passengers still need moving to another cabin or flight.`,
        { subject },
      ),
    );
  }

  // Then each cabin, front to back, with its own shortfall. A spare business
  // seat does not seat an economy passenger (decision 50), so the total above
  // can pass while a cabin cannot take its passengers. And how many people to
  // move out of which cabin is the number an operator acts on.
  for (const cabin of changesAirframe ? cabinsFrontToBack(sector.soldByCabin) : []) {
    const sold = sector.soldByCabin[cabin] ?? 0;
    const seats = aircraft.seatsByCabin[cabin] ?? 0;
    if (sold <= seats) continue;

    const name = cabinName(cabin);
    const shortfall = sold - seats;
    const shortNow = current ? Math.max(0, sold - (current.seatsByCabin[cabin] ?? 0)) : 0;
    const against =
      seats === 0
        ? `${aircraft.registration} has no ${name.toLowerCase()} cabin, and ${sector.flightNumber} has ${sold} seats sold in ${name.toLowerCase()}.`
        : `${aircraft.registration} has ${seats} ${name.toLowerCase()} seats against ${sold} sold on ${sector.flightNumber}, ${shortfall} short.`;

    if (shortfall > shortNow) {
      const deeper =
        current && shortNow > 0
          ? ` ${current.registration} is ${shortNow} short there already.`
          : "";
      builder.add(
        blocking(
          "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD",
          `${name}: ${shortfall} passengers more than seats`,
          `${against}${deeper} Those passengers need moving to another cabin or flight before this change can stand.`,
          { subject },
        ),
      );
    } else if (current) {
      builder.add(
        warning(
          "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD",
          `${name}: still ${shortfall} passengers more than seats`,
          `${against} ${current.registration} is ${shortNow} short there now, so the change carries the shortfall over without adding to it. Those passengers still need moving to another cabin or flight.`,
          { subject },
        ),
      );
    }
  }

  // --- Where does everyone sit? --------------------------------------------
  // Seats follow their label, within the cabin booked (decision 50). Nobody is
  // moved to a seat they did not choose: whoever the new airframe cannot seat
  // keeps their seat number and is named, and re-seating them is a decision of
  // its own. A block follows its label the same way, or is lifted.
  const seated = seatChangeOnto(aircraft, sector, context);
  if (seated) {
    const flight = resourceRef("flight", sector.flightId, sector.flightNumber);
    const unseated = seated.unseated.length;
    if (unseated > 0) {
      builder.add(
        warning(
          "SEAT_ASSIGNMENTS_ORPHANED",
          `${counted(unseated, "passenger")} on ${sector.flightNumber} to re-seat`,
          describeUnseated(aircraft.registration, seated.unseated),
          { subject: flight, related: [subject] },
        ),
      );
      const keeping = seated.seated.length;
      builder.expect(
        consequence(
          "seat_assignments_cleared",
          `${counted(unseated, "passenger")} on ${sector.flightNumber} ${losesSeats(unseated)}${
            keeping > 0
              ? `; ${keeping} ${keeping === 1 ? "keeps" : "keep"} the same seat on ${aircraft.registration}`
              : ""
          }`,
          { count: unseated, related: [flight] },
        ),
      );
    }

    const lifted = seated.blocksLifted;
    if (lifted.length > 0) {
      builder.expect(
        consequence(
          "seat_blocks_lifted",
          `${counted(lifted.length, "seat block")} on ${sector.flightNumber} ${lifted.length === 1 ? "is" : "are"} lifted, with no seat to stand on: ${listed(
            lifted.map((block) => block.seatLabel),
          )}`,
          { count: lifted.length, related: [flight] },
        ),
      );
    }
  }

  // --- Is it the type the schedule was planned on? -------------------------
  // A warning, never a block. Substituting an A319 for an A320 is an ordinary
  // day's work; it is worth saying because capacity, crew complement and the
  // published cabin all move with it.
  if (sector.plannedTypeCode && sector.plannedTypeCode !== aircraft.typeCode) {
    builder.add(
      warning(
        "AIRCRAFT_TYPE_MISMATCH_WITH_SCHEDULE",
        `${sector.flightNumber} is planned on a ${sector.plannedTypeCode}`,
        `${aircraft.registration} is a ${aircraft.typeCode}. The sector still operates, but its capacity becomes ${aircraft.seatCapacity} seats and the crew complement is worked out against the substitute rather than the plan.`,
        { subject },
      ),
    );
  }

  // --- Can the rostered crew fly it? -----------------------------------------
  // Cross-module rule 5: an aircraft change must still suit the people
  // rostered to fly it, by rating and by complement.
  if (context.crew) {
    builder.merge(
      evaluateCrewFit(
        aircraft,
        { flightId: sector.flightId, flightNumber: sector.flightNumber },
        context.crew,
        policy,
      ),
    );
  }

  // --- Is a check about to come due? ---------------------------------------
  const standing = maintenanceStanding(aircraft.maintenance, context.now, policy);
  if (standing.urgency === "exceeded") {
    builder.add(
      blocking(
        "MAINTENANCE_LIMIT_EXCEEDED",
        `Maintenance limit passed`,
        `${aircraft.registration}: ${standing.summary}`,
        { subject },
      ),
    );
  } else if (standing.urgency === "approaching") {
    builder.add(
      warning(
        "MAINTENANCE_LIMIT_APPROACHING",
        `Maintenance due soon`,
        `${aircraft.registration}: ${standing.summary} Flying this sector brings it closer.`,
        { subject },
      ),
    );
  }

  builder.expect(
    consequence(
      "aircraft_assigned",
      `${aircraft.registration} operates ${sector.flightNumber} (${sector.originIata}-${sector.destinationIata})`,
    ),
    consequence(
      "capacity_changed",
      `Capacity becomes ${aircraft.seatCapacity} seats: ${describeCabins(aircraft.seatsByCabin)}`,
    ),
  );

  return builder.build();
}

/**
 * The other half of an out-and-back, as the assignment reads it.
 *
 * `context.commitments` is the caller's to assemble, and it must already carry
 * the outbound sector: the whole point of pairing the legs is that the rule
 * sees the turnaround between them, and the outbound is not yet a commitment
 * of this airframe in any table when the question is asked.
 */
export interface ReturnLegToFly {
  sector: SectorToFly;
  context: AssignAircraftContext;
  /** The airframe standing on the return leg now, when it is not this one. */
  displacing: { id: Id; registration: string } | null;
}

/**
 * One airframe, both legs of the turn.
 *
 * An out-and-back is two sectors and one aeroplane. Re-equipping only the
 * outbound is how a rotation ends up split between two tails -- the aeroplane
 * flies out and something else has to bring the service home -- so assigning
 * the outbound offers the return leg alongside, the way filing a route files
 * its pair (decision 33).
 *
 * The second sector is judged on its own terms rather than assumed to inherit
 * the first's verdict: the return leg has its own timing, its own turnaround
 * either side, and its own hangar time to miss. A finding the two sectors word
 * identically -- a check coming due, which is a fact about the aeroplane -- is
 * said once. A finding that names its sector is said about each, because those
 * are two statements about two flights, and an operator reading "refused on the
 * outbound" should not have to assume the return leg was refused too.
 *
 * With no return leg, or with the operator declining it, this is the single
 * sector's evaluation and nothing more.
 */
export function evaluateRotationAssignment(
  aircraft: CandidateAircraft,
  outbound: { sector: SectorToFly; context: AssignAircraftContext },
  returnLeg: ReturnLegToFly | null,
): Evaluation {
  const first = evaluateAircraftAssignment(aircraft, outbound.sector, outbound.context);
  if (!returnLeg) return first;

  const second = evaluateAircraftAssignment(aircraft, returnLeg.sector, returnLeg.context);
  const builder = new EvaluationBuilder().merge(first);

  const said = new Set(first.findings.map(findingPrint));
  builder.add(...second.findings.filter((finding) => !said.has(findingPrint(finding))));

  const expected = new Set(first.consequences.map((item) => `${item.kind}|${item.summary}`));
  builder.expect(
    ...second.consequences.filter((item) => !expected.has(`${item.kind}|${item.summary}`)),
  );

  // Taking the return leg off another tail is a second aeroplane's day
  // changing, which is exactly the kind of thing an operator acknowledges
  // rather than discovers afterwards.
  if (returnLeg.displacing) {
    const leg = returnLeg.sector;
    builder
      .add(
        warning(
          "AIRCRAFT_RETURN_LEG_DISPLACED",
          `${returnLeg.displacing.registration} comes off ${leg.flightNumber}`,
          `${leg.flightNumber} (${leg.originIata}-${leg.destinationIata}) is flown by ${returnLeg.displacing.registration}. Carrying ${aircraft.registration} onto the return leg takes it off, and that sector has no airframe until one is assigned.`,
          {
            subject: resourceRef("flight", leg.flightId, leg.flightNumber),
            related: [
              resourceRef(
                "aircraft",
                returnLeg.displacing.id,
                returnLeg.displacing.registration,
              ),
            ],
          },
        ),
      )
      .expect(
        consequence(
          "aircraft_released",
          `${returnLeg.displacing.registration} needs another sector or none: it no longer flies ${leg.flightNumber}`,
          {
            related: [
              resourceRef(
                "aircraft",
                returnLeg.displacing.id,
                returnLeg.displacing.registration,
              ),
            ],
          },
        ),
      );
  }

  return builder.build();
}

/** Two findings are the same finding when they say the same thing. */
function findingPrint(finding: {
  code: string;
  severity: string;
  title: string;
  detail: string;
}) {
  return `${finding.code}|${finding.severity}|${finding.title}|${finding.detail}`;
}

function isCabinClass(cabin: string): cabin is CabinClass {
  return (CABIN_CLASSES as readonly string[]).includes(cabin);
}

/** "Business", "Premium Economy": a cabin as the review names it. */
function cabinName(cabin: string): string {
  return isCabinClass(cabin) ? CABIN_CLASS_LABELS[cabin] : cabin.replace(/_/g, " ");
}

/**
 * The cabins in a by-cabin figure, front of the aeroplane to the back. The
 * figure's own key order is whatever order the coupons were counted in.
 */
function cabinsFrontToBack(byCabin: Readonly<Record<string, number>>): string[] {
  const rank = (cabin: string) =>
    isCabinClass(cabin) ? CABIN_CLASSES.indexOf(cabin) : CABIN_CLASSES.length;
  return Object.keys(byCabin).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

function seatTotal(seatsByCabin: Readonly<Record<string, number>>): number {
  return Object.values(seatsByCabin).reduce((sum, seats) => sum + seats, 0);
}

/**
 * The seats on the sector carried onto the candidate, or null when there is
 * nothing to carry: no seating given, or the airframe is the one already
 * flying it, whose seats stay as they are.
 */
function seatChangeOnto(
  aircraft: CandidateAircraft,
  sector: SectorToFly,
  context: AssignAircraftContext,
): SeatChange | null {
  if (!sector.seating || !context.layout) return null;
  if (sector.currentAircraft?.id === aircraft.id) return null;
  return seatChange(sector.seating, context.layout, Boolean(sector.currentAircraft));
}

/** "lose their seats and keep their seat numbers", agreeing with how many. */
function losesSeats(count: number): string {
  return count === 1
    ? "loses their seat and keeps their seat number"
    : "lose their seats and keep their seat numbers";
}

/** The labels of a group, as a sentence: the first few, and how many more. */
function someLabels(labels: readonly string[], shown = 6): string {
  if (labels.length <= shown) return listed(labels);
  return `${labels.slice(0, shown).join(", ")} and ${labels.length - shown} more`;
}

/** Why each passenger has no seat, grouped by reason, and who has checked in for theirs. */
function describeUnseated(
  registration: string,
  unseated: readonly UnseatedPassenger[],
): string {
  const labels = (reason: UnseatedPassenger["reason"]) =>
    unseated
      .filter((passenger) => passenger.reason === reason)
      .map((passenger) => passenger.seatLabel);

  const reasons = [
    [labels("cabin_changed"), `In another cabin on ${registration}`],
    [labels("missing"), `Not on ${registration} at all`],
    [labels("unserviceable"), `Unserviceable on ${registration}`],
    [labels("taken"), "Taken by a passenger ahead of them"],
  ] as const;
  const why = reasons
    .filter(([group]) => group.length > 0)
    .map(([group, reason]) => `${reason}: ${someLabels(group)}.`);

  const checkedIn = unseated.filter((passenger) => passenger.checkedIn).length;
  const boarding =
    checkedIn === 0
      ? []
      : checkedIn === unseated.length
        ? [
            unseated.length === 1
              ? "They have checked in, with the seat on a boarding pass."
              : "All of them have checked in, with the seat on a boarding pass.",
          ]
        : [
            `${checkedIn} of them ${checkedIn === 1 ? "has" : "have"} checked in, with the seat on a boarding pass.`,
          ];

  return [
    `${registration} has no seat for them at the seat numbers they hold.`,
    ...why,
    ...boarding,
    "They stay booked and keep their seat numbers until someone re-seats them.",
  ].join(" ");
}

function describeCabins(seatsByCabin: Readonly<Record<string, number>>): string {
  return Object.entries(seatsByCabin)
    .map(([cabin, seats]) => `${seats} ${cabin.replace(/_/g, " ")}`)
    .join(", ");
}

/** True when `first` is at or before `second`. */
function epochOrder(first: Instant, second: Instant): boolean {
  return minutesBetween(first, second) >= 0;
}

/**
 * Withdrawing an airframe from service.
 *
 * Separate from assignment because the question is the mirror image: not "may
 * this aircraft fly that sector" but "what breaks if it flies nothing".
 */
export function evaluateWithdrawAircraft(
  aircraft: Pick<CandidateAircraft, "id" | "registration">,
  serviceability: AircraftServiceability,
  upcoming: readonly ExistingCommitment[],
): Evaluation {
  const builder = new EvaluationBuilder();
  const subject = resourceRef("aircraft", aircraft.id, aircraft.registration);

  if (upcoming.length > 0) {
    builder.add(
      warning(
        "AIRCRAFT_UNAVAILABLE",
        `${upcoming.length} scheduled sector${upcoming.length === 1 ? "" : "s"} lose their aircraft`,
        `${aircraft.registration} is assigned to ${upcoming
          .slice(0, 3)
          .map((flight) => flight.flightNumber)
          .join(
            ", ",
          )}${upcoming.length > 3 ? ` and ${upcoming.length - 3} more` : ""}. Marking it ${SERVICEABILITY_LABELS[serviceability].toLowerCase()} leaves those flights without an airframe until one is re-assigned.`,
        {
          subject,
          related: upcoming
            .slice(0, 10)
            .map((flight) => resourceRef("flight", flight.flightId, flight.flightNumber)),
        },
      ),
    );

    builder.expect(
      consequence(
        "aircraft_released",
        `${upcoming.length} sectors need a replacement airframe`,
        {
          count: upcoming.length,
        },
      ),
      consequence("alerts_raised", "Each affected flight raises an unassigned-aircraft alert", {
        count: upcoming.length,
      }),
    );
  }

  builder.expect(
    consequence(
      "map_visibility_changed",
      `${aircraft.registration} stops appearing as available in assignment pickers`,
    ),
  );

  return builder.build();
}
