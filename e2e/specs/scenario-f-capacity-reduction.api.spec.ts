import { expect, test, type APIRequestContext } from "@playwright/test";
import { CABIN_CLASS_LABELS } from "@airsoko/contracts";
import { ACCOUNTS, auth, signIn } from "../support/api.ts";
import { createBookedFlightFixture, type BookedFlightFixture } from "../support/bookings.ts";
import type { Finding, Preview } from "../support/crew.ts";

/**
 * Scenario F -- Capacity reduction.
 *
 * "An aircraft change reduces seat capacity below the number of seats sold.
 * The system surfaces a critical warning, identifies the affected cabins or
 * assignments, and requires an explicit authorised resolution rather than
 * corrupting inventory."
 *
 * The rule has run on every aircraft assignment since Phase 3. Phase 6's
 * inventory model (decision 50) gave it seats to count. Nothing seeds a
 * booking yet and no screen sells one, so each test sells its own: a private
 * flight a month out, every cabin of its airframe booked, and the next size
 * down offered in its place -- an airframe the rules had nothing against
 * until the seats were sold. See `createBookedFlightFixture`.
 *
 * What resolves the refusal is moving passengers to another cabin or flight,
 * decided on 14 December. Nothing can move a passenger until Phase 6 task 6,
 * so that test waits in `pending-scenarios.api.spec.ts`.
 */

const CAPACITY_CODES = ["AIRCRAFT_CAPACITY_BELOW_SOLD", "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD"];

interface FlightPage {
  aircraft: { id: string; registration: string } | null;
  inventory: {
    soldByCabin: Record<string, number>;
    cabins: { cabinClass: string; capacity: number; sold: number }[];
    total: { sold: number };
  };
}

async function flightPage(
  request: APIRequestContext,
  token: string,
  id: string,
): Promise<FlightPage> {
  const response = await request.get(`/api/flights/${id}`, { headers: auth(token) });
  expect(response.status()).toBe(200);
  return ((await response.json()) as { flight: FlightPage }).flight;
}

/** The review of putting the smaller airframe on the flight, sector alone. */
async function review(
  request: APIRequestContext,
  token: string,
  fixture: BookedFlightFixture,
): Promise<Preview> {
  const response = await request.post(`/api/flights/${fixture.flight.id}/aircraft`, {
    headers: auth(token),
    data: {
      aircraftId: fixture.smaller.id,
      includeReturnLeg: false,
      mutation: { preview: true },
    },
  });
  const text = await response.text();
  expect(response.status(), text).toBe(200);
  return JSON.parse(text) as Preview;
}

function blockingFindings(findings: readonly Finding[]): Finding[] {
  return findings.filter((finding) => finding.severity === "blocking");
}

function totalOf(byCabin: Partial<Record<string, number>>): number {
  return Object.values(byCabin).reduce<number>((sum, seats) => sum + (seats ?? 0), 0);
}

test.describe("Scenario F: capacity reduction", () => {
  test("a smaller aircraft below seats sold raises a critical finding", async ({ request }) => {
    const token = await signIn(request, ACCOUNTS.opsController);
    const fixture = await createBookedFlightFixture(request, token);
    try {
      const { flight, current, smaller, sold, shortfall, shortCabins } = fixture;

      // The flight page counts the seats the rule is about to read, from the
      // same kernel: no infant, nobody who has cancelled.
      const page = await flightPage(request, token, flight.id);
      expect(page.aircraft?.id).toBe(current.id);
      expect(page.inventory.soldByCabin).toEqual(sold);

      const preview = await review(request, token, fixture);
      expect(preview.applicable).toBe(false);

      // The rules had nothing against this airframe on the empty flight -- the
      // fixture chose it for that -- so the seats are the whole refusal.
      const blocking = blockingFindings(preview.findings);
      expect(blocking.map((finding) => finding.code)).toEqual([
        "AIRCRAFT_CAPACITY_BELOW_SOLD",
        ...shortCabins.map(() => "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD"),
      ]);

      // A total, with both figures it comes from.
      const totalSold = totalOf(sold);
      const total = blocking[0];
      expect(total?.title).toBe(
        `${totalSold - smaller.seatCapacity} passengers more than seats`,
      );
      expect(total?.detail).toContain(`${flight.flightNumber} has ${totalSold} seats sold`);
      expect(total?.detail).toContain(`${smaller.registration} has ${smaller.seatCapacity}`);

      // And not just a total: every short cabin by name, front to back, each
      // with its own shortfall, and only the cabins that are short.
      expect(shortCabins.length).toBeGreaterThanOrEqual(2);
      const cabins = blocking.slice(1);
      expect(cabins.map((finding) => finding.title)).toEqual(
        shortCabins.map(
          (cabin) =>
            `${CABIN_CLASS_LABELS[cabin]}: ${shortfall[cabin]} passengers more than seats`,
        ),
      );
      shortCabins.forEach((cabin, index) => {
        const detail = cabins[index]?.detail ?? "";
        expect(detail, cabin).toContain(smaller.registration);
        // "14 sold", or "14 seats sold" where the airframe has no such cabin.
        expect(detail, cabin).toMatch(new RegExp(`\\b${sold[cabin]} (seats )?sold\\b`));
        expect(detail, cabin).toContain(flight.flightNumber);
        expect(detail, cabin).toContain("another cabin or flight");
      });
      // The cabins account for the whole of the total between them.
      expect(totalOf(shortfall)).toBe(totalSold - smaller.seatCapacity);

      // The picker says so on the row, before the airframe is chosen, with
      // the same findings the review reaches (decision 34).
      const candidates = await request.get(`/api/flights/${flight.id}/aircraft/candidates`, {
        headers: auth(token),
      });
      expect(candidates.status()).toBe(200);
      const row = (
        (await candidates.json()) as { items: { id: string; preview: Preview }[] }
      ).items.find((item) => item.id === smaller.id);
      expect(row?.preview.applicable).toBe(false);
      expect(
        blockingFindings(row?.preview.findings ?? []).map((finding) => finding.title),
      ).toEqual(blocking.map((finding) => finding.title));
    } finally {
      await fixture.remove();
    }
  });

  test("inventory is never silently corrupted", async ({ request }) => {
    const token = await signIn(request, ACCOUNTS.opsController);
    const fixture = await createBookedFlightFixture(request, token);
    try {
      const { flight, current, smaller } = fixture;
      const before = await fixture.snapshot();
      const pageBefore = await flightPage(request, token, flight.id);
      const preview = await review(request, token, fixture);

      // Apply it anyway, accepting every warning the review raised and naming
      // the capacity codes as if they were warnings too. A blocking finding is
      // not acknowledged away, and holding every permission does not change
      // that: the swap is refused for the role that runs the operation and for
      // the one that can do anything.
      for (const account of [ACCOUNTS.opsController, ACCOUNTS.superAdmin]) {
        const actor = await signIn(request, account);
        const applied = await request.post(`/api/flights/${flight.id}/aircraft`, {
          headers: auth(actor),
          data: {
            aircraftId: smaller.id,
            includeReturnLeg: false,
            mutation: {
              preview: false,
              acknowledgedWarnings: [...preview.requiresAcknowledgement, ...CAPACITY_CODES],
              reason: "Scenario F: the passengers will fit somehow",
            },
          },
        });
        const text = await applied.text();
        expect(applied.status(), `${account}: ${text}`).toBe(422);
        const { error } = JSON.parse(text) as { error: { code: string; findings?: Finding[] } };
        expect(error.code).toBe("RULE_VIOLATION");
        // The refusal carries the same cabins the review named.
        expect(blockingFindings(error.findings ?? []).map((finding) => finding.title)).toEqual(
          blockingFindings(preview.findings).map((finding) => finding.title),
        );
      }

      // Byte for byte: every coupon keeps its status and its seat, every
      // segment its cabin, the seat block its seat, the flight its airframe.
      expect(await fixture.snapshot()).toBe(before);

      // The operation reads the same flight it did before anyone tried.
      const pageAfter = await flightPage(request, token, flight.id);
      expect(pageAfter.aircraft?.id).toBe(current.id);
      expect(pageAfter.inventory).toEqual(pageBefore.inventory);

      // And nothing was written about a change that did not happen: no audit
      // entry claiming a swap, no alert for a flight that kept its aeroplane.
      expect(await fixture.trail()).toEqual({ audit: 0, alerts: 0 });
    } finally {
      await fixture.remove();
    }
  });
});
