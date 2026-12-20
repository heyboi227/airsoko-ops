import { expect, test, type APIRequestContext } from "@playwright/test";
import { CABIN_CLASSES, CABIN_CLASS_LABELS } from "@airsoko/contracts";
import { ACCOUNTS, auth, signIn } from "../support/api.ts";
import {
  createBookedFlightFixture,
  type BookedFlightFixture,
  type LayoutRow,
  type SeatRow,
} from "../support/bookings.ts";
import type { Finding, Preview } from "../support/crew.ts";

/**
 * Phase 6, task 2: an aircraft change carries the flight's inventory with it.
 *
 * Seats are counted again against the new airframe, and a change is refused
 * only when it leaves more passengers without a seat than the flight has now
 * -- an oversold flight still takes a tail its own size, with a warning
 * (decision 51). Each passenger keeps their seat number and sits in the seat
 * with that number on the new airframe, in the cabin they booked; whoever it
 * cannot seat keeps the number, loses the seat, and is named before anyone
 * confirms. Releasing the airframe takes every seat off with it and keeps the
 * numbers for the next one.
 *
 * Every flight here is the private fixture from `support/bookings.ts`, sold
 * a month out; where each passenger should end up is worked out in this file
 * from the seat rows, not by the kernel that does the moving.
 */

const SOLD_STATUSES = ["held", "confirmed", "checked_in"];

interface FlightPage {
  aircraft: { id: string; registration: string } | null;
  inventory: { soldByCabin: Record<string, number> };
}

interface SeatsAudit {
  kept: number;
  cleared: string[];
  blocksMoved: string[];
  blocksLifted: string[];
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

/** Review, then apply acknowledging whatever the review raised, the way an operator would. */
async function changeAircraft(
  request: APIRequestContext,
  token: string,
  flightId: string,
  aircraftId: string | null,
  includeReturnLeg = false,
): Promise<Preview> {
  const path = `/api/flights/${flightId}/aircraft`;
  const preview = await reviewChange(request, token, flightId, aircraftId, includeReturnLeg);
  expect(preview.applicable, JSON.stringify(preview.findings)).toBe(true);
  const applied = await request.post(path, {
    headers: auth(token),
    data: {
      aircraftId,
      includeReturnLeg,
      mutation: { preview: false, acknowledgedWarnings: preview.requiresAcknowledgement },
    },
  });
  const text = await applied.text();
  expect(applied.status(), text).toBe(200);
  return preview;
}

async function reviewChange(
  request: APIRequestContext,
  token: string,
  flightId: string,
  aircraftId: string | null,
  includeReturnLeg = false,
): Promise<Preview> {
  const response = await request.post(`/api/flights/${flightId}/aircraft`, {
    headers: auth(token),
    data: { aircraftId, includeReturnLeg, mutation: { preview: true } },
  });
  const text = await response.text();
  expect(response.status(), text).toBe(200);
  return JSON.parse(text) as Preview;
}

/**
 * Where each passenger holding a seat number should sit on `layout`: the seat
 * with their number, in the cabin they booked, that can be sat in -- or none.
 */
function expectedSeats(coupons: readonly SeatRow[], layout: readonly LayoutRow[]) {
  const byLabel = new Map(layout.map((seat) => [seat.label, seat]));
  const kept = new Map<string, string>();
  const cleared: SeatRow[] = [];
  for (const coupon of coupons) {
    if (!coupon.seatLabel || !SOLD_STATUSES.includes(coupon.status)) continue;
    const seat = byLabel.get(coupon.seatLabel);
    if (seat && seat.cabinClass === coupon.cabinClass && seat.isServiceable) {
      kept.set(coupon.id, seat.id);
    } else {
      cleared.push(coupon);
    }
  }
  return { kept, cleared };
}

/** Blocks the new airframe has a seat for by number, in the cabin each stands in now. */
function blocksThatFit(
  blocks: readonly { id: string; seatId: string | null; seatLabel: string }[],
  from: readonly LayoutRow[],
  onto: readonly LayoutRow[],
) {
  const cabinOf = new Map(from.map((seat) => [seat.id, seat.cabinClass]));
  const ontoByLabel = new Map(onto.map((seat) => [seat.label, seat]));
  const moved = new Map<string, string>();
  const lifted: string[] = [];
  for (const block of blocks) {
    const seat = ontoByLabel.get(block.seatLabel);
    if (seat && block.seatId && seat.cabinClass === cabinOf.get(block.seatId)) {
      moved.set(block.id, seat.id);
    } else {
      lifted.push(block.seatLabel);
    }
  }
  return { moved, lifted };
}

function sorted(labels: readonly string[]): string[] {
  return [...labels].sort();
}

/** Seat numbers front to back: by row, then across it. */
function frontToBack(labels: readonly string[]): string[] {
  const parse = (label: string) => {
    const match = /^(\d+)([A-Z]+)$/.exec(label);
    return { row: Number(match?.[1] ?? 0), letter: match?.[2] ?? "" };
  };
  return [...labels].sort((a, b) => {
    const left = parse(a);
    const right = parse(b);
    return left.row - right.row || (left.letter < right.letter ? -1 : 1);
  });
}

function findingsWith(preview: Preview, code: string): Finding[] {
  return preview.findings.filter((finding) => finding.code === code);
}

/** Every passenger keeps their status and seat number; the seat is the one expected, or none. */
async function expectSeatedAsPlanned(
  fixture: BookedFlightFixture,
  flightId: string,
  before: readonly SeatRow[],
  kept: ReadonlyMap<string, string>,
) {
  const after = await fixture.coupons(flightId);
  expect(after.map((coupon) => coupon.id)).toEqual(before.map((coupon) => coupon.id));
  for (const coupon of after) {
    const was = before.find((each) => each.id === coupon.id);
    expect(coupon.status, coupon.id).toBe(was?.status);
    expect(coupon.seatLabel, coupon.id).toBe(was?.seatLabel);
    expect(coupon.seatId, `${coupon.seatLabel ?? "unseated"} ${coupon.id}`).toBe(
      kept.get(coupon.id) ?? null,
    );
  }
}

test.describe("An aircraft change carries the seats", () => {
  test("each passenger keeps their seat number, and whoever has no seat is named", async ({
    request,
  }) => {
    const token = await signIn(request, ACCOUNTS.opsController);
    const fixture = await createBookedFlightFixture(request, token, { sale: "within_smaller" });
    try {
      const { flight, current, smaller } = fixture;
      const before = await fixture.coupons();
      const blocksBefore = await fixture.blocks();
      const [fromLayout, ontoLayout] = await Promise.all([
        fixture.layout(current.id),
        fixture.layout(smaller.id),
      ]);
      const { kept, cleared } = expectedSeats(before, ontoLayout);
      const blocks = blocksThatFit(blocksBefore, fromLayout, ontoLayout);

      // Seated from the back of each cabin, so the smaller airframe has seats
      // for some of them and not others -- and one block of each kind.
      expect(kept.size).toBeGreaterThan(0);
      expect(cleared.length).toBeGreaterThan(0);
      expect(blocks.moved.size).toBe(1);
      expect(blocks.lifted).toHaveLength(1);

      const preview = await reviewChange(request, token, flight.id, smaller.id);

      // Everybody fits by number, so nothing about the seats sold is refused.
      expect(preview.applicable).toBe(true);
      expect(findingsWith(preview, "AIRCRAFT_CAPACITY_BELOW_SOLD")).toEqual([]);
      expect(findingsWith(preview, "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD")).toEqual([]);

      // Who has no seat is named before anyone confirms, as one warning about
      // the flight, by seat number and never by name.
      const orphaned = findingsWith(preview, "SEAT_ASSIGNMENTS_ORPHANED");
      expect(orphaned.map((finding) => [finding.severity, finding.title])).toEqual([
        ["warning", `${cleared.length} passengers on ${flight.flightNumber} to re-seat`],
      ]);
      expect(orphaned[0]?.subject?.id).toBe(flight.id);
      expect(orphaned[0]?.detail).toContain(smaller.registration);
      // The frontmost seat number heads its reason's list, so it is always named.
      expect(orphaned[0]?.detail).toContain(
        frontToBack(cleared.map((coupon) => coupon.seatLabel ?? ""))[0],
      );
      expect(preview.requiresAcknowledgement).toContain("SEAT_ASSIGNMENTS_ORPHANED");

      const consequence = (kind: string) => preview.consequences.find((c) => c.kind === kind);
      expect(consequence("seat_assignments_cleared")?.count).toBe(cleared.length);
      expect(consequence("seat_blocks_lifted")?.count).toBe(1);
      expect(consequence("seat_blocks_lifted")?.summary).toContain(blocks.lifted[0]);

      // The picker reaches the same verdict on the row (decision 34).
      const candidates = await request.get(`/api/flights/${flight.id}/aircraft/candidates`, {
        headers: auth(token),
      });
      const row = (
        (await candidates.json()) as { items: { id: string; preview: Preview }[] }
      ).items.find((item) => item.id === smaller.id);
      expect(row?.preview.requiresAcknowledgement).toEqual(preview.requiresAcknowledgement);
      expect(findingsWith(row?.preview ?? preview, "SEAT_ASSIGNMENTS_ORPHANED")).toEqual(
        orphaned,
      );

      await changeAircraft(request, token, flight.id, smaller.id);

      // Nobody is dropped, nobody's number changes, and nobody is put in a
      // seat they did not choose.
      await expectSeatedAsPlanned(fixture, flight.id, before, kept);

      const blocksAfter = await fixture.blocks();
      expect(blocksAfter.map((block) => [block.id, block.seatId])).toEqual(
        [...blocks.moved.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
      );

      // Still the same passengers, now counted against the new airframe.
      const page = await flightPage(request, token, flight.id);
      expect(page.aircraft?.id).toBe(smaller.id);
      expect(page.inventory.soldByCabin).toEqual(fixture.sold);

      // The trail says what moved, by seat number; the warning the operator
      // accepted stays open as the re-seating alert.
      const audit = await fixture.audit();
      expect(audit.map((entry) => entry.action)).toEqual(["flight.assign_aircraft"]);
      const seats = (audit[0]?.newValue as { seats: SeatsAudit }).seats;
      expect(seats.kept).toBe(kept.size);
      expect(sorted(seats.cleared)).toEqual(sorted(cleared.map((c) => c.seatLabel ?? "")));
      expect(seats.blocksLifted).toEqual(blocks.lifted);
      expect(seats.blocksMoved).toHaveLength(1);

      const alerts = await fixture.alerts();
      expect(alerts).toContainEqual({
        code: "SEAT_ASSIGNMENTS_ORPHANED",
        severity: "warning",
        title: `${cleared.length} passengers on ${flight.flightNumber} to re-seat`,
      });
    } finally {
      await fixture.remove();
    }
  });

  test("releasing the airframe takes the seats off and keeps their numbers for the next", async ({
    request,
  }) => {
    const token = await signIn(request, ACCOUNTS.opsController);
    const fixture = await createBookedFlightFixture(request, token);
    try {
      const { flight, current } = fixture;
      const before = await fixture.coupons();
      const seated = before.filter((coupon) => coupon.seatId !== null);
      const blocksBefore = await fixture.blocks();
      expect(seated.length).toBeGreaterThan(0);
      expect(blocksBefore).toHaveLength(1);

      const release = await changeAircraft(request, token, flight.id, null);
      const consequence = (kind: string) => release.consequences.find((c) => c.kind === kind);
      expect(consequence("seat_assignments_cleared")?.count).toBe(seated.length);
      expect(consequence("seat_blocks_lifted")?.count).toBe(1);

      // Off the airframe, nobody sits anywhere, and everybody keeps their number.
      const released = await fixture.coupons();
      expect(released.map((coupon) => [coupon.id, coupon.seatId, coupon.seatLabel])).toEqual(
        before.map((coupon) => [coupon.id, null, coupon.seatLabel]),
      );
      expect(await fixture.blocks()).toEqual([]);

      const [releaseAudit] = await fixture.audit();
      expect(releaseAudit?.action).toBe("flight.release_aircraft");
      const seats = (releaseAudit?.newValue as { seats: SeatsAudit }).seats;
      expect(sorted(seats.cleared)).toEqual(sorted(seated.map((c) => c.seatLabel ?? "")));
      expect(seats.blocksLifted).toEqual(blocksBefore.map((block) => block.seatLabel));

      // The same airframe back: every number finds its seat again, and with
      // no airframe on the flight there was nothing to carry a shortfall over
      // from -- there is none to find.
      const back = await changeAircraft(request, token, flight.id, current.id);
      expect(findingsWith(back, "SEAT_ASSIGNMENTS_ORPHANED")).toEqual([]);
      expect(findingsWith(back, "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD")).toEqual([]);

      const restored = await fixture.coupons();
      expect(restored.map((coupon) => [coupon.id, coupon.seatId, coupon.seatLabel])).toEqual(
        before.map((coupon) => [coupon.id, coupon.seatId, coupon.seatLabel]),
      );
    } finally {
      await fixture.remove();
    }
  });

  test("an oversold flight takes a tail its own size with a warning, never a smaller one", async ({
    request,
  }) => {
    const token = await signIn(request, ACCOUNTS.opsController);
    const fixture = await createBookedFlightFixture(request, token, { sale: "oversold" });
    try {
      const { flight, current, smaller, twin, sold } = fixture;
      if (!twin) throw new Error("The fixture promises a twin when the flight is oversold.");

      // Two passengers more than the airframe flying it seats, in one cabin.
      const over = CABIN_CLASSES.find(
        (cabin) => (sold[cabin] ?? 0) > (current.seatsByCabin[cabin] ?? 0),
      );
      if (!over) throw new Error("The fixture promises a cabin sold past its seats.");
      const name = CABIN_CLASS_LABELS[over];

      // A smaller airframe makes that worse, and is refused for it.
      const smallerReview = await reviewChange(request, token, flight.id, smaller.id);
      expect(smallerReview.applicable).toBe(false);
      const deeper = findingsWith(smallerReview, "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD").find(
        (finding) => finding.title.startsWith(`${name}:`),
      );
      expect(deeper?.severity).toBe("blocking");
      expect(deeper?.detail).toContain(`${current.registration} is 2 short there already`);

      // One fitted alike carries it over: a warning someone signs for, not a
      // refusal -- the passengers still need moving, and the flight can fly.
      const twinReview = await reviewChange(request, token, flight.id, twin.id);
      expect(twinReview.applicable).toBe(true);
      expect(
        findingsWith(twinReview, "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD").map((finding) => [
          finding.severity,
          finding.title,
        ]),
      ).toEqual([["warning", `${name}: still 2 passengers more than seats`]]);
      expect(
        findingsWith(twinReview, "AIRCRAFT_CAPACITY_BELOW_SOLD").map((finding) => [
          finding.severity,
          finding.title,
        ]),
      ).toEqual([["warning", "Still 2 passengers more than seats"]]);

      const before = await fixture.coupons();
      const twinLayout = await fixture.layout(twin.id);
      const { kept } = expectedSeats(before, twinLayout);

      await changeAircraft(request, token, flight.id, twin.id);

      const page = await flightPage(request, token, flight.id);
      expect(page.aircraft?.id).toBe(twin.id);
      expect(page.inventory.soldByCabin).toEqual(sold);
      await expectSeatedAsPlanned(fixture, flight.id, before, kept);
    } finally {
      await fixture.remove();
    }
  });

  test("carried onto the return leg, the seats on both legs move", async ({ request }) => {
    const token = await signIn(request, ACCOUNTS.opsController);
    const fixture = await createBookedFlightFixture(request, token, {
      sale: "within_smaller",
      withReturnLeg: true,
    });
    try {
      const { flight, returnLeg, smaller } = fixture;
      if (!returnLeg) throw new Error("The fixture promises a return leg.");
      const layout = await fixture.layout(smaller.id);
      const legs = await Promise.all(
        [flight, returnLeg].map(async (leg) => {
          const before = await fixture.coupons(leg.id);
          return { leg, before, ...expectedSeats(before, layout) };
        }),
      );

      const preview = await changeAircraft(request, token, flight.id, smaller.id, true);

      // Each leg names its own passengers to re-seat.
      expect(
        findingsWith(preview, "SEAT_ASSIGNMENTS_ORPHANED").map((finding) => finding.title),
      ).toEqual(
        legs.map(
          ({ leg, cleared }) =>
            `${cleared.length} passengers on ${leg.flightNumber} to re-seat`,
        ),
      );

      for (const { leg, before, kept } of legs) {
        const page = await flightPage(request, token, leg.id);
        expect(page.aircraft?.id, leg.flightNumber).toBe(smaller.id);
        await expectSeatedAsPlanned(fixture, leg.id, before, kept);
        const audit = await fixture.audit(leg.id);
        expect(audit.map((entry) => entry.action)).toEqual(["flight.assign_aircraft"]);
      }
    } finally {
      await fixture.remove();
    }
  });
});
