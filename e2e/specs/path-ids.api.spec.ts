import { expect, test, type APIResponse } from "@playwright/test";
import { ACCOUNTS, auth, signIn } from "../support/api.ts";

/**
 * A wrong id in an address is the caller's mistake, so the answer is a 400.
 *
 * Most routes gave the id to Postgres as it came. Postgres does not read text
 * that is not a UUID, and the answer was a 500. `pathParam` now checks the id.
 *
 * The table has every route with an id in its address. Add a new route to it.
 * An address that does not decode, and a body that is not JSON, were a 500 too.
 */

/** A well-formed id that names nothing, for the other id of a route with two. */
const OTHER_ID = "00000000-0000-4000-8000-000000000000";

type Method = "GET" | "POST" | "PATCH" | "DELETE";

/** Method, path and parameter. `:bad` marks the id under test. */
const ROUTES: [Method, string, string][] = [
  ["GET", "/api/aircraft/:bad", "id"],
  ["GET", "/api/aircraft/:bad/maintenance", "id"],
  ["POST", "/api/aircraft/:bad/serviceability", "id"],
  ["POST", "/api/aircraft/:bad/retire", "id"],
  ["GET", "/api/aircraft/types/:bad/configurations", "id"],

  ["GET", "/api/airports/:bad", "id"],
  ["PATCH", "/api/airports/:bad", "id"],
  ["POST", "/api/airports/:bad/deactivate", "id"],

  ["GET", "/api/amenities/matrix/:bad", "aircraftId"],
  ["POST", "/api/amenities/assignments/:bad/remove", "id"],

  ["GET", "/api/crew/:bad", "id"],
  ["POST", "/api/crew/:bad/unavailability", "id"],
  ["DELETE", `/api/crew/:bad/unavailability/${OTHER_ID}`, "id"],
  ["DELETE", `/api/crew/${OTHER_ID}/unavailability/:bad`, "periodId"],

  ["GET", "/api/flights/:bad", "id"],
  ["PATCH", "/api/flights/:bad", "id"],
  ["DELETE", "/api/flights/:bad", "id"],
  ["POST", "/api/flights/:bad/duplicate", "id"],
  ["GET", "/api/flights/:bad/aircraft/candidates", "id"],
  ["POST", "/api/flights/:bad/aircraft", "id"],
  ["POST", "/api/flights/:bad/status", "id"],
  ["POST", "/api/flights/:bad/delay", "id"],
  ["POST", "/api/flights/:bad/gate", "id"],

  ["GET", "/api/flights/:bad/crew", "id"],
  ["GET", "/api/flights/:bad/crew/candidates", "id"],
  ["POST", "/api/flights/:bad/crew", "id"],
  ["DELETE", `/api/flights/:bad/crew/${OTHER_ID}`, "id"],
  ["DELETE", `/api/flights/${OTHER_ID}/crew/:bad`, "assignmentId"],

  ["GET", "/api/flights/:bad/seat-map", "id"],

  ["GET", "/api/schedules/:bad", "id"],
  ["PATCH", "/api/schedules/:bad", "id"],
  ["POST", "/api/schedules/:bad/generate", "id"],
  ["DELETE", "/api/schedules/:bad", "id"],
];

/** What a refusal says: its status, its code and the fields it names. */
async function refusal(response: APIResponse): Promise<string> {
  const { error } = (await response.json()) as {
    error?: { code: string; issues?: { path: string }[] };
  };
  const fields = (error?.issues ?? []).map((issue) => issue.path);
  return [response.status(), error?.code, ...fields].join(" ");
}

test.describe("a request the API cannot read", () => {
  test("every route refuses an id that is not one, and names it", async ({ request }) => {
    const token = await signIn(request, ACCOUNTS.superAdmin);

    const answers: string[] = [];
    for (const [method, path] of ROUTES) {
      // No body: the id is what these requests are refused for.
      const response = await request.fetch(path.replace(":bad", "not-an-id"), {
        method,
        headers: auth(token),
      });
      answers.push(`${method} ${path}: ${await refusal(response)}`);
    }

    // The code alone would not do. A route that did not check the id, and
    // refused the missing body, would give the same one.
    expect(answers).toEqual(
      ROUTES.map(
        ([method, path, parameter]) => `${method} ${path}: 400 VALIDATION_FAILED ${parameter}`,
      ),
    );
  });

  test("an address or a body that does not parse is refused too", async ({ request }) => {
    const token = await signIn(request, ACCOUNTS.superAdmin);

    // The last escape is cut short, so the address does not decode.
    const address = await request.get("/api/flights/%E0%A4%A", { headers: auth(token) });
    // A buffer, because Playwright makes valid JSON of a string.
    const body = await request.post("/api/flights", {
      headers: { ...auth(token), "content-type": "application/json" },
      data: Buffer.from("{"),
    });

    expect([await refusal(address), await refusal(body)]).toEqual([
      "400 VALIDATION_FAILED",
      "400 VALIDATION_FAILED",
    ]);
  });
});
