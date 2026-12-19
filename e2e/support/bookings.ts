import { randomInt, randomUUID } from "node:crypto";
import { expect, type APIRequestContext } from "@playwright/test";
import { and, asc, eq, inArray } from "drizzle-orm";
import { CABIN_CLASSES, type CabinClass } from "@airsoko/contracts";
import { db } from "../../apps/api/src/db/client.ts";
import {
  auditEntries,
  bookingSegments,
  bookings,
  coupons,
  fareProducts,
  flightInstances,
  flightSeatBlocks,
  operationalAlerts,
  passengers,
  seats,
} from "../../apps/api/src/db/schema/index.ts";
import { auth } from "./api.ts";
import type { Preview } from "./crew.ts";

/**
 * A private flight with seats sold on it, for Scenario F.
 *
 * Nothing seeds a booking yet and no screen sells one, so the passengers are
 * written here, straight into the tables the inventory kernel counts. Like
 * `createLiveFixture`, only the rows it creates are written or removed: no
 * seeded flight carries a passenger, so no other spec's aircraft swap can trip
 * over one.
 *
 * The flight is a copy of a sector the airframe already flies, a month out.
 * On a seeded day no airframe is clear to take over another's sector -- each
 * is committed or out of position -- which would bury the capacity finding
 * among overlap and repositioning ones. A month out, nothing is committed near
 * the copy, so the smaller airframe it is offered is clear in every other
 * respect -- the fixture checks that before it sells a seat -- and whatever
 * refuses the swap is the seats.
 *
 * Direct setup does not arm the application's seed-recording trigger, and the
 * booking tables are not under it.
 */

const FIXTURE_NOTE = "Temporary Scenario F acceptance fixture";

/** Past the seeded window, where nothing in the operation is committed. */
const DAYS_AHEAD = 30;

const FLIGHT_NUMBERS = Array.from({ length: 100 }, (_, i) => `SO${9800 + i}`);

/** The PNR alphabet: I, O, 0 and 1 are left out because they are misread. */
const PNR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** How many passengers each booking carries, in turn. */
const PARTY_SIZES = [2, 1, 3, 2, 1, 2];

const FIRST_NAMES = ["Ana", "Marko", "Jelena", "Stefan", "Milica", "Nikola", "Ivana", "Luka"];
const LAST_NAMES = ["Jovanović", "Petrović", "Nikolić", "Marković", "Đorđević", "Stojanović"];

type Seats = Partial<Record<CabinClass, number>>;

export interface Airframe {
  id: string;
  registration: string;
  serviceability: string;
  seatCapacity: number;
  seatsByCabin: Seats;
  maintenance: { urgency: string };
}

export interface BookedFlightFixture {
  flight: { id: string; flightNumber: string; serviceDate: string };
  /** The airframe on the flight, which seats everybody booked. */
  current: Airframe;
  /** The next size down, clear to fly the sector until the seats were sold. */
  smaller: Airframe;
  /** Seats sold per cabin, as the kernel counts them: no infant, nobody cancelled. */
  sold: Seats;
  /** How many passengers more than seats, per cabin, on the smaller airframe. */
  shortfall: Seats;
  /** The cabins `smaller` cannot seat, front to back. */
  shortCabins: CabinClass[];
  /**
   * The flight and every inventory row on it -- its bookings, passengers,
   * segments, coupons and seat blocks, every column -- as one string, to
   * compare byte for byte.
   */
  snapshot(): Promise<string>;
  /** The audit entries and alerts written against the flight. */
  trail(): Promise<{ audit: number; alerts: number }>;
  remove(): Promise<void>;
}

/** The cabins `smaller` has fewer seats in than `larger`, front to back. */
function cabinsShortOf(larger: Airframe, smaller: Airframe): CabinClass[] {
  return CABIN_CLASSES.filter(
    (cabin) => (smaller.seatsByCabin[cabin] ?? 0) < (larger.seatsByCabin[cabin] ?? 0),
  );
}

/** Nowhere more seats than `larger`: every passenger `smaller` can seat, `larger` can. */
function fitsInside(smaller: Airframe, larger: Airframe): boolean {
  return CABIN_CLASSES.every(
    (cabin) => (smaller.seatsByCabin[cabin] ?? 0) <= (larger.seatsByCabin[cabin] ?? 0),
  );
}

function byRegistration(a: Airframe, b: Airframe): number {
  return a.registration < b.registration ? -1 : a.registration > b.registration ? 1 : 0;
}

/**
 * Aircraft changes that cut seats in at least two cabins and add them in
 * none, so the finding has to say which cabin is short by how many rather
 * than give one total. The smallest cut comes first -- the next size down,
 * an A320 swapped for an A319 -- because that is the change an operator
 * actually reaches for.
 */
function substitutions(fleet: readonly Airframe[]): { current: Airframe; smaller: Airframe }[] {
  const usable = fleet.filter(
    (airframe) =>
      airframe.serviceability === "in_service" && airframe.maintenance.urgency !== "exceeded",
  );
  return usable
    .flatMap((current) =>
      usable
        .filter(
          (smaller) =>
            smaller.id !== current.id &&
            fitsInside(smaller, current) &&
            cabinsShortOf(current, smaller).length >= 2,
        )
        .map((smaller) => ({ current, smaller })),
    )
    .sort(
      (a, b) =>
        a.current.seatCapacity -
          a.smaller.seatCapacity -
          (b.current.seatCapacity - b.smaller.seatCapacity) ||
        byRegistration(a.current, b.current) ||
        byRegistration(a.smaller, b.smaller),
    );
}

/** Booking references nobody holds yet. */
async function freshReferences(count: number): Promise<string[]> {
  const codes = new Set<string>();
  while (codes.size < count) {
    codes.add(
      Array.from({ length: 6 }, () => PNR_ALPHABET[randomInt(PNR_ALPHABET.length)]).join(""),
    );
  }
  const taken = await db
    .select({ pnr: bookings.pnr })
    .from(bookings)
    .where(inArray(bookings.pnr, [...codes]));
  for (const { pnr } of taken) codes.delete(pnr);
  return [...codes];
}

/** Bookings and their flight left behind by a run that stopped before its teardown. */
async function removeStale(): Promise<void> {
  const stale = await db
    .select({ id: flightInstances.id })
    .from(flightInstances)
    .where(eq(flightInstances.notes, FIXTURE_NOTE));
  if (stale.length === 0) return;
  const flightIds = stale.map((row) => row.id);
  const booked = await db
    .selectDistinct({ id: bookingSegments.bookingId })
    .from(bookingSegments)
    .where(inArray(bookingSegments.flightInstanceId, flightIds));
  if (booked.length > 0) {
    await db.delete(bookings).where(
      inArray(
        bookings.id,
        booked.map((row) => row.id),
      ),
    );
  }
  await db.delete(flightInstances).where(inArray(flightInstances.id, flightIds));
}

/** A copy of a sector `airframe` flies, moved to `serviceDate`. Null if it flies none. */
async function copySector(airframe: Airframe, serviceDate: string) {
  const [source] = await db
    .select()
    .from(flightInstances)
    .where(
      and(
        eq(flightInstances.aircraftId, airframe.id),
        inArray(flightInstances.flightType, ["scheduled_passenger", "charter"]),
      ),
    )
    .orderBy(asc(flightInstances.scheduledDeparture), asc(flightInstances.id))
    .limit(1);
  if (!source) return null;

  const used = new Set(
    (
      await db
        .select({ number: flightInstances.flightNumber })
        .from(flightInstances)
        .where(eq(flightInstances.serviceDate, serviceDate))
    ).map((row) => row.number),
  );
  const flightNumber = FLIGHT_NUMBERS.find((number) => !used.has(number));
  if (!flightNumber) throw new Error(`No Scenario F flight number is free on ${serviceDate}.`);

  // Whole days, so the copy keeps its sector's local times and block.
  const days = Math.round(
    (Date.parse(`${serviceDate}T00:00:00.000Z`) -
      Date.parse(`${source.serviceDate}T00:00:00.000Z`)) /
      86_400_000,
  );
  const moved = (instant: string) =>
    new Date(Date.parse(instant) + days * 86_400_000).toISOString();
  const now = new Date().toISOString();
  const id = randomUUID();

  await db.insert(flightInstances).values({
    ...source,
    id,
    scheduleId: null,
    flightNumber,
    callsign: `ASO${flightNumber.slice(2)}`,
    marketingAirlineId: null,
    marketingFlightNumber: null,
    serviceDate,
    scheduledDeparture: moved(source.scheduledDeparture),
    scheduledArrival: moved(source.scheduledArrival),
    estimatedDeparture: null,
    estimatedArrival: null,
    actualDeparture: null,
    actualArrival: null,
    status: "scheduled",
    phase: "preflight",
    delayReason: null,
    delayNote: null,
    cancellationReason: null,
    notes: FIXTURE_NOTE,
    overriddenFields: [],
    createdAt: now,
    updatedAt: now,
  });

  return { id, flightNumber, serviceDate };
}

async function removeFlight(id: string, bookingIds: readonly string[]): Promise<void> {
  // Bookings first: a segment holds on to its flight, and the bookings take
  // their passengers, segments and coupons with them.
  if (bookingIds.length > 0) await db.delete(bookings).where(inArray(bookings.id, bookingIds));
  await db
    .delete(flightInstances)
    .where(and(eq(flightInstances.id, id), eq(flightInstances.notes, FIXTURE_NOTE)));
}

/**
 * Sell the flight. Each cabin `smaller` is short of is sold half-way into the
 * difference, so two short cabins come out short by different numbers; a
 * cabin both airframes have alike is sold full. The flight is then short on
 * `smaller` overall by exactly the sum of its cabins' shortfalls.
 *
 * Bookings carry one to three passengers. Every fifth is held and unpaid, with
 * no seats; the rest are confirmed and paid, and seated on the airframe when
 * their fare lets them choose. A lap infant and a cancelled passenger travel
 * on two of them, and neither holds a seat in the count. One unsold seat is
 * blocked by hand.
 */
async function sell(
  flight: { id: string; serviceDate: string },
  current: Airframe,
  smaller: Airframe,
): Promise<{ bookingIds: string[]; sold: Seats; shortfall: Seats }> {
  const sold: Seats = {};
  const shortfall: Seats = {};
  for (const cabin of CABIN_CLASSES) {
    const installed = current.seatsByCabin[cabin] ?? 0;
    if (installed === 0) continue;
    const offered = smaller.seatsByCabin[cabin] ?? 0;
    const short = Math.ceil((installed - offered) / 2);
    if (short > 0) shortfall[cabin] = short;
    sold[cabin] = offered + short;
  }

  const [products, layout] = await Promise.all([
    db
      .select({
        id: fareProducts.id,
        cabinClass: fareProducts.cabinClass,
        seatSelection: fareProducts.seatSelection,
      })
      .from(fareProducts)
      .where(eq(fareProducts.active, true))
      .orderBy(asc(fareProducts.tier)),
    db
      .select({ id: seats.id, label: seats.label, cabinClass: seats.cabinClass })
      .from(seats)
      .where(and(eq(seats.aircraftId, current.id), eq(seats.isServiceable, true)))
      .orderBy(asc(seats.row), asc(seats.letter)),
  ]);

  const now = new Date().toISOString();
  // Nine months old on the day: on a lap, whenever the suite runs.
  const infantBorn = new Date(
    Date.parse(`${flight.serviceDate}T00:00:00.000Z`) - 274 * 86_400_000,
  )
    .toISOString()
    .slice(0, 10);
  const bookingRows: (typeof bookings.$inferInsert)[] = [];
  const passengerRows: (typeof passengers.$inferInsert)[] = [];
  const segmentRows: (typeof bookingSegments.$inferInsert)[] = [];
  const couponRows: (typeof coupons.$inferInsert)[] = [];
  const seated = new Set<string>();
  const references = await freshReferences(400);
  // The infant and the cancelled passenger go in the front cabin.
  const front = CABIN_CLASSES.find((cabin) => (sold[cabin] ?? 0) > 0);
  let travellers = 0;

  const addPassenger = (
    bookingId: string,
    passengerType: "adult" | "infant",
  ): { id: string } => {
    const index = travellers++;
    const id = randomUUID();
    passengerRows.push({
      id,
      bookingId,
      firstName: FIRST_NAMES[index % FIRST_NAMES.length] ?? "Ana",
      lastName: LAST_NAMES[index % LAST_NAMES.length] ?? "Jovanović",
      dateOfBirth: passengerType === "infant" ? infantBorn : `19${60 + (index % 40)}-05-17`,
      passengerType,
    });
    return { id };
  };

  for (const cabin of CABIN_CLASSES) {
    const count = sold[cabin] ?? 0;
    const cabinProducts = products.filter((product) => product.cabinClass === cabin);
    if (count > 0 && cabinProducts.length === 0) {
      throw new Error(`No active fare product sells ${cabin}; has the seed been run?`);
    }
    const free = layout.filter((seat) => seat.cabinClass === cabin);

    let placed = 0;
    for (let party = 0; placed < count; party++) {
      const size = Math.min(PARTY_SIZES[party % PARTY_SIZES.length] ?? 1, count - placed);
      const held = party % 5 === 4;
      const product = cabinProducts[party % cabinProducts.length];
      if (!product) throw new Error("unreachable");

      const bookingId = randomUUID();
      const segmentId = randomUUID();
      const pnr = references.pop();
      if (!pnr) throw new Error("Ran out of booking references.");
      bookingRows.push({
        id: bookingId,
        pnr,
        paymentStatus: held ? "unpaid" : "paid",
        totalAmount: (size * (cabin === "economy" ? 129 : 489)).toFixed(2),
        contactEmail: `scenario-f-${pnr.toLowerCase()}@example.test`,
      });
      segmentRows.push({
        id: segmentId,
        bookingId,
        flightInstanceId: flight.id,
        sequence: 1,
        cabinClass: cabin,
        fareProductId: product.id,
      });

      for (let i = 0; i < size; i++) {
        const passenger = addPassenger(bookingId, "adult");
        const seat = !held && product.seatSelection ? free.shift() : undefined;
        if (seat) seated.add(seat.label);
        couponRows.push({
          id: randomUUID(),
          bookingSegmentId: segmentId,
          passengerId: passenger.id,
          flightInstanceId: flight.id,
          status: held ? "held" : "confirmed",
          seatId: seat?.id ?? null,
          seatLabel: seat?.label ?? null,
        });
      }

      // Two who travel but hold no seat: a lap infant on the first booking,
      // and a passenger on the second who has cancelled.
      if (party < 2 && cabin === front) {
        const passenger = addPassenger(bookingId, party === 0 ? "infant" : "adult");
        couponRows.push({
          id: randomUUID(),
          bookingSegmentId: segmentId,
          passengerId: passenger.id,
          flightInstanceId: flight.id,
          status: party === 0 ? "confirmed" : "cancelled",
        });
      }
      placed += size;
    }
  }

  // One unsold seat taken off sale by hand, in whichever cabin has the most
  // left: it must stay where it is whatever the swap does.
  const spare = layout.filter((seat) => !seated.has(seat.label));
  const roomiest = CABIN_CLASSES.map((cabin) => ({
    cabin,
    left: (current.seatsByCabin[cabin] ?? 0) - (sold[cabin] ?? 0),
  })).sort((a, b) => b.left - a.left)[0];
  const blocked = spare.findLast((seat) => seat.cabinClass === roomiest?.cabin);

  await db.transaction(async (tx) => {
    await tx.insert(bookings).values(bookingRows);
    await tx.insert(passengers).values(passengerRows);
    await tx.insert(bookingSegments).values(segmentRows);
    await tx.insert(coupons).values(couponRows);
    if (blocked) {
      await tx.insert(flightSeatBlocks).values({
        id: randomUUID(),
        flightInstanceId: flight.id,
        seatId: blocked.id,
        seatLabel: blocked.label,
        reason: "Held for operational use",
        blockedAt: now,
      });
    }
  });

  return { bookingIds: bookingRows.map((row) => row.id), sold, shortfall };
}

/** The picker's verdict on every tail for one flight, sector alone. */
async function verdictsOn(
  request: APIRequestContext,
  token: string,
  flightId: string,
): Promise<Map<string, Preview>> {
  const response = await request.get(`/api/flights/${flightId}/aircraft/candidates`, {
    headers: auth(token),
  });
  const text = await response.text();
  expect(response.status(), text).toBe(200);
  const { items } = JSON.parse(text) as { items: { id: string; preview: Preview }[] };
  return new Map(items.map((item) => [item.id, item.preview]));
}

/**
 * Sell seats on a private flight, and find the airframe that cannot carry
 * them.
 *
 * `token` must hold `flight:assign_aircraft`: the smaller airframe is chosen
 * from the picker's own verdicts on the empty flight, so that "clear in every
 * other respect" is the rules' judgement rather than this file's.
 */
export async function createBookedFlightFixture(
  request: APIRequestContext,
  token: string,
): Promise<BookedFlightFixture> {
  await removeStale();

  const response = await request.get("/api/aircraft", { headers: auth(token) });
  expect(response.status()).toBe(200);
  const fleet = ((await response.json()) as { items: Airframe[] }).items;

  const date = new Date();
  date.setUTCDate(date.getUTCDate() + DAYS_AHEAD);
  const serviceDate = date.toISOString().slice(0, 10);

  // One copy per airframe tried, each with the picker's verdict on every
  // tail while nothing is sold on it. Copies not chosen are removed.
  const copies = new Map<
    string,
    {
      flight: { id: string; flightNumber: string; serviceDate: string };
      verdicts: Map<string, Preview>;
    } | null
  >();
  const discard = async (keep?: string) => {
    for (const copy of copies.values()) {
      if (copy && copy.flight.id !== keep) await removeFlight(copy.flight.id, []);
    }
  };

  let bookingIds: string[] = [];
  let chosen: string | undefined;
  try {
    for (const { current, smaller } of substitutions(fleet)) {
      if (!copies.has(current.id)) {
        const flight = await copySector(current, serviceDate);
        const copy = flight ? { flight, verdicts: new Map<string, Preview>() } : null;
        copies.set(current.id, copy);
        if (copy) copy.verdicts = await verdictsOn(request, token, copy.flight.id);
      }
      const copy = copies.get(current.id);
      if (!copy?.verdicts.get(smaller.id)?.applicable) continue;

      const { flight } = copy;
      chosen = flight.id;
      await discard(flight.id);
      const sale = await sell(flight, current, smaller);
      bookingIds = sale.bookingIds;
      const ids = bookingIds;

      return {
        flight,
        current,
        smaller,
        sold: sale.sold,
        shortfall: sale.shortfall,
        shortCabins: CABIN_CLASSES.filter((cabin) => (sale.shortfall[cabin] ?? 0) > 0),

        async snapshot() {
          const [row, bookingRows, passengerRows, segmentRows, couponRows, blockRows] =
            await Promise.all([
              db.select().from(flightInstances).where(eq(flightInstances.id, flight.id)),
              db
                .select()
                .from(bookings)
                .where(inArray(bookings.id, ids))
                .orderBy(asc(bookings.id)),
              db
                .select()
                .from(passengers)
                .where(inArray(passengers.bookingId, ids))
                .orderBy(asc(passengers.id)),
              db
                .select()
                .from(bookingSegments)
                .where(eq(bookingSegments.flightInstanceId, flight.id))
                .orderBy(asc(bookingSegments.id)),
              db
                .select()
                .from(coupons)
                .where(eq(coupons.flightInstanceId, flight.id))
                .orderBy(asc(coupons.id)),
              db
                .select()
                .from(flightSeatBlocks)
                .where(eq(flightSeatBlocks.flightInstanceId, flight.id))
                .orderBy(asc(flightSeatBlocks.id)),
            ]);
          return JSON.stringify(
            {
              flight: row,
              bookings: bookingRows,
              passengers: passengerRows,
              segments: segmentRows,
              coupons: couponRows,
              blocks: blockRows,
            },
            null,
            1,
          );
        },

        async trail() {
          const [audit, alerts] = await Promise.all([
            db
              .select({ id: auditEntries.id })
              .from(auditEntries)
              .where(eq(auditEntries.resourceId, flight.id)),
            db
              .select({ id: operationalAlerts.id })
              .from(operationalAlerts)
              .where(eq(operationalAlerts.resourceId, flight.id)),
          ]);
          return { audit: audit.length, alerts: alerts.length };
        },

        remove: () => removeFlight(flight.id, ids),
      };
    }
  } catch (error) {
    if (chosen) await removeFlight(chosen, bookingIds);
    await discard(chosen);
    throw error;
  }

  await discard();
  throw new Error(
    `No airframe smaller in two cabins than another is clear to fly a sector on ${serviceDate}. ` +
      "Scenario F needs an aircraft change that cuts seats in more than one cabin.",
  );
}
