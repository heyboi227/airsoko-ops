import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import {
  CABIN_CLASSES,
  type Dashboard,
  type FlightDetail,
  type FlightLoad,
  type FlightSeatMap,
  type FlightSummary,
  type LiveSnapshot,
} from "@airsoko/contracts";
import { DEFAULT_POLICY } from "@airsoko/domain";
import { db } from "../../apps/api/src/db/client.ts";
import {
  bookingSegments,
  bookings,
  coupons,
  flightSeatBlocks,
  passengers,
} from "../../apps/api/src/db/schema/index.ts";
import { ACCOUNTS, auth, signIn } from "../support/api.ts";
import { createBookedFlightFixture } from "../support/bookings.ts";
import { dayFromToday, readJson } from "../support/crew.ts";

/**
 * Inventory on every screen: the board, the flight page, the live map, the
 * dashboard and the seat map count the same seats (decision 53).
 *
 * They all read the one inventory kernel, so these tests hold the screens to
 * each other rather than to a count of their own. The one figure the dashboard
 * counts apart from the flights, its bookings, is checked against the tables.
 */

/** Flights that sell no seats, and so carry nobody. */
const NOT_SELLING = ["positioning", "cargo", "maintenance_ferry"];

/** The seat figures that add up across flights and across cabins. */
const SEAT_FIGURES = [
  "capacity",
  "sold",
  "blocked",
  "available",
  "checkedIn",
  "standby",
  "infants",
  "oversold",
] as const;

function sumOf<T>(items: readonly T[], pick: (item: T) => number): number {
  return items.reduce((sum, item) => sum + pick(item), 0);
}

async function dayBoard(
  request: APIRequestContext,
  token: string,
  date: string,
): Promise<FlightSummary[]> {
  const board = await readJson<{ items: FlightSummary[]; truncated: boolean }>(
    request,
    "/api/flights",
    token,
    { from: date, to: date, limit: "1000" },
  );
  expect(board.truncated).toBe(false);
  return board.items;
}

async function flightPage(
  request: APIRequestContext,
  token: string,
  id: string,
): Promise<FlightDetail> {
  const body = await readJson<{ flight: FlightDetail }>(request, `/api/flights/${id}`, token);
  return body.flight;
}

/** The flight page's own seat figures, in the shape of a load. */
function loadOfInventory(inventory: FlightDetail["inventory"]): FlightLoad {
  return {
    ...inventory.total,
    capacitySource: inventory.capacitySource,
    provisional: inventory.provisional,
  };
}

/** Bookings with somebody travelling on these flights, counted from the tables. */
async function bookingsTravelling(flightIds: string[]): Promise<number> {
  const [row] = await db
    .select({ bookings: sql<number>`count(distinct ${bookingSegments.bookingId})::int` })
    .from(bookingSegments)
    .innerJoin(coupons, eq(coupons.bookingSegmentId, bookingSegments.id))
    .where(
      and(
        inArray(bookingSegments.flightInstanceId, flightIds),
        ne(coupons.status, "cancelled"),
      ),
    );
  return row?.bookings ?? 0;
}

/** The names and addresses of everyone booked on a flight, from the tables. */
async function identitiesOn(flightId: string): Promise<string[]> {
  const rows = await db
    .select({
      firstName: passengers.firstName,
      lastName: passengers.lastName,
      email: passengers.email,
      contactEmail: bookings.contactEmail,
    })
    .from(coupons)
    .innerJoin(passengers, eq(passengers.id, coupons.passengerId))
    .innerJoin(bookings, eq(bookings.id, passengers.bookingId))
    .where(eq(coupons.flightInstanceId, flightId));
  const identities = rows.flatMap((row) => [
    row.firstName,
    row.lastName,
    row.email,
    row.contactEmail,
  ]);
  return [...new Set(identities.filter((value): value is string => Boolean(value)))];
}

test.describe("Inventory on every screen", () => {
  test("the board, the flight page and the live map read one load", async ({ request }) => {
    const token = await signIn(request, ACCOUNTS.opsController);
    const board = [
      ...(await dayBoard(request, token, dayFromToday(0))),
      ...(await dayBoard(request, token, dayFromToday(1))),
    ];

    // Each kind of capacity the board shows, the most oversold flight, and then
    // others spread through the two days to make about eight.
    const sample = new Map<string, FlightSummary>();
    for (const flight of [
      board.find((item) => item.aircraft && item.status !== "cancelled"),
      board.find((item) => !item.aircraft && item.status !== "cancelled"),
      board.find((item) => item.status === "cancelled"),
      [...board].sort((a, b) => b.load.oversold - a.load.oversold)[0],
    ]) {
      if (flight) sample.set(flight.id, flight);
    }
    const stride = Math.max(1, Math.floor(board.length / 8));
    for (let i = 0; sample.size < 8 && i < board.length; i += stride) {
      const flight = board[i];
      if (flight) sample.set(flight.id, flight);
    }
    expect(sample.size).toBeGreaterThan(0);

    for (const flight of sample.values()) {
      const page = await flightPage(request, token, flight.id);
      expect(page.load, flight.flightNumber).toEqual(flight.load);
      expect(loadOfInventory(page.inventory), flight.flightNumber).toEqual(flight.load);
    }

    // The whole of today, so there are flights to compare whatever the hour.
    const live = await readJson<LiveSnapshot>(request, "/api/live-operations", token, {
      from: `${dayFromToday(0)}T00:00:00.000Z`,
      to: `${dayFromToday(1)}T00:00:00.000Z`,
    });
    expect(live.items.length).toBeGreaterThan(0);
    for (const { flight } of live.items.slice(0, 5)) {
      const page = await flightPage(request, token, flight.id);
      expect(flight.load, flight.flightNumber).toEqual(page.load);
    }
  });

  test("the dashboard counts the seats the board shows", async ({ request }) => {
    const token = await signIn(request, ACCOUNTS.opsController);

    for (const offset of [0, 1]) {
      const date = dayFromToday(offset);
      const board = await dayBoard(request, token, date);
      const carrying = board.filter(
        (flight) => flight.status !== "cancelled" && !NOT_SELLING.includes(flight.flightType),
      );
      const { passengers: figures } = await readJson<Dashboard>(
        request,
        "/api/analytics/dashboard",
        token,
        { date },
      );

      expect(figures.flights, date).toBe(carrying.length);
      for (const key of SEAT_FIGURES) {
        expect(figures.total[key], `${date} ${key}`).toBe(
          sumOf(carrying, (flight) => flight.load[key]),
        );
        expect(
          sumOf(figures.cabins, (cabin) => cabin[key]),
          `${date} cabins ${key}`,
        ).toBe(figures.total[key]);
      }
      expect(figures.total.loadFactor, date).toBe(
        Math.round((figures.total.sold / figures.total.capacity) * 10_000) / 10_000,
      );
      expect(figures.provisionalFlights, date).toBe(
        carrying.filter((flight) => flight.load.provisional).length,
      );
      expect(figures.oversoldFlights.map((flight) => flight.flightId).sort(), date).toEqual(
        carrying
          .filter((flight) => flight.load.oversold > 0)
          .map((flight) => flight.id)
          .sort(),
      );
      // The seed oversells one of tomorrow's flights on purpose.
      if (offset === 1) expect(figures.oversoldFlights).not.toEqual([]);

      expect(figures.trend.map((day) => day.date)).toEqual(
        Array.from({ length: 9 }, (_, i) => dayFromToday(offset - 2 + i)),
      );
      expect(figures.trend.find((day) => day.date === date)).toMatchObject({
        flights: figures.flights,
        capacity: figures.total.capacity,
        sold: figures.total.sold,
      });

      expect(figures.bookings, date).toBe(
        await bookingsTravelling(carrying.map((flight) => flight.id)),
      );
      expect(figures.bookings, date).toBeGreaterThan(0);
    }
  });

  test("the seat map shows who sits where and never who they are", async ({ request }) => {
    const controller = await signIn(request, ACCOUNTS.opsController);
    // A crew scheduler reads flights and not bookings.
    const scheduler = await signIn(request, ACCOUNTS.crewScheduler);
    const fixture = await createBookedFlightFixture(request, controller);
    try {
      const response = await request.get(`/api/flights/${fixture.flight.id}/seat-map`, {
        headers: auth(scheduler),
      });
      const text = await response.text();
      expect(response.status(), text).toBe(200);
      const answer = JSON.parse(text) as FlightSeatMap;
      if (!answer.map) throw new Error("No seat map for a flight with an airframe.");

      expect(answer.aircraft?.id).toBe(fixture.current.id);
      const layout = await fixture.layout(fixture.current.id);
      expect(answer.map.seats.map((seat) => seat.seatId).sort()).toEqual(
        layout.map((seat) => seat.id).sort(),
      );
      const seatsById = new Map(answer.map.seats.map((seat) => [seat.seatId, seat] as const));

      const booked = await fixture.coupons();
      const seated = booked.filter((coupon) => coupon.seatId !== null);
      expect(seated.length).toBeGreaterThan(0);
      for (const coupon of seated) {
        expect(seatsById.get(coupon.seatId ?? ""), coupon.seatLabel ?? "").toMatchObject({
          status: "occupied",
          occupant: { couponId: coupon.id, couponStatus: coupon.status },
        });
      }
      expect(answer.map.seats.filter((seat) => seat.status === "occupied")).toHaveLength(
        seated.length,
      );

      const blocks = await fixture.blocks();
      expect(blocks.length).toBeGreaterThan(0);
      for (const block of blocks) {
        const seat = seatsById.get(block.seatId ?? "");
        expect(seat?.status, block.seatLabel).toBe("blocked");
        expect(seat?.block?.reason, block.seatLabel).toBeTruthy();
      }

      expect(answer.sold).toBe(sumOf(Object.values(fixture.sold), (count) => count ?? 0));
      expect(answer.seatNumbersHeld).toBe(
        booked.filter(
          (coupon) =>
            coupon.seatLabel !== null &&
            ["held", "confirmed", "checked_in"].includes(coupon.status),
        ).length,
      );

      const identities = await identitiesOn(fixture.flight.id);
      expect(identities.length).toBeGreaterThan(0);
      for (const identity of identities) expect(text).not.toContain(identity);
    } finally {
      await fixture.remove();
    }
  });

  test("a seat blocked on one flight comes off that flight alone", async ({ request }) => {
    const token = await signIn(request, ACCOUNTS.opsController);
    const holdBack = DEFAULT_POLICY.inventory.blockedSeatsPerCabin;
    const fixture = await createBookedFlightFixture(request, token);
    try {
      // The fixture copies a sector its airframe flies, so one list carries the
      // fixture's flight and others on the same seats: one batch for the loader.
      const airframeFlights = async () => {
        const { items } = await readJson<{ items: FlightSummary[] }>(
          request,
          "/api/flights",
          token,
          {
            aircraftId: fixture.current.id,
            from: dayFromToday(-2),
            to: fixture.flight.serviceDate,
            limit: "1000",
          },
        );
        const own = items.find((item) => item.id === fixture.flight.id);
        if (!own) throw new Error("The fixture flight is not among its airframe's flights.");
        return { own, others: items.filter((item) => item.id !== fixture.flight.id) };
      };
      const layout = await fixture.layout(fixture.current.id);
      // What the kernel reports as blocked on the fixture's flight: in each
      // cabin the seats off sale, or the policy's hold-back where that is more,
      // as far as there are unsold seats to hold.
      const blockedWith = (labels: ReadonlySet<string>) =>
        sumOf(CABIN_CLASSES, (cabin) => {
          const offSale = layout.filter(
            (seat) =>
              seat.cabinClass === cabin && (!seat.isServiceable || labels.has(seat.label)),
          ).length;
          const unsold =
            (fixture.current.seatsByCabin[cabin] ?? 0) - (fixture.sold[cabin] ?? 0);
          return Math.max(offSale, Math.min(holdBack[cabin], Math.max(0, unsold)));
        });

      const before = await airframeFlights();
      expect(before.others.some((item) => item.load.sold > 0)).toBe(true);

      // More economy seats than the policy holds back, each one free.
      const blocked = new Set((await fixture.blocks()).map((block) => block.seatLabel));
      const held = new Set((await fixture.coupons()).map((coupon) => coupon.seatLabel));
      const chosen = layout
        .filter(
          (seat) =>
            seat.cabinClass === "economy" &&
            seat.isServiceable &&
            !held.has(seat.label) &&
            !blocked.has(seat.label),
        )
        .slice(0, holdBack.economy + 1);
      expect(chosen).toHaveLength(holdBack.economy + 1);
      expect(before.own.load.blocked).toBe(blockedWith(blocked));
      await db.insert(flightSeatBlocks).values(
        chosen.map((seat) => ({
          id: randomUUID(),
          flightInstanceId: fixture.flight.id,
          seatId: seat.id,
          seatLabel: seat.label,
          reason: "Held for operational use",
          blockedAt: new Date().toISOString(),
        })),
      );
      const after = await airframeFlights();

      const expected = blockedWith(new Set([...blocked, ...chosen.map((seat) => seat.label)]));
      expect(expected).toBeGreaterThan(before.own.load.blocked);
      expect(after.own.load.blocked).toBe(expected);
      expect(after.own.load.available).toBe(
        before.own.load.available - (expected - before.own.load.blocked),
      );
      expect(after.own.load.sold).toBe(before.own.load.sold);
      expect(after.own.load.capacity).toBe(before.own.load.capacity);
      expect(after.others.map((item) => [item.flightNumber, item.load])).toEqual(
        before.others.map((item) => [item.flightNumber, item.load]),
      );

      const page = await flightPage(request, token, fixture.flight.id);
      expect(page.load).toEqual(after.own.load);
      expect(loadOfInventory(page.inventory)).toEqual(after.own.load);
    } finally {
      await fixture.remove();
    }
  });

  test("a flight without an aircraft has no seat map", async ({ request }) => {
    const token = await signIn(request, ACCOUNTS.crewScheduler);
    const board = [
      ...(await dayBoard(request, token, dayFromToday(0))),
      ...(await dayBoard(request, token, dayFromToday(1))),
    ];
    const flight = board.find((item) => !item.aircraft && item.load.sold > 0);
    if (!flight) throw new Error("No sold flight without an aircraft today or tomorrow.");

    const answer = await readJson<FlightSeatMap>(
      request,
      `/api/flights/${flight.id}/seat-map`,
      token,
    );
    expect(answer.flight).toEqual({ id: flight.id, flightNumber: flight.flightNumber });
    expect(answer.aircraft).toBeNull();
    expect(answer.map).toBeNull();
    expect(answer.sold).toBe(flight.load.sold);
  });

  test("the seat map needs a token and the id of a flight that exists", async ({ request }) => {
    const path = `/api/flights/${randomUUID()}/seat-map`;
    expect((await request.get(path)).status()).toBe(401);

    const token = await signIn(request, ACCOUNTS.crewScheduler);
    const answer = async (url: string) => {
      const response = await request.get(url, { headers: auth(token) });
      const body = (await response.json()) as { error: { code: string } };
      return [response.status(), body.error.code];
    };
    expect(await answer(path)).toEqual([404, "NOT_FOUND"]);
    expect(await answer("/api/flights/not-a-flight/seat-map")).toEqual([
      400,
      "VALIDATION_FAILED",
    ]);
  });
});
