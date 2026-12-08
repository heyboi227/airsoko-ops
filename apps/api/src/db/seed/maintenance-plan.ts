import { createHash } from "node:crypto";
import { DEFAULT_POLICY, maintenanceStanding } from "@airsoko/domain";
import { SEED_AIRCRAFT, SEED_AIRCRAFT_TYPES } from "./reference/fleet.ts";

/**
 * The check standing the seed gives each airframe, and so the airframes it
 * may not put on a flight.
 *
 * Check intervals are the usual three-way race: whichever of calendar time,
 * flight hours or cycles arrives first. The seed deliberately puts a few tails
 * near a limit and one past it, because a fleet where nothing is ever due
 * demonstrates none of the workflow.
 *
 * This works the standing out and `maintenance.ts` writes it. The rotation
 * builder needs the answer before anything is written, and the roster test
 * needs it under `npm test`, which has no database -- CI runs it without even
 * a `.env`, and `db/client.ts` will not load without one -- so nothing imported
 * here may reach the client, however indirectly.
 */

const unit = (key: string) =>
  createHash("sha256").update(key).digest().readUInt32BE(0) / 0x1_0000_0000;

/**
 * Deliberately placed maintenance cases, as a fraction through the interval.
 * Over 1.0 is overdue. Everything else is hashed.
 */
const FORCED_STANDING: Readonly<Record<string, number>> = {
  "YU-APG": 1.04, // overdue: the fleet manager's problem this morning
  "YU-ANC": 0.94, // approaching, a few days out
  "YU-APJ": 0.97, // approaching, sooner
  "YU-ALB": 0.92, // approaching on the turboprop fleet too
};

/** A-check intervals, by airframe size. Representative, not regulatory. */
const CHECK_INTERVAL = {
  regional: { days: 120, hours: 600, cycles: 900 },
  narrow_body: { days: 90, hours: 750, cycles: 600 },
  wide_body: { days: 100, hours: 900, cycles: 300 },
} as const;

export function addDays(instant: string, days: number): string {
  return new Date(Date.parse(instant) + days * 86_400_000).toISOString();
}

export interface CheckPlan {
  interval: (typeof CHECK_INTERVAL)[keyof typeof CHECK_INTERVAL];
  lastCheckAt: string;
  nextCheckDueAt: string;
  /** Interval allowance consumed by the reference day. */
  hoursUsed: number;
  cyclesUsed: number;
  daysRemaining: number;
}

/**
 * The check standing this seed will give an airframe, worked out from nothing
 * but its registration and the reference day.
 */
export function checkPlanFor(
  registration: string,
  icaoTypeCode: string,
  referenceDate: string,
): CheckPlan | null {
  const type = SEED_AIRCRAFT_TYPES.find((candidate) => candidate.icaoTypeCode === icaoTypeCode);
  if (!type) return null;

  const interval =
    type.bodyType === "regional"
      ? CHECK_INTERVAL.regional
      : type.bodyType === "wide_body"
        ? CHECK_INTERVAL.wide_body
        : CHECK_INTERVAL.narrow_body;

  // A spread of standings: most comfortable, a few close, one past due.
  //
  // Position in the interval is hashed off the registration, so it is stable
  // and varied -- but a uniform hash left only one airframe anywhere near a
  // limit, and a fleet where nothing is ever due demonstrates none of the
  // workflow the brief asks for. Three tails are therefore placed by name.
  const throughInterval =
    FORCED_STANDING[registration] ?? unit(`check-position:${registration}`);
  // The calendar axis is read at the same fraction as hours and cycles below.
  // It used to be stretched by 8%, which quietly moved the overdue line to
  // 0.926 and made three of the four tails placed by name above overdue
  // instead of the one this file says it wants -- and left the calendar
  // limit biting first on every airframe in the fleet.
  const daysSinceCheck = Math.round(throughInterval * interval.days);
  const lastCheckAt = addDays(`${referenceDate}T00:00:00.000Z`, -daysSinceCheck);

  return {
    interval,
    lastCheckAt,
    nextCheckDueAt: addDays(lastCheckAt, interval.days),
    // Hours and cycles limits sit ahead of the current totals by roughly the
    // same fraction of the interval, so the three limits agree about how worn
    // the airframe is rather than contradicting each other.
    hoursUsed: Math.round(throughInterval * interval.hours),
    cyclesUsed: Math.round(throughInterval * interval.cycles),
    daysRemaining: interval.days - daysSinceCheck,
  };
}

/**
 * Registrations the domain would refuse to put on a flight at `now`.
 *
 * The rotation builder excludes these. An airframe past a check limit is
 * blocked from assignment by `rules/aircraft.ts`, so a seed that rosters one
 * anyway produces a board the API itself will not let an operator reproduce:
 * releasing that airframe from its sector is accepted and putting it back is
 * refused, which is not a state any real operation can be in.
 *
 * Asked of the same `maintenanceStanding` the API uses rather than by reading
 * the intervals above a second time, so the two cannot drift apart.
 */
export function unserviceableRegistrations(
  referenceDate: string,
  now: string,
): ReadonlySet<string> {
  const unserviceable = new Set<string>();

  for (const entry of SEED_AIRCRAFT) {
    const plan = checkPlanFor(entry.registration, entry.icaoTypeCode, referenceDate);
    if (!plan) continue;

    const standing = maintenanceStanding(
      {
        nextCheckType: "a_check",
        nextCheckDueAt: plan.nextCheckDueAt,
        // The written limits are the airframe's totals plus what is left of
        // the interval, so the totals cancel and only the remainder matters.
        nextCheckDueHours: plan.interval.hours - plan.hoursUsed,
        nextCheckDueCycles: plan.interval.cycles - plan.cyclesUsed,
        totalHours: 0,
        totalCycles: 0,
      },
      now,
      DEFAULT_POLICY,
    );

    if (standing.urgency === "exceeded") unserviceable.add(entry.registration);
  }

  return unserviceable;
}
