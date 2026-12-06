import { eq } from "drizzle-orm";
import type { CrewDutyStatus, CrewSummary, Instant, LocalDate } from "@airsoko/contracts";
import {
  DEFAULT_POLICY,
  addLocalDays,
  complementStanding,
  crewStatusAt,
  dutyPeriods,
  dutyStanding,
  openPositions,
  requiredComplement,
} from "@airsoko/domain";
import { db, type Executor } from "../db/client.ts";
import { flightInstances } from "../db/schema/index.ts";
import { loadCrewOnFlights, loadCrewPeople, loadSectors } from "./state.ts";

const AWAY: ReadonlySet<CrewDutyStatus> = new Set(["leave", "sick", "training", "unavailable"]);

/**
 * The dashboard's crew figures for an operating day.
 *
 * Read through the same loaders and the same kernel functions the crew pages
 * use, for the reason the fleet figures are: a second, SQL-only definition of
 * "on duty" or "short of crew" would drift from the first.
 *
 * Status is as of now, whatever day is asked about, because "on duty" only
 * means something about the present. The roster is read around both the day
 * and today so either question has the sectors it needs.
 */
export async function loadCrewSummary(
  date: LocalDate,
  now: Instant,
  executor: Executor = db,
): Promise<CrewSummary> {
  const today = now.slice(0, 10);
  const window = {
    from: addLocalDays(date < today ? date : today, -2),
    to: addLocalDays(date > today ? date : today, 1),
  };

  const [people, sectors] = await Promise.all([
    loadCrewPeople("all", window, executor),
    loadSectors(eq(flightInstances.serviceDate, date), executor),
  ]);
  const operating = sectors.filter((sector) => sector.status !== "cancelled");
  const crewByFlight = await loadCrewOnFlights(
    operating.map((sector) => sector.flightId),
    executor,
  );

  let total = 0;
  let onDuty = 0;
  let unavailable = 0;
  let rostered = 0;
  let approachingDutyLimit = 0;
  let overDutyLimit = 0;

  for (const person of people.values()) {
    if (!person.active) continue;
    total += 1;

    const { status } = crewStatusAt(
      { active: true, unavailability: person.unavailability, sectors: person.roster },
      now,
      DEFAULT_POLICY,
    );
    if (status === "on_duty") onDuty += 1;
    if (AWAY.has(status)) unavailable += 1;

    if (
      person.roster.some((entry) => entry.serviceDate === date && entry.status !== "cancelled")
    ) {
      rostered += 1;
    }

    for (const period of dutyPeriods(person.roster, DEFAULT_POLICY)) {
      if (!period.sectors.some((sector) => sector.serviceDate === date)) continue;
      const standing = dutyStanding(period.minutes, DEFAULT_POLICY, period.limitMinutes);
      if (standing === "approaching") approachingDutyLimit += 1;
      if (standing === "exceeded") overDutyLimit += 1;
    }
  }

  let flightsShortOfCrew = 0;
  let open = 0;
  let flightsWithoutComplement = 0;
  for (const sector of operating) {
    if (!sector.aircraft) {
      flightsWithoutComplement += 1;
      continue;
    }
    const missing = openPositions(
      complementStanding(
        requiredComplement(sector.aircraft, DEFAULT_POLICY),
        crewByFlight.get(sector.flightId) ?? [],
      ),
    );
    if (missing > 0) {
      flightsShortOfCrew += 1;
      open += missing;
    }
  }

  return {
    available: true,
    total,
    onDuty,
    rostered,
    unavailable,
    approachingDutyLimit,
    overDutyLimit,
    flightsShortOfCrew,
    openPositions: open,
    flightsWithoutComplement,
  };
}
