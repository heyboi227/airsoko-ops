import { z } from "zod";
import {
  CABIN_RANKS,
  COCKPIT_RANKS,
  crewDutyStatusSchema,
  crewRankSchema,
  crewSectionSchema,
  crewUnavailabilityKindSchema,
  flightStatusSchema,
  type CrewDutyStatus,
  type CrewRank,
  type CrewSection,
  type CrewUnavailabilityKind,
} from "./enums.ts";
import {
  flightNumberSchema,
  iataAirportCodeSchema,
  idSchema,
  instantSchema,
  localDateSchema,
} from "./primitives.ts";
import { mutationPreviewSchema, ruleFindingSchema } from "./rules.ts";

/**
 * Crew: who may fly what, when they are free to, and who is on each flight.
 *
 * Three things a reader might expect to be stored are not. A crew member's
 * duty status is derived from their roster and their unavailability periods,
 * a duty period is derived from the flights it covers, and a flight's required
 * complement is derived from the airframe flying it. Each would otherwise be a
 * second copy of a fact the flights already state, and would be wrong the
 * first time a flight was delayed. See docs/DECISIONS.md, decisions 39 to 43.
 */

// --- Vocabulary ---------------------------------------------------------------

export const CREW_RANK_LABELS: Readonly<Record<CrewRank, string>> = {
  captain: "Captain",
  first_officer: "First officer",
  relief_pilot: "Relief pilot",
  purser: "Purser",
  senior_cabin_crew: "Senior cabin crew",
  cabin_crew: "Cabin crew",
};

/** As a roster prints them. */
export const CREW_RANK_SHORT: Readonly<Record<CrewRank, string>> = {
  captain: "CPT",
  first_officer: "FO",
  relief_pilot: "RP",
  purser: "PUR",
  senior_cabin_crew: "SCC",
  cabin_crew: "CC",
};

export const CREW_DUTY_STATUS_LABELS: Readonly<Record<CrewDutyStatus, string>> = {
  available: "Available",
  on_duty: "On duty",
  resting: "Resting",
  leave: "On leave",
  sick: "Sick",
  training: "Training",
  unavailable: "Unavailable",
};

export const CREW_UNAVAILABILITY_LABELS: Readonly<Record<CrewUnavailabilityKind, string>> = {
  leave: "Leave",
  sick: "Sickness",
  training: "Training",
  unavailable: "Other absence",
};

export const CREW_SECTION_LABELS: Readonly<Record<CrewSection, string>> = {
  cockpit: "Flight deck",
  cabin: "Cabin",
};

/** Which half of the complement a rank or a position belongs to. */
export function crewSection(rank: CrewRank): CrewSection {
  return (COCKPIT_RANKS as readonly CrewRank[]).includes(rank) ? "cockpit" : "cabin";
}

/** The ranks of a section, most senior first. */
export const RANKS_BY_SECTION: Readonly<Record<CrewSection, readonly CrewRank[]>> = {
  cockpit: COCKPIT_RANKS,
  cabin: CABIN_RANKS,
};

// --- A person ------------------------------------------------------------------

/**
 * A licence endorsement, which is not the same thing as an aircraft type: the
 * A320 rating flies the A319, the A320 and the A320neo. `covers` lists the
 * fleet's types flown on it, so a reader never has to know that.
 */
export const crewTypeRatingSchema = z.object({
  typeRating: z.string(),
  covers: z.array(z.string()),
  issuedOn: localDateSchema,
  expiresOn: localDateSchema,
  /** False once lapsed. A rating that expired yesterday is not a rating. */
  valid: z.boolean(),
});
export type CrewTypeRating = z.infer<typeof crewTypeRatingSchema>;

export const QUALIFICATION_STANDINGS = ["valid", "expiring", "expired"] as const;
export const qualificationStandingSchema = z.enum(QUALIFICATION_STANDINGS);
export type QualificationStanding = z.infer<typeof qualificationStandingSchema>;

export const crewQualificationSchema = z.object({
  code: z.string(),
  name: z.string(),
  issuedOn: localDateSchema,
  /** Null for a qualification that does not lapse. */
  expiresOn: localDateSchema.nullable(),
  /** Required to operate in this person's section. A lapsed one blocks rostering. */
  required: z.boolean(),
  standing: qualificationStandingSchema,
  /** Days until it lapses, negative once it has. Null when it does not lapse. */
  daysRemaining: z.number().int().nullable(),
});
export type CrewQualification = z.infer<typeof crewQualificationSchema>;

/** A stretch of days the person cannot be rostered, in their base's calendar. */
export const crewUnavailabilitySchema = z.object({
  id: idSchema,
  kind: crewUnavailabilityKindSchema,
  /** First day away, inclusive, in the base's calendar. */
  startsOn: localDateSchema,
  /** Last day away, inclusive. */
  endsOn: localDateSchema,
  /** The same period as instants: base-local midnight to the midnight after `endsOn`. */
  startsAt: instantSchema,
  endsAt: instantSchema,
  note: z.string().nullable(),
});
export type CrewUnavailability = z.infer<typeof crewUnavailabilitySchema>;

/** One sector on a person's roster. */
export const rosteredSectorSchema = z.object({
  assignmentId: idSchema,
  flightId: idSchema,
  flightNumber: flightNumberSchema,
  serviceDate: localDateSchema,
  originIata: iataAirportCodeSchema,
  destinationIata: iataAirportCodeSchema,
  position: crewRankSchema,
  status: flightStatusSchema,
  /** Expected times: actual, else estimated, else scheduled. */
  departure: instantSchema,
  arrival: instantSchema,
  /** The duty this sector asks of the crew: report before departure, release after arrival. */
  report: instantSchema,
  release: instantSchema,
  aircraftRegistration: z.string().nullable(),
});
export type RosteredSector = z.infer<typeof rosteredSectorSchema>;

export const DUTY_STANDINGS = ["within", "approaching", "exceeded"] as const;
export const dutyStandingSchema = z.enum(DUTY_STANDINGS);
export type DutyStanding = z.infer<typeof dutyStandingSchema>;

/**
 * A duty period: the sectors flown between one rest and the next, from the
 * first report to the last release. Derived from the flights every time, so a
 * delay lengthens it without anything being written.
 */
export const crewDutyPeriodSchema = z.object({
  report: instantSchema,
  release: instantSchema,
  minutes: z.number().int(),
  /** The limit it is held to: higher when a sector in it is flown augmented. */
  limitMinutes: z.number().int(),
  /** A relief pilot was carried, so the crew could rest in turn. */
  augmented: z.boolean(),
  standing: dutyStandingSchema,
  flightNumbers: z.array(flightNumberSchema),
});
export type CrewDutyPeriod = z.infer<typeof crewDutyPeriodSchema>;

export const crewBaseSchema = z.object({
  id: idSchema,
  iataCode: iataAirportCodeSchema,
  city: z.string(),
  timeZone: z.string(),
});

export const crewListItemSchema = z.object({
  id: idSchema,
  employeeId: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  rank: crewRankSchema,
  section: crewSectionSchema,
  base: crewBaseSchema,
  /** Derived now, from unavailability and the roster. Never stored. */
  status: crewDutyStatusSchema,
  /** When the current status ends, where it has an end. */
  statusUntil: instantSchema.nullable(),
  typeRatings: z.array(crewTypeRatingSchema),
  languages: z.array(z.string()),
  /** Required qualifications lapsed or lapsing soon. */
  qualificationsNeedingAttention: z.number().int(),
  nextSector: rosteredSectorSchema.nullable(),
  /** Sectors rostered from now to the end of the next seven days. */
  upcomingSectors: z.number().int(),
  active: z.boolean(),
});
export type CrewListItem = z.infer<typeof crewListItemSchema>;

export const crewProfileSchema = crewListItemSchema.extend({
  email: z.string(),
  phone: z.string().nullable(),
  hiredOn: localDateSchema,
  qualifications: z.array(crewQualificationSchema),
  /** Current and future periods, and those that ended in the last fortnight. */
  unavailability: z.array(crewUnavailabilitySchema),
  /** From two days back onwards. */
  roster: z.array(rosteredSectorSchema),
  duties: z.array(crewDutyPeriodSchema),
  limits: z.object({
    maxDutyMinutes: z.number().int(),
    augmentedMaxDutyMinutes: z.number().int(),
    minimumRestMinutes: z.number().int(),
    disclaimer: z.string(),
  }),
});
export type CrewProfile = z.infer<typeof crewProfileSchema>;

export const crewQuerySchema = z.object({
  search: z.string().trim().max(60).optional(),
  rank: crewRankSchema.optional(),
  section: crewSectionSchema.optional(),
  base: iataAirportCodeSchema.optional(),
  status: crewDutyStatusSchema.optional(),
  typeRating: z.string().trim().max(8).optional(),
});
export type CrewQuery = z.infer<typeof crewQuerySchema>;

export const crewListSchema = z.object({
  items: z.array(crewListItemSchema),
  total: z.number().int(),
  /** Every rating the fleet is flown on, for the filter. */
  typeRatings: z.array(z.string()),
  bases: z.array(iataAirportCodeSchema),
  generatedAt: instantSchema,
});
export type CrewList = z.infer<typeof crewListSchema>;

export const recordUnavailabilitySchema = z
  .object({
    kind: crewUnavailabilityKindSchema,
    startsOn: localDateSchema,
    endsOn: localDateSchema,
    note: z.string().trim().max(500).optional(),
  })
  .refine((value) => value.endsOn >= value.startsOn, {
    message: "The last day away cannot be before the first.",
    path: ["endsOn"],
  });
export type RecordUnavailability = z.infer<typeof recordUnavailabilitySchema>;

// --- A flight's crew ------------------------------------------------------------

/** One position as the complement states it, and how many hold it. */
export const complementLineSchema = z.object({
  position: crewRankSchema,
  required: z.number().int().nonnegative(),
  assigned: z.number().int().nonnegative(),
});
export type ComplementLine = z.infer<typeof complementLineSchema>;

export const flightCrewMemberSchema = z.object({
  assignmentId: idSchema,
  crewMemberId: idSchema,
  employeeId: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  rank: crewRankSchema,
  position: crewRankSchema,
  baseIata: iataAirportCodeSchema,
  /**
   * The rules the assignment passed, run again against today's facts. A
   * rating that lapsed or a delay that overran someone's duty since they were
   * rostered shows here instead of waiting for someone to notice.
   */
  findings: z.array(ruleFindingSchema),
});
export type FlightCrewMember = z.infer<typeof flightCrewMemberSchema>;

export const flightCrewSchema = z.object({
  flightId: idSchema,
  flightNumber: flightNumberSchema,
  serviceDate: localDateSchema,
  status: flightStatusSchema,
  /** Null when no airframe is assigned: without one, the complement is not known. */
  aircraft: z
    .object({
      id: idSchema,
      registration: z.string(),
      typeCode: z.string(),
      typeRating: z.string(),
      bodyType: z.string(),
      seatCapacity: z.number().int(),
    })
    .nullable(),
  /** Every position the airframe requires, plus any held beyond it. */
  complement: z.array(complementLineSchema),
  assigned: z.array(flightCrewMemberSchema),
  /** Required positions with nobody in them. */
  openPositions: z.number().int().nonnegative(),
  /** This sector's duty: report before departure, release after arrival. */
  report: instantSchema,
  release: instantSchema,
  disclaimer: z.string(),
});
export type FlightCrew = z.infer<typeof flightCrewSchema>;

export const assignCrewSchema = z.object({
  crewMemberId: idSchema,
  position: crewRankSchema,
});
export type AssignCrew = z.infer<typeof assignCrewSchema>;

export const crewCandidatesQuerySchema = z.object({
  position: crewRankSchema,
});

/** A person the picker offers for a position, with the verdict the review would give. */
export const crewCandidateSchema = z.object({
  crewMemberId: idSchema,
  employeeId: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  rank: crewRankSchema,
  baseIata: iataAirportCodeSchema,
  /**
   * What they are doing when the sector reports, not now: free, resting,
   * on duty elsewhere, or away. The picker is choosing for that moment.
   */
  status: crewDutyStatusSchema,
  /** Valid ratings only. */
  typeRatings: z.array(z.string()),
  preview: mutationPreviewSchema,
});
export type CrewCandidate = z.infer<typeof crewCandidateSchema>;

export const crewCandidatesSchema = z.object({
  position: crewRankSchema,
  items: z.array(crewCandidateSchema),
  total: z.number().int(),
  generatedAt: instantSchema,
});
export type CrewCandidates = z.infer<typeof crewCandidatesSchema>;

// --- The assignment board -------------------------------------------------------

export const crewBoardQuerySchema = z.object({
  date: localDateSchema,
});

/** One person on a flight, as the board prints them. */
export const crewBoardSeatSchema = z.object({
  assignmentId: idSchema,
  crewMemberId: idSchema,
  employeeId: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  rank: crewRankSchema,
  position: crewRankSchema,
  /** What the rules say about this assignment as the operation stands now. */
  warnings: z.number().int().nonnegative(),
  blocking: z.number().int().nonnegative(),
});
export type CrewBoardSeat = z.infer<typeof crewBoardSeatSchema>;

/** A flight on the board: what its airframe needs, who holds it, what is open. */
export const crewBoardFlightSchema = z.object({
  flightId: idSchema,
  flightNumber: flightNumberSchema,
  serviceDate: localDateSchema,
  status: flightStatusSchema,
  originIata: iataAirportCodeSchema,
  destinationIata: iataAirportCodeSchema,
  /** Expected times: actual, else estimated, else scheduled. */
  departure: instantSchema,
  arrival: instantSchema,
  report: instantSchema,
  aircraft: z
    .object({ registration: z.string(), typeCode: z.string(), typeRating: z.string() })
    .nullable(),
  complement: z.array(complementLineSchema),
  crew: z.array(crewBoardSeatSchema),
  /** Required positions with nobody in them. Zero for a cancelled flight. */
  openPositions: z.number().int().nonnegative(),
});
export type CrewBoardFlight = z.infer<typeof crewBoardFlightSchema>;

/**
 * A service date's flights against their crew: the scheduler's work queue.
 * Derived like everything else here -- the complement from each airframe, the
 * findings from the rules run again now.
 */
export const crewBoardSchema = z.object({
  date: localDateSchema,
  items: z.array(crewBoardFlightSchema),
  totals: z.object({
    /** Flights not cancelled. */
    flights: z.number().int(),
    /** With an airframe and every required position held. */
    crewed: z.number().int(),
    /** With an airframe and at least one required position open. */
    short: z.number().int(),
    openPositions: z.number().int(),
    /** No airframe yet, so no complement to fill. */
    withoutAircraft: z.number().int(),
    /** Someone on board the rules would now warn about or refuse. */
    withFindings: z.number().int(),
  }),
  generatedAt: instantSchema,
});
export type CrewBoard = z.infer<typeof crewBoardSchema>;

/** The name a roster prints: "Capt. M. Petrović", "FO A. Ilić". */
export function crewDisplayName(person: {
  firstName: string;
  lastName: string;
  rank: CrewRank;
}): string {
  const title =
    person.rank === "captain" ? "Capt. " : person.rank === "first_officer" ? "FO " : "";
  return `${title}${person.firstName} ${person.lastName}`;
}
