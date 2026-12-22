import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { asc, eq, inArray } from "drizzle-orm";
import { db } from "../../apps/api/src/db/client.ts";
import { applyRecordedEntries } from "../../apps/api/src/db/recorded/replay.ts";
import {
  aircraftCabins,
  bookingSegments,
  bookings,
  flightInstances,
  passengers,
  seats,
} from "../../apps/api/src/db/schema/index.ts";
import { ACCOUNTS, signIn } from "../support/api.ts";
import {
  createBookedFlightFixture,
  type LayoutRow,
  type SeatRow,
} from "../support/bookings.ts";

/**
 * The replay meets bookings. Recorded flights replace and re-equip flights that
 * passengers are booked on, and the bookings, which are not recorded, have to
 * come through: moved to the recorded flight, and seated on its airframe.
 *
 * The flights are the private ones from `support/bookings.ts`, sold a month
 * out, so the reseed below leaves them alone and only the recorded entries
 * written here touch them. Where each passenger should end up is worked out
 * in this file from the seat rows, not by the kernel that does the moving.
 */

const API_URL = process.env.API_URL ?? "http://localhost:4000";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RECORDED = resolve(REPO_ROOT, "apps/api/src/db/seed/recorded");
const CABIN_FILES = resolve(RECORDED, "aircraft-cabins");

/** What the seed stamps on its own rows; a tombstone takes only those bookings. */
const SEED_EPOCH = "2026-01-01T00:00:00.000Z";

/** A recorded entry as the application writes one, where the replay reads it. */
function writeRecorded(directory: string, key: string, entry: object): string {
  const path = resolve(RECORDED, directory, `${key}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
  return path;
}

function writeFlight(row: typeof flightInstances.$inferSelect): string {
  return writeRecorded("flights", row.id, {
    kind: "flight",
    label: `${row.flightNumber} ${row.serviceDate}`,
    row,
    statusEvents: [],
  });
}

/**
 * The coupon once its flight is on `layout`: on the seat with its label there,
 * in the cabin it is booked in, or keeping only the label.
 */
function reseated(coupon: SeatRow, layout: readonly LayoutRow[]): SeatRow {
  const seat = layout.find(
    (candidate) =>
      candidate.label === coupon.seatLabel &&
      candidate.cabinClass === coupon.cabinClass &&
      candidate.isServiceable,
  );
  return { ...coupon, seatId: seat?.id ?? null };
}

function segmentsOf(flightIds: string[]) {
  return db
    .select({
      id: bookingSegments.id,
      bookingId: bookingSegments.bookingId,
      flightId: bookingSegments.flightInstanceId,
    })
    .from(bookingSegments)
    .where(inArray(bookingSegments.flightInstanceId, flightIds))
    .orderBy(asc(bookingSegments.id));
}

/** The bookings and the people on them, every column, to compare byte for byte. */
async function peopleOf(bookingIds: string[]): Promise<string> {
  const [bookingRows, passengerRows] = await Promise.all([
    db
      .select()
      .from(bookings)
      .where(inArray(bookings.id, bookingIds))
      .orderBy(asc(bookings.id)),
    db
      .select()
      .from(passengers)
      .where(inArray(passengers.bookingId, bookingIds))
      .orderBy(asc(passengers.id)),
  ]);
  return JSON.stringify({ bookings: bookingRows, passengers: passengerRows }, null, 1);
}

function flightsNumbered(ids: string[]) {
  return db
    .select({
      id: flightInstances.id,
      flightNumber: flightInstances.flightNumber,
      aircraftId: flightInstances.aircraftId,
    })
    .from(flightInstances)
    .where(inArray(flightInstances.id, ids))
    .orderBy(asc(flightInstances.flightNumber));
}

test.describe("recorded flights and bookings", () => {
  test.skip(
    !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(API_URL),
    "writes the files the replay reads and reseeds, so the API has to be on this machine",
  );

  test("a replay moves bookings to a recorded twin, carries their seats to its airframe, and takes only seeded bookings with a removed flight", async ({
    request,
  }) => {
    // A reseed of the whole database.
    test.setTimeout(300_000);

    const token = await signIn(request, ACCOUNTS.opsController);
    // Seated from the back of each cabin, so a move to the smaller airframe
    // fits everyone by number but not everyone by seat.
    const fixture = await createBookedFlightFixture(request, token, {
      sale: "within_smaller",
      withReturnLeg: true,
    });
    const { flight: outbound, returnLeg, current, smaller } = fixture;
    if (!returnLeg) throw new Error("A return leg was asked for.");
    const twinId = randomUUID();
    const files: string[] = [];
    const hadCabinFiles = existsSync(CABIN_FILES);

    try {
      const rows = await db
        .select()
        .from(flightInstances)
        .where(inArray(flightInstances.id, [outbound.id, returnLeg.id]));
      const outboundRow = rows.find((row) => row.id === outbound.id);
      const returnRow = rows.find((row) => row.id === returnLeg.id);
      if (!outboundRow || !returnRow) throw new Error("The fixture's flights are not there.");

      const segments = await segmentsOf([outbound.id, returnLeg.id]);
      const bookingsOn = (flightId: string) =>
        segments.filter((segment) => segment.flightId === flightId).map((s) => s.bookingId);
      const bookingIds = segments.map((segment) => segment.bookingId);
      const people = await peopleOf(bookingIds);
      const outboundPeople = await peopleOf(bookingsOn(outbound.id));
      const before = {
        outbound: await fixture.coupons(outbound.id),
        returnLeg: await fixture.coupons(returnLeg.id),
        outboundBlocks: await fixture.blocks(outbound.id),
        returnBlocks: await fixture.blocks(returnLeg.id),
      };
      expect(before.outbound.some((coupon) => coupon.seatId)).toBe(true);
      expect(before.outboundBlocks).toHaveLength(2);

      // Another machine filed the outbound under its own id, on a smaller
      // airframe, and put the same airframe on the return leg it already had.
      files.push(writeFlight({ ...outboundRow, id: twinId, aircraftId: smaller.id }));
      const returnFile = writeFlight({ ...returnRow, aircraftId: smaller.id });
      files.push(returnFile);

      reseed();

      expect(await flightsNumbered([outbound.id, twinId, returnLeg.id])).toEqual(
        [
          { id: twinId, flightNumber: outbound.flightNumber, aircraftId: smaller.id },
          { id: returnLeg.id, flightNumber: returnLeg.flightNumber, aircraftId: smaller.id },
        ].sort((a, b) => a.flightNumber.localeCompare(b.flightNumber)),
      );

      // Every segment and coupon of the replaced flight is on the twin now,
      // and nobody was lost on the way.
      expect(await segmentsOf([outbound.id, twinId, returnLeg.id])).toEqual(
        segments.map((segment) =>
          segment.flightId === outbound.id ? { ...segment, flightId: twinId } : segment,
        ),
      );
      expect(await peopleOf(bookingIds)).toBe(people);

      const layout = await fixture.layout(smaller.id);
      const carried = before.outbound.map((coupon) => reseated(coupon, layout));
      const carriedHome = before.returnLeg.map((coupon) => reseated(coupon, layout));
      expect(await fixture.coupons(twinId)).toEqual(carried);
      expect(await fixture.coupons(outbound.id)).toEqual([]);
      expect(await fixture.coupons(returnLeg.id)).toEqual(carriedHome);
      // Both outcomes are in play: a seat with the same number, and a number
      // kept with no seat where the smaller airframe has none.
      for (const list of [carried, carriedHome]) {
        expect(list.some((coupon) => coupon.seatLabel && coupon.seatId)).toBe(true);
        expect(list.some((coupon) => coupon.seatLabel && !coupon.seatId)).toBe(true);
      }

      // Blocks follow their label onto the same cabin, or are lifted.
      const cabinNow = new Map(
        (await fixture.layout(current.id)).map((seat) => [seat.label, seat.cabinClass]),
      );
      const blocksOnSmaller = (blocks: typeof before.outboundBlocks) =>
        blocks.flatMap((block) => {
          const seat = layout.find(
            (candidate) =>
              candidate.label === block.seatLabel &&
              candidate.cabinClass === cabinNow.get(block.seatLabel),
          );
          return seat ? [{ ...block, seatId: seat.id }] : [];
        });
      expect(blocksOnSmaller(before.outboundBlocks)).toHaveLength(1);
      expect(await fixture.blocks(twinId)).toEqual(blocksOnSmaller(before.outboundBlocks));
      expect(await fixture.blocks(returnLeg.id)).toEqual(blocksOnSmaller(before.returnBlocks));

      // A recorded cabin, replayed over the airframe both flights now sit on,
      // leaves everybody in their seats: its seats are upserted, not replaced.
      const cabins = await db
        .select()
        .from(aircraftCabins)
        .where(eq(aircraftCabins.aircraftId, smaller.id));
      for (const cabin of cabins) {
        const cabinSeats = await db.select().from(seats).where(eq(seats.cabinId, cabin.id));
        files.push(
          writeRecorded("aircraft-cabins", cabin.id, {
            kind: "aircraft_cabin",
            label: `${smaller.registration} ${cabin.cabinClass}`,
            row: cabin,
            seats: cabinSeats,
          }),
        );
      }
      await applyRecordedEntries();
      expect(await fixture.coupons(twinId)).toEqual(carried);
      expect(await fixture.coupons(returnLeg.id)).toEqual(carriedHome);
      expect(await fixture.blocks(twinId)).toEqual(blocksOnSmaller(before.outboundBlocks));

      // A removal does not take a booking the application made with it...
      writeRecorded("flights", returnLeg.id, {
        kind: "flight",
        label: `${returnLeg.flightNumber} ${returnLeg.serviceDate}`,
        deleted: true,
      });
      await expect(applyRecordedEntries()).rejects.toThrow(`Could not replay ${returnFile}`);
      expect(await fixture.coupons(returnLeg.id)).toEqual(carriedHome);

      // ...only the seed's own, which go with the flight.
      const homeBookings = bookingsOn(returnLeg.id);
      await db
        .update(bookings)
        .set({ createdAt: SEED_EPOCH })
        .where(inArray(bookings.id, homeBookings));
      await applyRecordedEntries();
      expect(await flightsNumbered([returnLeg.id])).toEqual([]);
      expect(await segmentsOf([returnLeg.id])).toEqual([]);
      expect(
        await db.select().from(bookings).where(inArray(bookings.id, homeBookings)),
      ).toEqual([]);
      // The outbound's bookings are untouched.
      expect(await fixture.coupons(twinId)).toEqual(carried);
      expect(await peopleOf(bookingsOn(outbound.id))).toBe(outboundPeople);
    } finally {
      for (const file of files) rmSync(file, { force: true });
      if (!hadCabinFiles && existsSync(CABIN_FILES)) rmdirSync(CABIN_FILES);
      // The bookings and the fixture's own flights, then the twin, which has
      // nothing left on it.
      await fixture.remove();
      await db.delete(flightInstances).where(eq(flightInstances.id, twinId));
    }
  });
});

function reseed(): void {
  execSync("npm run db:seed", { cwd: REPO_ROOT, stdio: "pipe", timeout: 120_000 });
}
