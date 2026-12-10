import { expect, test, type APIRequestContext } from "@playwright/test";
import { ACCOUNTS, applyAcknowledging, auth, signIn } from "../support/api.ts";
import {
  acceptableCandidate,
  crewBoard as board,
  dayFromToday,
  readJson,
  uncrewedA320Sectors,
  type Board,
  type BoardFlight,
  type Candidate,
  type ComplementLine,
  type Finding,
  type Preview,
} from "../support/crew.ts";

/**
 * Crew: Scenario D, and the rest of what rostering promises.
 *
 * "A scheduler attempts to assign a pilot without the required aircraft
 * rating or with an overlapping duty. The system presents a precise blocking
 * reason and does not silently save an invalid assignment."
 *
 * The tests that need an empty seat take one from past the published roster
 * (`support/crew.ts`); the tests that need a rostered person take one from
 * inside it. Everything a test writes, it puts back.
 */

interface FlightCrew {
  flightId: string;
  status: string;
  complement: ComplementLine[];
  assigned: {
    assignmentId: string;
    crewMemberId: string;
    position: string;
    findings: Finding[];
  }[];
  openPositions: number;
}

interface CrewListItem {
  id: string;
  employeeId: string;
  rank: string;
  active: boolean;
  typeRatings: { typeRating: string; expiresOn: string; valid: boolean }[];
}

interface Profile extends CrewListItem {
  unavailability: { id: string; startsOn: string; endsOn: string }[];
  roster: { assignmentId: string; flightId: string; position: string; departure: string }[];
}

interface ErrorBody {
  error: { code: string; message: string; findings?: Finding[] };
}

const flightCrew = (request: APIRequestContext, token: string, flightId: string) =>
  readJson<FlightCrew>(request, `/api/flights/${flightId}/crew`, token);

const profile = (request: APIRequestContext, token: string, crewId: string) =>
  readJson<Profile>(request, `/api/crew/${crewId}`, token);

/** Two uncrewed sectors whose blocks overlap: nobody can fly both. */
function overlappingPair(sectors: readonly BoardFlight[]): [BoardFlight, BoardFlight] {
  for (const first of sectors) {
    for (const second of sectors) {
      if (first.flightId === second.flightId) continue;
      if (
        Date.parse(first.departure) < Date.parse(second.arrival) &&
        Date.parse(second.departure) < Date.parse(first.arrival)
      ) {
        return [first, second];
      }
    }
  }
  throw new Error("No two uncrewed A320 sectors overlap on the days searched.");
}

/**
 * A captain who flies the turboprop and nothing else, with that rating good
 * well past the days these tests use -- so the refusal is about the jet, not
 * about a lapse.
 */
async function turbopropCaptain(request: APIRequestContext, token: string) {
  const { items } = await readJson<{ items: CrewListItem[] }>(request, "/api/crew", token, {
    rank: "captain",
    typeRating: "ATR72",
  });
  const horizon = dayFromToday(14);
  const pilot = items.find(
    (item) =>
      item.active &&
      item.typeRatings.length > 0 &&
      item.typeRatings.every(
        (rating) => rating.typeRating === "ATR72" && rating.expiresOn > horizon,
      ),
  );
  if (!pilot) throw new Error("The seed has no ATR-only captain.");
  return pilot;
}

async function previewAssignment(
  request: APIRequestContext,
  token: string,
  flightId: string,
  crewMemberId: string,
  position: string,
): Promise<Preview> {
  const response = await request.post(`/api/flights/${flightId}/crew`, {
    headers: auth(token),
    data: { crewMemberId, position, mutation: { preview: true } },
  });
  const text = await response.text();
  // A refusal is still a preview: the evaluation comes back to be read.
  expect(response.status(), `preview: ${text}`).toBe(200);
  return JSON.parse(text) as Preview;
}

/**
 * Try to apply an assignment, acknowledging every warning its preview raised
 * -- so a refusal cannot be blamed on a warning nobody ticked.
 */
async function attemptAssignment(
  request: APIRequestContext,
  token: string,
  flightId: string,
  crewMemberId: string,
  position: string,
  preview: Preview,
) {
  return request.post(`/api/flights/${flightId}/crew`, {
    headers: auth(token),
    data: {
      crewMemberId,
      position,
      mutation: { preview: false, acknowledgedWarnings: preview.requiresAcknowledgement },
    },
  });
}

async function assign(
  request: APIRequestContext,
  token: string,
  flightId: string,
  crewMemberId: string,
  position: string,
): Promise<string> {
  const response = await applyAcknowledging(
    request,
    "POST",
    `/api/flights/${flightId}/crew`,
    token,
    { crewMemberId, position },
  );
  const text = await response.text();
  expect(response.status(), `assign: ${text}`).toBe(201);
  return (JSON.parse(text) as { assignment: { assignmentId: string } }).assignment.assignmentId;
}

async function release(
  request: APIRequestContext,
  token: string,
  flightId: string,
  assignmentId: string,
) {
  const response = await applyAcknowledging(
    request,
    "DELETE",
    `/api/flights/${flightId}/crew/${assignmentId}`,
    token,
  );
  expect(response.status(), `release: ${await response.text()}`).toBe(200);
}

test.describe("Scenario D: crew incompatibility", () => {
  test("a pilot without the type rating is refused with a precise reason", async ({
    request,
  }) => {
    const token = await signIn(request, ACCOUNTS.crewScheduler);
    const [flight] = await uncrewedA320Sectors(request, token);
    if (!flight?.aircraft) throw new Error("unreachable");
    const pilot = await turbopropCaptain(request, token);
    const before = await flightCrew(request, token, flight.flightId);

    // Said before anyone commits to it.
    const preview = await previewAssignment(
      request,
      token,
      flight.flightId,
      pilot.id,
      "captain",
    );
    expect(preview.applicable).toBe(false);
    const rating = preview.findings.find((item) => item.code === "CREW_MISSING_TYPE_RATING");
    expect(rating?.severity).toBe("blocking");
    // Precise: the rating the sector needs, the airframe that needs it, and
    // what the pilot holds instead.
    expect(rating?.title).toBe(`Not rated on the ${flight.aircraft.typeRating}`);
    expect(rating?.detail).toContain(flight.aircraft.registration);
    expect(rating?.detail).toContain(flight.aircraft.typeCode);
    expect(rating?.detail).toContain(`${flight.aircraft.typeRating} type rating`);
    expect(rating?.detail).toContain("ATR72");
    expect(rating?.subject?.id).toBe(pilot.id);

    // And refused when applied, however many warnings are acknowledged.
    const refused = await attemptAssignment(
      request,
      token,
      flight.flightId,
      pilot.id,
      "captain",
      preview,
    );
    expect(refused.status()).toBe(422);
    const body = (await refused.json()) as ErrorBody;
    expect(body.error.code).toBe("RULE_VIOLATION");
    expect(body.error.findings?.map((item) => item.code)).toContain("CREW_MISSING_TYPE_RATING");

    const after = await flightCrew(request, token, flight.flightId);
    expect(after.assigned).toEqual(before.assigned);
  });

  test("an overlapping duty is refused and names the conflicting flight", async ({
    request,
  }) => {
    const token = await signIn(request, ACCOUNTS.crewScheduler);
    const [first, second] = overlappingPair(await uncrewedA320Sectors(request, token));
    const captain = await acceptableCandidate(request, token, first.flightId, "captain");
    const assignmentId = await assign(
      request,
      token,
      first.flightId,
      captain.crewMemberId,
      "captain",
    );

    try {
      const before = await flightCrew(request, token, second.flightId);
      const preview = await previewAssignment(
        request,
        token,
        second.flightId,
        captain.crewMemberId,
        "captain",
      );
      expect(preview.applicable).toBe(false);
      const overlap = preview.findings.find((item) => item.code === "CREW_OVERLAPPING_DUTY");
      expect(overlap?.severity).toBe("blocking");
      expect(overlap?.title).toBe(`Already on ${first.flightNumber}`);
      expect(overlap?.detail).toContain(first.flightNumber);
      expect(overlap?.detail).toContain(second.flightNumber);
      // The other flight is a reference, not just a word in a sentence: it is
      // what the alert and the screen link to.
      expect(overlap?.related).toContainEqual({
        kind: "flight",
        id: first.flightId,
        label: first.flightNumber,
      });

      const refused = await attemptAssignment(
        request,
        token,
        second.flightId,
        captain.crewMemberId,
        "captain",
        preview,
      );
      expect(refused.status()).toBe(422);
      const body = (await refused.json()) as ErrorBody;
      expect(body.error.code).toBe("RULE_VIOLATION");
      expect(body.error.findings?.map((item) => item.code)).toContain("CREW_OVERLAPPING_DUTY");

      const after = await flightCrew(request, token, second.flightId);
      expect(after.assigned).toEqual(before.assigned);
    } finally {
      await release(request, token, first.flightId, assignmentId);
    }
  });

  test("nothing invalid is persisted after a refusal", async ({ request }) => {
    const token = await signIn(request, ACCOUNTS.crewScheduler);
    const sectors = await uncrewedA320Sectors(request, token);
    const [first, second] = overlappingPair(sectors);
    const pilot = await turbopropCaptain(request, token);
    const date = second.serviceDate;
    const boardBefore = await board(request, token, date);
    const pilotBefore = await profile(request, token, pilot.id);

    // Refused for the rating...
    const ratingPreview = await previewAssignment(
      request,
      token,
      second.flightId,
      pilot.id,
      "captain",
    );
    expect(
      (
        await attemptAssignment(
          request,
          token,
          second.flightId,
          pilot.id,
          "captain",
          ratingPreview,
        )
      ).status(),
    ).toBe(422);

    // ...and for the overlap.
    const captain = await acceptableCandidate(request, token, first.flightId, "captain");
    const assignmentId = await assign(
      request,
      token,
      first.flightId,
      captain.crewMemberId,
      "captain",
    );
    try {
      const captainBefore = await profile(request, token, captain.crewMemberId);
      const overlapPreview = await previewAssignment(
        request,
        token,
        second.flightId,
        captain.crewMemberId,
        "captain",
      );
      expect(
        (
          await attemptAssignment(
            request,
            token,
            second.flightId,
            captain.crewMemberId,
            "captain",
            overlapPreview,
          )
        ).status(),
      ).toBe(422);

      // Neither person's roster gained the sector, and the sector did not
      // gain either person: read from both sides, and from the board.
      expect((await profile(request, token, pilot.id)).roster).toEqual(pilotBefore.roster);
      expect((await profile(request, token, captain.crewMemberId)).roster).toEqual(
        captainBefore.roster,
      );
      const secondCrew = await flightCrew(request, token, second.flightId);
      expect(secondCrew.assigned.map((item) => item.crewMemberId)).not.toContain(pilot.id);
      expect(secondCrew.assigned.map((item) => item.crewMemberId)).not.toContain(
        captain.crewMemberId,
      );
      const boardAfter = await board(request, token, date);
      const row = (day: Board) => day.items.find((item) => item.flightId === second.flightId);
      expect(row(boardAfter)?.crew).toEqual(row(boardBefore)?.crew);
    } finally {
      await release(request, token, first.flightId, assignmentId);
    }
  });
});

test.describe("rostering", () => {
  test("an assignment and its release both go through the review, and the open seat is named", async ({
    request,
  }) => {
    const token = await signIn(request, ACCOUNTS.crewScheduler);
    const [flight] = await uncrewedA320Sectors(request, token);
    if (!flight) throw new Error("unreachable");
    const officer = await acceptableCandidate(request, token, flight.flightId, "first_officer");

    const assignmentId = await assign(
      request,
      token,
      flight.flightId,
      officer.crewMemberId,
      "first_officer",
    );
    let released = false;
    try {
      const seated = await flightCrew(request, token, flight.flightId);
      expect(seated.assigned).toContainEqual(
        expect.objectContaining({
          assignmentId,
          crewMemberId: officer.crewMemberId,
          position: "first_officer",
        }),
      );
      expect(seated.complement).toContainEqual({
        position: "first_officer",
        required: 1,
        assigned: 1,
      });

      // Taking them off leaves the seat empty, which is a warning that has
      // to be accepted -- not a silent side effect.
      const path = `/api/flights/${flight.flightId}/crew/${assignmentId}`;
      const preview = (await (
        await request.delete(path, {
          headers: auth(token),
          data: { mutation: { preview: true } },
        })
      ).json()) as Preview;
      expect(preview.requiresAcknowledgement).toContain("CREW_POSITION_UNFILLED");

      const unacknowledged = await request.delete(path, {
        headers: auth(token),
        data: { mutation: { preview: false } },
      });
      expect(unacknowledged.status()).toBe(412);

      const applied = await request.delete(path, {
        headers: auth(token),
        data: {
          mutation: { preview: false, acknowledgedWarnings: preview.requiresAcknowledgement },
        },
      });
      expect(applied.status()).toBe(200);
      released = true;

      const after = await flightCrew(request, token, flight.flightId);
      expect(after.assigned.map((item) => item.crewMemberId)).not.toContain(
        officer.crewMemberId,
      );
    } finally {
      if (!released) await release(request, token, flight.flightId, assignmentId);
    }
  });

  test("the picker offers everyone who could sit there, judged, refused ones last", async ({
    request,
  }) => {
    const token = await signIn(request, ACCOUNTS.crewScheduler);
    const [flight] = await uncrewedA320Sectors(request, token);
    if (!flight) throw new Error("unreachable");
    const { items } = await readJson<{ items: Candidate[] }>(
      request,
      `/api/flights/${flight.flightId}/crew/candidates`,
      token,
      { position: "captain" },
    );

    // Only a captain takes the captain's seat.
    expect(new Set(items.map((item) => item.rank))).toEqual(new Set(["captain"]));

    // Clear, then needing acknowledgement, then refused -- and somebody the
    // rules would take is on offer.
    const verdict = (preview: Preview) =>
      !preview.applicable ? 2 : preview.requiresAcknowledgement.length > 0 ? 1 : 0;
    const order = items.map((item) => verdict(item.preview));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order.some((rank) => rank < 2)).toBe(true);

    // The turboprop captains are in the list -- refused, with the reason.
    // (A candidate's ratings are the valid ones only.)
    const turboprop = items.filter(
      (item) =>
        item.typeRatings.length > 0 && item.typeRatings.every((rating) => rating === "ATR72"),
    );
    expect(turboprop.length).toBeGreaterThan(0);
    for (const item of turboprop) {
      expect(item.preview.applicable).toBe(false);
      expect(item.preview.findings.map((finding) => finding.code)).toContain(
        "CREW_MISSING_TYPE_RATING",
      );
    }
  });

  test("the board, each flight's crew and the dashboard tell the same story", async ({
    request,
  }) => {
    const token = await signIn(request, ACCOUNTS.crewScheduler);
    const date = dayFromToday(0);
    const day = await board(request, token, date);
    const { totals } = day;
    const operating = day.items.filter((item) => item.status !== "cancelled");

    expect(totals.flights).toBe(operating.length);
    expect(totals.crewed + totals.short + totals.withoutAircraft).toBe(totals.flights);
    expect(totals.openPositions).toBe(
      operating.reduce((sum, item) => sum + item.openPositions, 0),
    );

    for (const item of operating.filter((entry) => entry.aircraft).slice(0, 8)) {
      const crew = await flightCrew(request, token, item.flightId);
      expect(crew.complement).toEqual(item.complement);
      expect(crew.openPositions).toBe(item.openPositions);
      expect(crew.assigned.map((entry) => entry.assignmentId).sort()).toEqual(
        item.crew.map((entry) => entry.assignmentId).sort(),
      );
    }

    const dashboard = await readJson<{
      crew: {
        flightsShortOfCrew: number;
        openPositions: number;
        flightsWithoutComplement: number;
      };
    }>(request, "/api/analytics/dashboard", token, { date });
    expect(dashboard.crew.flightsShortOfCrew).toBe(totals.short);
    expect(dashboard.crew.openPositions).toBe(totals.openPositions);
    expect(dashboard.crew.flightsWithoutComplement).toBe(totals.withoutAircraft);
  });

  test("an absence takes the person off every sector it covers, says so first, and can be withdrawn", async ({
    request,
  }) => {
    const token = await signIn(request, ACCOUNTS.crewScheduler);

    // Someone rostered two days out: inside the published roster, not flown.
    const date = dayFromToday(2);
    const day = await board(request, token, date);
    const flight = day.items.find(
      (item) =>
        item.status === "scheduled" && item.crew.some((seat) => seat.position === "cabin_crew"),
    );
    const seat = flight?.crew.find((item) => item.position === "cabin_crew");
    if (!flight || !seat) throw new Error(`Nobody rostered in the cabin on ${date}.`);
    const person = seat.crewMemberId;
    const before = await profile(request, token, person);

    const path = `/api/crew/${person}/unavailability`;
    const absence = { kind: "sick", startsOn: date, endsOn: date };
    const preview = (await (
      await request.post(path, {
        headers: auth(token),
        data: { ...absence, mutation: { preview: true } },
      })
    ).json()) as Preview;
    expect(preview.requiresAcknowledgement).toContain("CREW_UNAVAILABLE");
    const leaving = preview.consequences.find((item) => item.kind === "crew_released");
    expect(leaving?.count).toBeGreaterThanOrEqual(1);
    expect(preview.consequences.map((item) => item.kind)).toContain("alerts_raised");

    // Not without saying yes to it.
    const unacknowledged = await request.post(path, {
      headers: auth(token),
      data: { ...absence, mutation: { preview: false } },
    });
    expect(unacknowledged.status()).toBe(412);
    expect((await profile(request, token, person)).roster).toEqual(before.roster);

    const recorded = await request.post(path, {
      headers: auth(token),
      data: {
        ...absence,
        mutation: { preview: false, acknowledgedWarnings: preview.requiresAcknowledgement },
      },
    });
    expect(recorded.status(), await recorded.text()).toBe(201);
    const periodId = ((await recorded.json()) as { unavailability: { id: string } })
      .unavailability.id;

    let gone: Profile["roster"] = [];
    try {
      const during = await profile(request, token, person);
      expect(during.unavailability.map((item) => item.id)).toContain(periodId);
      gone = before.roster.filter(
        (sector) => !during.roster.some((other) => other.assignmentId === sector.assignmentId),
      );
      // Exactly the sectors the preview said, and the one this test chose.
      expect(gone).toHaveLength(leaving?.count ?? -1);
      expect(gone.map((sector) => sector.flightId)).toContain(flight.flightId);

      const crew = await flightCrew(request, token, flight.flightId);
      expect(crew.assigned.map((item) => item.crewMemberId)).not.toContain(person);
      expect(crew.openPositions).toBeGreaterThanOrEqual(1);

      // And nobody can put them back while they are away.
      const again = await previewAssignment(
        request,
        token,
        flight.flightId,
        person,
        "cabin_crew",
      );
      expect(again.applicable).toBe(false);
      expect(again.findings.map((item) => item.code)).toContain("CREW_UNAVAILABLE");
    } finally {
      const withdrawn = await applyAcknowledging(
        request,
        "DELETE",
        `${path}/${periodId}`,
        token,
      );
      expect(withdrawn.status(), await withdrawn.text()).toBe(200);

      // Withdrawing frees the days and puts nobody back on a flight; this
      // test does that itself, so the roster is as it found it.
      for (const sector of [...gone].sort((a, b) => a.departure.localeCompare(b.departure))) {
        await assign(request, token, sector.flightId, person, sector.position);
      }
    }

    const restored = await profile(request, token, person);
    expect(restored.unavailability.map((item) => item.id)).not.toContain(periodId);
    expect(restored.roster.map((sector) => sector.flightId).sort()).toEqual(
      before.roster.map((sector) => sector.flightId).sort(),
    );
  });
});

test.describe("the crew permission boundary", () => {
  test("a role with no use for a roster cannot read one", async ({ request }) => {
    const scheduler = await signIn(request, ACCOUNTS.crewScheduler);
    const [flight] = (await board(request, scheduler, dayFromToday(0))).items;
    if (!flight) throw new Error("No flights today.");

    const token = await signIn(request, ACCOUNTS.bookingAdmin);
    for (const path of ["/api/crew", `/api/flights/${flight.flightId}/crew`]) {
      const response = await request.get(path, { headers: auth(token) });
      expect(response.status(), path).toBe(403);
      const body = (await response.json()) as ErrorBody;
      expect(body.error.code).toBe("FORBIDDEN");
      expect(body.error.message).toContain("crew:read");
    }
    const boardResponse = await request.get("/api/crew/board", {
      headers: auth(token),
      params: { date: dayFromToday(0) },
    });
    expect(boardResponse.status()).toBe(403);
  });

  test("reading a roster is not changing one", async ({ request }) => {
    const scheduler = await signIn(request, ACCOUNTS.crewScheduler);
    const [flight] = await uncrewedA320Sectors(request, scheduler);
    if (!flight) throw new Error("unreachable");
    const officer = await acceptableCandidate(
      request,
      scheduler,
      flight.flightId,
      "first_officer",
    );

    // The fleet manager reads crew -- a swap is checked against it -- but
    // does not roster anyone.
    const fleet = await signIn(request, ACCOUNTS.fleetManager);
    expect((await request.get("/api/crew", { headers: auth(fleet) })).status()).toBe(200);
    const picker = await request.get(`/api/flights/${flight.flightId}/crew/candidates`, {
      headers: auth(fleet),
      params: { position: "captain" },
    });
    expect(picker.status()).toBe(403);
    expect(((await picker.json()) as ErrorBody).error.message).toContain("flight:assign_crew");
    const assignment = await request.post(`/api/flights/${flight.flightId}/crew`, {
      headers: auth(fleet),
      data: {
        crewMemberId: officer.crewMemberId,
        position: "first_officer",
        mutation: { preview: true },
      },
    });
    expect(assignment.status()).toBe(403);

    // The controller may move people between flights on the day, but an
    // absence is the crew office's record to keep.
    const ops = await signIn(request, ACCOUNTS.opsController);
    const opsAssignment = await request.post(`/api/flights/${flight.flightId}/crew`, {
      headers: auth(ops),
      data: {
        crewMemberId: officer.crewMemberId,
        position: "first_officer",
        mutation: { preview: true },
      },
    });
    expect(opsAssignment.status()).toBe(200);
    const absence = await request.post(`/api/crew/${officer.crewMemberId}/unavailability`, {
      headers: auth(ops),
      data: {
        kind: "sick",
        startsOn: dayFromToday(4),
        endsOn: dayFromToday(4),
        mutation: { preview: true },
      },
    });
    expect(absence.status()).toBe(403);
    expect(((await absence.json()) as ErrorBody).error.message).toContain("crew:write");
  });
});
