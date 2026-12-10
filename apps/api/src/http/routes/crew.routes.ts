import { randomUUID } from "node:crypto";
import { Router } from "express";
import { and, eq, inArray } from "drizzle-orm";
import {
  CREW_RANKS,
  CREW_UNAVAILABILITY_LABELS,
  crewBoardQuerySchema,
  crewDisplayName,
  crewQuerySchema,
  mutationOptionsSchema,
  recordUnavailabilitySchema,
  type CrewBoard,
  type CrewBoardFlight,
  type CrewList,
} from "@airsoko/contracts";
import {
  DEFAULT_POLICY,
  addLocalDays,
  complementStanding,
  effectiveArrival,
  effectiveDeparture,
  epochMs,
  evaluateCrewStanding,
  evaluateRecordUnavailability,
  evaluateWithdrawUnavailability,
  hasDeparted,
  intervalsOverlap,
  openPositionAlert,
  openPositions,
  requiredComplement,
  resourceRef,
  sectorDuty,
  unavailabilityInstants,
  zonedTimeToInstant,
} from "@airsoko/domain";
import { db, type Executor } from "../../db/client.ts";
import { crewAssignments, crewUnavailability, flightInstances } from "../../db/schema/index.ts";
import {
  loadCrewOnFlights,
  loadCrewPeople,
  loadRatingCoverage,
  loadSectors,
  lockForCrewChange,
  toListItem,
  toProfile,
  windowAround,
  type CrewPerson,
  type RosterEntry,
} from "../../crew/state.ts";
import { actorOf, requireAuth, requirePermission } from "../auth.ts";
import { notFound, pathParam } from "../errors.ts";
import { runIntent } from "../../pipeline/runIntent.ts";

/**
 * Crew: the people, what they hold, and when they cannot work.
 *
 * Reads need `crew:read`, which the booking and commercial roles do not have:
 * a roster is personal data about named people, and a role with no use for it
 * does not get it. The one write here -- recording an absence -- is the crew
 * scheduler's, through the same pipeline as everything else, because it takes
 * the person off every flight the absence covers.
 */

export const crewRouter: Router = Router();

crewRouter.get("/", requireAuth, requirePermission("crew:read"), async (req, res) => {
  const query = crewQuerySchema.parse(req.query);
  const now = new Date().toISOString();
  const today = now.slice(0, 10);

  // Two days back reaches a duty that started yesterday and the rest after
  // it; eight forward reaches the end of the next seven days' roster.
  const [people, coverage] = await Promise.all([
    loadCrewPeople("all", { from: addLocalDays(today, -2), to: addLocalDays(today, 8) }),
    loadRatingCoverage(),
  ]);

  const everyone = [...people.values()].map((person) => toListItem(person, coverage, now));
  const search = query.search?.toLowerCase();
  const items = everyone
    .filter((item) => item.active)
    .filter(
      (item) =>
        !search ||
        `${item.firstName} ${item.lastName} ${item.employeeId}`.toLowerCase().includes(search),
    )
    .filter((item) => !query.rank || item.rank === query.rank)
    .filter((item) => !query.section || item.section === query.section)
    .filter((item) => !query.base || item.base.iataCode === query.base)
    .filter((item) => !query.status || item.status === query.status)
    .filter(
      (item) =>
        !query.typeRating ||
        item.typeRatings.some(
          (rating) => rating.typeRating === query.typeRating && rating.valid,
        ),
    )
    .sort(
      (a, b) =>
        CREW_RANKS.indexOf(a.rank) - CREW_RANKS.indexOf(b.rank) ||
        a.lastName.localeCompare(b.lastName, "sr") ||
        a.firstName.localeCompare(b.firstName, "sr"),
    );

  const payload: CrewList = {
    items,
    total: items.length,
    typeRatings: [...coverage.keys()].sort(),
    bases: [...new Set(everyone.map((item) => item.base.iataCode))].sort(),
    generatedAt: now,
  };
  res.json(payload);
});

/**
 * A service date's flights against their crew.
 *
 * The scheduler's work queue: which flights are short, of what, and who is on
 * the rest. Each assignment is judged again by the rule the flight's own crew
 * panel uses, so a rating that lapsed or a delay that overran a duty since
 * the roster was published shows on the board too. Declared before `/:id`,
 * which would otherwise read "board" as a crew member's id.
 */
crewRouter.get("/board", requireAuth, requirePermission("crew:read"), async (req, res) => {
  const { date } = crewBoardQuerySchema.parse(req.query);
  const now = new Date().toISOString();

  const sectors = (await loadSectors(eq(flightInstances.serviceDate, date))).sort(
    (a, b) =>
      epochMs(effectiveDeparture(a)) - epochMs(effectiveDeparture(b)) ||
      a.flightNumber.localeCompare(b.flightNumber),
  );
  const crewByFlight = await loadCrewOnFlights(sectors.map((sector) => sector.flightId));
  const people = await loadCrewPeople(
    [...new Set([...crewByFlight.values()].flat().map((item) => item.crewMemberId))],
    windowAround(date),
  );

  const items: CrewBoardFlight[] = sectors.map((sector) => {
    const assigned = crewByFlight.get(sector.flightId) ?? [];
    const cancelled = sector.status === "cancelled";
    const complement = complementStanding(
      sector.aircraft ? requiredComplement(sector.aircraft, DEFAULT_POLICY) : {},
      assigned,
    );
    return {
      flightId: sector.flightId,
      flightNumber: sector.flightNumber,
      serviceDate: sector.serviceDate,
      status: sector.status,
      originIata: sector.originIata,
      destinationIata: sector.destinationIata,
      departure: effectiveDeparture(sector),
      arrival: effectiveArrival(sector),
      report: sectorDuty(sector, DEFAULT_POLICY).report,
      aircraft: sector.aircraft
        ? {
            registration: sector.aircraft.registration,
            typeCode: sector.aircraft.typeCode,
            typeRating: sector.aircraft.typeRating,
          }
        : null,
      complement,
      crew: assigned.map((item) => {
        const person = people.get(item.crewMemberId);
        // A cancelled flight asks nothing of anyone, so there is nothing to judge.
        const findings =
          person && !cancelled
            ? evaluateCrewStanding(person, item.position, sector, { policy: DEFAULT_POLICY })
                .findings
            : [];
        return {
          assignmentId: item.assignmentId,
          crewMemberId: item.crewMemberId,
          employeeId: item.employeeId,
          firstName: item.firstName,
          lastName: item.lastName,
          rank: item.rank,
          position: item.position,
          warnings: findings.filter((finding) => finding.severity === "warning").length,
          blocking: findings.filter((finding) => finding.severity === "blocking").length,
        };
      }),
      openPositions: sector.aircraft && !cancelled ? openPositions(complement) : 0,
    };
  });

  const operating = items.filter((item) => item.status !== "cancelled");
  const payload: CrewBoard = {
    date,
    items,
    totals: {
      flights: operating.length,
      crewed: operating.filter((item) => item.aircraft && item.openPositions === 0).length,
      short: operating.filter((item) => item.openPositions > 0).length,
      openPositions: operating.reduce((sum, item) => sum + item.openPositions, 0),
      withoutAircraft: operating.filter((item) => !item.aircraft).length,
      withFindings: operating.filter((item) =>
        item.crew.some((seat) => seat.warnings + seat.blocking > 0),
      ).length,
    },
    generatedAt: now,
  };
  res.json(payload);
});

crewRouter.get("/:id", requireAuth, requirePermission("crew:read"), async (req, res) => {
  const id = pathParam(req, "id");
  const now = new Date().toISOString();
  const today = now.slice(0, 10);

  const [people, coverage] = await Promise.all([
    loadCrewPeople([id], { from: addLocalDays(today, -2), to: addLocalDays(today, 14) }),
    loadRatingCoverage(),
  ]);
  const person = people.get(id);
  if (!person) throw notFound(`Crew member ${id}`);

  res.json(toProfile(person, coverage, now));
});

// --- Absences --------------------------------------------------------------

/** The sectors an absence reaches: not flown yet, not cancelled, with a duty inside it. */
function sectorsCovered(
  person: CrewPerson,
  period: { startsAt: string; endsAt: string },
): RosterEntry[] {
  return person.roster.filter((entry) => {
    if (entry.status === "cancelled" || hasDeparted(entry.status)) return false;
    const duty = sectorDuty(entry, DEFAULT_POLICY);
    return intervalsOverlap(
      { start: period.startsAt, end: period.endsAt },
      { start: duty.report, end: duty.release },
    );
  });
}

async function loadPerson(
  id: string,
  window: { from: string; to: string },
  executor: Executor,
) {
  const person = (await loadCrewPeople([id], window, executor)).get(id);
  if (!person) throw notFound(`Crew member ${id}`);
  return person;
}

crewRouter.post(
  "/:id/unavailability",
  requireAuth,
  requirePermission("crew:write"),
  async (req, res) => {
    const id = pathParam(req, "id");
    const { mutation: rawOptions, ...body } = req.body ?? {};
    const input = recordUnavailabilitySchema.parse(body);
    const options = mutationOptionsSchema.parse(rawOptions ?? {});
    const actor = actorOf(req);
    const now = new Date().toISOString();

    // A sector the day before can still have a duty that runs into the first
    // day away, so the roster is read a day either side.
    const window = {
      from: addLocalDays(input.startsOn, -1),
      to: addLocalDays(input.endsOn, 1),
    };
    const known = await loadPerson(id, window, db);

    // The person's own calendar: "the 10th" at an INI base starts at INI's
    // midnight, not at UTC's.
    const period = {
      kind: input.kind,
      startsOn: input.startsOn,
      endsOn: input.endsOn,
      ...unavailabilityInstants(
        input.startsOn,
        input.endsOn,
        (date) => zonedTimeToInstant(date, "00:00", known.base.timeZone).instant,
      ),
    };

    let affected: RosterEntry[] = [];
    const outcome = await runIntent({
      intent: "crew.record_unavailability",
      actor,
      options,
      now,
      evaluate: async (tx) => {
        await lockForCrewChange(tx, { crewMemberIds: [id] });
        const person = await loadPerson(id, window, tx);
        affected = sectorsCovered(person, period);
        return evaluateRecordUnavailability(person, period, affected);
      },
      apply: async (tx) => {
        const periodId = randomUUID();
        const name = crewDisplayName(known);

        await tx.insert(crewUnavailability).values({
          id: periodId,
          crewMemberId: id,
          kind: period.kind,
          startsOn: period.startsOn,
          endsOn: period.endsOn,
          startsAt: period.startsAt,
          endsAt: period.endsAt,
          note: input.note ?? null,
          createdAt: now,
          updatedAt: now,
        });

        if (affected.length > 0) {
          await tx.delete(crewAssignments).where(
            and(
              eq(crewAssignments.crewMemberId, id),
              inArray(
                crewAssignments.id,
                affected.map((entry) => entry.assignmentId),
              ),
            ),
          );
        }

        return {
          value: {
            id: periodId,
            crewMemberId: id,
            ...period,
            note: input.note ?? null,
            released: affected.map((entry) => ({
              flightId: entry.flightId,
              flightNumber: entry.flightNumber,
              serviceDate: entry.serviceDate,
              position: entry.position,
            })),
          },
          audit: [
            {
              action: "crew.record_unavailability",
              resource: resourceRef("crew_member", id, name),
              newValue: {
                kind: period.kind,
                startsOn: period.startsOn,
                endsOn: period.endsOn,
                note: input.note ?? null,
              },
            },
            ...affected.map((entry) => ({
              action: "flight.release_crew",
              resource: resourceRef("flight", entry.flightId, entry.flightNumber),
              previousValue: {
                crewMember: name,
                employeeId: known.employeeId,
                position: entry.position,
              },
              newValue: { crewMember: null, because: period.kind },
            })),
          ],
          // Each sector left short is its own problem for its own flight. The
          // alert stays open until someone closes it: filling the seat does not
          // resolve it by itself (alert handling arrives in Phase 7).
          alerts: affected.map((entry) =>
            openPositionAlert(
              entry,
              entry.position,
              `${name} came off ${entry.flightNumber}: ${CREW_UNAVAILABILITY_LABELS[
                period.kind
              ].toLowerCase()} recorded from ${period.startsOn} to ${period.endsOn}.`,
            ),
          ),
        };
      },
    });

    if (outcome.status === "preview") {
      res.status(200).json(outcome.preview);
      return;
    }
    res.status(201).json({ unavailability: outcome.value, preview: outcome.preview });
  },
);

crewRouter.delete(
  "/:id/unavailability/:periodId",
  requireAuth,
  requirePermission("crew:write"),
  async (req, res) => {
    const id = pathParam(req, "id");
    const periodId = pathParam(req, "periodId");
    const options = mutationOptionsSchema.parse(req.body?.mutation ?? req.body ?? {});
    const actor = actorOf(req);
    const now = new Date().toISOString();
    const today = now.slice(0, 10);
    const window = { from: today, to: today };

    const findPeriod = async (executor: Executor) => {
      const person = await loadPerson(id, window, executor);
      const period = person.unavailability.find((item) => item.id === periodId);
      if (!period) throw notFound(`Absence ${periodId} for ${crewDisplayName(person)}`);
      return { person, period };
    };
    await findPeriod(db);

    const outcome = await runIntent({
      intent: "crew.withdraw_unavailability",
      actor,
      options,
      now,
      evaluate: async (tx) => {
        await lockForCrewChange(tx, { crewMemberIds: [id] });
        const { person, period } = await findPeriod(tx);
        return evaluateWithdrawUnavailability(person, period);
      },
      apply: async (tx) => {
        const { person, period } = await findPeriod(tx);
        await tx
          .delete(crewUnavailability)
          .where(
            and(eq(crewUnavailability.id, periodId), eq(crewUnavailability.crewMemberId, id)),
          );

        return {
          value: { id: periodId, crewMemberId: id, kind: period.kind },
          audit: {
            action: "crew.withdraw_unavailability",
            resource: resourceRef("crew_member", id, crewDisplayName(person)),
            previousValue: {
              kind: period.kind,
              startsOn: period.startsOn,
              endsOn: period.endsOn,
              note: period.note,
            },
          },
        };
      },
    });

    if (outcome.status === "preview") {
      res.status(200).json(outcome.preview);
      return;
    }
    res.json({ unavailability: outcome.value, preview: outcome.preview });
  },
);
