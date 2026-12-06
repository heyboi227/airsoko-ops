import { randomUUID } from "node:crypto";
import { Router } from "express";
import { and, eq } from "drizzle-orm";
import {
  CREW_RANKS,
  CREW_RANK_LABELS,
  assignCrewSchema,
  crewCandidatesQuerySchema,
  crewDisplayName,
  mutationOptionsSchema,
  type CrewCandidate,
  type CrewCandidates,
  type MutationPreview,
} from "@airsoko/contracts";
import {
  DEFAULT_POLICY,
  canFillPosition,
  crewStatusAt,
  decide,
  evaluateCrewAssignment,
  evaluateCrewRelease,
  heldOn,
  openPositionAlert,
  resourceRef,
  sectorDuty,
} from "@airsoko/domain";
import { db, type Executor } from "../../db/client.ts";
import { crewAssignments } from "../../db/schema/index.ts";
import {
  loadCrewOnFlight,
  loadCrewPeople,
  loadFlightCrew,
  loadSectorToCrew,
  lockForCrewChange,
  windowAround,
} from "../../crew/state.ts";
import { actorOf, requireAuth, requirePermission } from "../auth.ts";
import { ApiProblem, notFound, pathParam } from "../errors.ts";
import { runIntent } from "../../pipeline/runIntent.ts";

/**
 * A flight's crew: who is on it, who could be, and changing either.
 *
 * Scenario D lives here. Rostering someone runs `evaluateCrewAssignment`
 * inside the transaction that would write the assignment, so a pilot without
 * the rating, or already on an overlapping sector, is refused with the reason
 * and nothing is saved. The picker reads the same rule for every candidate,
 * which is how it can say why before anyone is chosen (decision 34).
 *
 * Mounted beside the flights router, under the same prefix.
 */

export const flightCrewRouter: Router = Router();

async function sectorOrThrow(id: string, executor: Executor = db) {
  const sector = await loadSectorToCrew(id, executor);
  if (!sector) throw notFound(`Flight ${id}`);
  return sector;
}

flightCrewRouter.get(
  "/:id/crew",
  requireAuth,
  requirePermission("crew:read"),
  async (req, res) => {
    const sector = await sectorOrThrow(pathParam(req, "id"));
    res.json(await loadFlightCrew(sector));
  },
);

/** Clean first, then what needs acknowledging, then what the rules refuse. */
function verdictRank(preview: MutationPreview): number {
  if (!preview.applicable) return 2;
  return preview.requiresAcknowledgement.length > 0 ? 1 : 0;
}

/**
 * Everyone who could fill a position, each with the verdict the review would
 * give. A read, gated on the permission to assign, for the reason the
 * aircraft picker is: what comes back is the evaluation of a mutation.
 *
 * People who outrank the position are offered after those who hold it -- a
 * captain can fly as first officer, but a scheduler looking for a first
 * officer wants first officers first.
 */
flightCrewRouter.get(
  "/:id/crew/candidates",
  requireAuth,
  requirePermission("flight:assign_crew"),
  async (req, res) => {
    const id = pathParam(req, "id");
    const { position } = crewCandidatesQuerySchema.parse(req.query);
    const now = new Date().toISOString();

    const sector = await sectorOrThrow(id);
    const [crewOnFlight, people] = await Promise.all([
      loadCrewOnFlight(id),
      loadCrewPeople("all", windowAround(sector.serviceDate)),
    ]);
    const onFlight = new Set(crewOnFlight.map((item) => item.crewMemberId));
    const report = sectorDuty(sector, DEFAULT_POLICY).report;

    const items: CrewCandidate[] = [...people.values()]
      .filter(
        (person) =>
          person.active && canFillPosition(person.rank, position) && !onFlight.has(person.id),
      )
      .map((person) => {
        const evaluation = evaluateCrewAssignment(person, position, sector, {
          now,
          policy: DEFAULT_POLICY,
          crewOnFlight,
        });
        return {
          crewMemberId: person.id,
          employeeId: person.employeeId,
          firstName: person.firstName,
          lastName: person.lastName,
          rank: person.rank,
          baseIata: person.baseIata,
          status: crewStatusAt(
            {
              active: person.active,
              unavailability: person.unavailability,
              sectors: person.roster,
            },
            report,
            DEFAULT_POLICY,
          ).status,
          typeRatings: person.typeRatings
            .filter((rating) => heldOn(rating.expiresOn, sector.serviceDate))
            .map((rating) => rating.typeRating),
          preview: decide("flight.assign_crew", evaluation, { acknowledgedWarnings: [] })
            .preview,
        };
      })
      .sort(
        (a, b) =>
          verdictRank(a.preview) - verdictRank(b.preview) ||
          Number(b.rank === position) - Number(a.rank === position) ||
          a.preview.findings.length - b.preview.findings.length ||
          Number(b.baseIata === sector.originIata) - Number(a.baseIata === sector.originIata) ||
          CREW_RANKS.indexOf(a.rank) - CREW_RANKS.indexOf(b.rank) ||
          a.lastName.localeCompare(b.lastName, "sr") ||
          a.firstName.localeCompare(b.firstName, "sr"),
      );

    const payload: CrewCandidates = { position, items, total: items.length, generatedAt: now };
    res.json(payload);
  },
);

flightCrewRouter.post(
  "/:id/crew",
  requireAuth,
  requirePermission("flight:assign_crew"),
  async (req, res) => {
    const id = pathParam(req, "id");
    const { mutation: rawOptions, ...body } = req.body ?? {};
    const input = assignCrewSchema.parse(body);
    const options = mutationOptionsSchema.parse(rawOptions ?? {});
    const actor = actorOf(req);
    const now = new Date().toISOString();

    /**
     * The flight, the person and who is already on board, read inside the
     * transaction once the rows are held. Read again by `apply` rather than
     * carried across, as everywhere else: the same rows, the same answer.
     */
    const read = async (tx: Executor) => {
      const sector = await sectorOrThrow(id, tx);
      const person = (
        await loadCrewPeople([input.crewMemberId], windowAround(sector.serviceDate), tx)
      ).get(input.crewMemberId);
      if (!person) throw notFound(`Crew member ${input.crewMemberId}`);

      const crewOnFlight = await loadCrewOnFlight(id, tx);
      const already = crewOnFlight.find((item) => item.crewMemberId === person.id);
      if (already) {
        // Not a rule finding: there is nothing to weigh, only a request that
        // would change nothing, or would seat one person twice.
        throw new ApiProblem(
          "CONFLICT",
          `${crewDisplayName(person)} is already on ${sector.flightNumber} as ${CREW_RANK_LABELS[
            already.position
          ].toLowerCase()}.`,
        );
      }
      return { sector, person, crewOnFlight };
    };

    const outcome = await runIntent({
      intent: "flight.assign_crew",
      actor,
      options,
      now,
      evaluate: async (tx) => {
        await lockForCrewChange(tx, { flightIds: [id], crewMemberIds: [input.crewMemberId] });
        const { sector, person, crewOnFlight } = await read(tx);
        return evaluateCrewAssignment(person, input.position, sector, {
          now,
          policy: DEFAULT_POLICY,
          crewOnFlight,
        });
      },
      apply: async (tx) => {
        const { sector, person } = await read(tx);
        const assignmentId = randomUUID();
        const name = crewDisplayName(person);

        await tx.insert(crewAssignments).values({
          id: assignmentId,
          flightInstanceId: id,
          crewMemberId: person.id,
          position: input.position,
          createdAt: now,
          updatedAt: now,
        });

        return {
          value: {
            assignmentId,
            flightId: id,
            flightNumber: sector.flightNumber,
            crewMemberId: person.id,
            name,
            position: input.position,
          },
          audit: {
            action: "flight.assign_crew",
            resource: resourceRef("flight", id, sector.flightNumber),
            newValue: {
              crewMember: name,
              employeeId: person.employeeId,
              position: input.position,
            },
          },
        };
      },
    });

    if (outcome.status === "preview") {
      res.status(200).json(outcome.preview);
      return;
    }
    res.status(201).json({ assignment: outcome.value, preview: outcome.preview });
  },
);

flightCrewRouter.delete(
  "/:id/crew/:assignmentId",
  requireAuth,
  requirePermission("flight:assign_crew"),
  async (req, res) => {
    const id = pathParam(req, "id");
    const assignmentId = pathParam(req, "assignmentId");
    const options = mutationOptionsSchema.parse(req.body?.mutation ?? req.body ?? {});
    const actor = actorOf(req);
    const now = new Date().toISOString();

    const read = async (tx: Executor) => {
      const sector = await sectorOrThrow(id, tx);
      const crewOnFlight = await loadCrewOnFlight(id, tx);
      const assignment = crewOnFlight.find((item) => item.assignmentId === assignmentId);
      if (!assignment)
        throw notFound(`Crew assignment ${assignmentId} on ${sector.flightNumber}`);
      return { sector, crewOnFlight, assignment };
    };

    const outcome = await runIntent({
      intent: "flight.release_crew",
      actor,
      options,
      now,
      evaluate: async (tx) => {
        await lockForCrewChange(tx, { flightIds: [id] });
        const { sector, crewOnFlight, assignment } = await read(tx);
        return evaluateCrewRelease(
          {
            id: assignment.crewMemberId,
            firstName: assignment.firstName,
            lastName: assignment.lastName,
            rank: assignment.rank,
          },
          assignment.position,
          sector,
          { policy: DEFAULT_POLICY, crewOnFlight, assignmentId },
        );
      },
      apply: async (tx, { evaluation }) => {
        const { sector, assignment } = await read(tx);
        await tx
          .delete(crewAssignments)
          .where(
            and(eq(crewAssignments.id, assignmentId), eq(crewAssignments.flightInstanceId, id)),
          );

        const leftOpen = evaluation.findings.some(
          (finding) => finding.code === "CREW_POSITION_UNFILLED",
        );

        return {
          value: {
            assignmentId,
            flightId: id,
            flightNumber: sector.flightNumber,
            crewMemberId: assignment.crewMemberId,
            position: assignment.position,
          },
          audit: {
            action: "flight.release_crew",
            resource: resourceRef("flight", id, sector.flightNumber),
            previousValue: {
              crewMember: assignment.name,
              employeeId: assignment.employeeId,
              position: assignment.position,
            },
            newValue: { crewMember: null },
          },
          // The open seat goes on the alert feed, the way a released airframe's
          // sector does, and stays there until someone closes it.
          alerts: leftOpen
            ? [
                openPositionAlert(
                  sector,
                  assignment.position,
                  `${assignment.name} was taken off ${sector.flightNumber}.`,
                ),
              ]
            : [],
        };
      },
    });

    if (outcome.status === "preview") {
      res.status(200).json(outcome.preview);
      return;
    }
    res.json({ assignment: outcome.value, preview: outcome.preview });
  },
);
