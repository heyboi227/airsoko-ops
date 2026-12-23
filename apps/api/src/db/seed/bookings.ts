import { performance } from "node:perf_hooks";
import { eq, getTableColumns, inArray, isNotNull, sql } from "drizzle-orm";
import { alias, type PgTable } from "drizzle-orm/pg-core";
import { DEFAULT_POLICY, type SeatsByCabin } from "@airsoko/domain";
import { db, type Executor, type Transaction } from "../client.ts";
import {
  aircraft,
  aircraftCabins,
  aircraftTypes,
  airports,
  ancillaryServices,
  bookingSegments,
  bookings,
  countries,
  coupons,
  fareProducts,
  flightInstances,
  flightSeatBlocks,
  passengers,
  recurringSchedules,
  routes,
  specialServiceRequests,
} from "../schema/index.ts";
import { loadLayoutSeatsByAircraft, loadTypeLayouts } from "../../bookings/state.ts";
import { buildSeededSale, type SaleInput, type SeededSale } from "./booking-sale.ts";
import type { GeneratedFlight } from "./generate.ts";

/**
 * Writes the bookings `booking-sale.ts` builds. The two are apart so the
 * builder can be tested without a database; see there.
 *
 * The seed owns the rows it made, which carry the seed epoch in `created_at`:
 * it takes them all out and sells again on every run, and leaves a booking made
 * through the application alone -- though whatever the application added under
 * a seeded booking goes with that booking. Bookings are not recorded as seed
 * data yet (decision 32); what the sale finds still on a flight it sells
 * around, and a booking of its own that is there already it does not make again.
 */

const SEED_EPOCH = "2026-01-01T00:00:00.000Z";

/** Where connections change planes. */
const HUB = "BEG";

/** Rows per insert statement; each column travels as one array parameter. */
const BATCH = 20_000;

/** Take out every booking the seed made, and everything under it. */
export async function clearSeededBookings(executor: Executor = db): Promise<number> {
  // Dependants first, so that no delete has to find them by cascade.
  for (const table of [
    coupons,
    ancillaryServices,
    specialServiceRequests,
    bookingSegments,
    passengers,
  ]) {
    await executor.delete(table).where(eq(table.createdAt, SEED_EPOCH));
  }
  const removed = await executor.delete(bookings).where(eq(bookings.createdAt, SEED_EPOCH));
  return removed.rowCount ?? 0;
}

/**
 * The flights as the database has them after the recorded entries have been
 * replayed, and what they are sold on. A recorded twin, a change of aircraft,
 * a status and a removal are all as they now stand, and a flight the seed did
 * not generate -- an operator's own -- is not sold.
 */
export async function loadSaleInput(
  generated: readonly GeneratedFlight[],
  reference: string,
  now: string,
): Promise<SaleInput> {
  const keys = new Set(
    generated.map((flight) => `${flight.flightNumber}|${flight.serviceDate}`),
  );
  const dates = [...new Set(generated.map((flight) => flight.serviceDate))];

  const origin = alias(airports, "sale_origin");
  const destination = alias(airports, "sale_destination");
  const plannedType = alias(aircraftTypes, "sale_planned_type");
  const rows = await db
    .select({
      id: flightInstances.id,
      flightNumber: flightInstances.flightNumber,
      serviceDate: flightInstances.serviceDate,
      originIata: origin.iataCode,
      destinationIata: destination.iataCode,
      originCountry: origin.countryCode,
      destinationCountry: destination.countryCode,
      originTimeZone: origin.timeZone,
      scheduledDeparture: flightInstances.scheduledDeparture,
      scheduledArrival: flightInstances.scheduledArrival,
      estimatedDeparture: flightInstances.estimatedDeparture,
      status: flightInstances.status,
      flightType: flightInstances.flightType,
      aircraftId: flightInstances.aircraftId,
      aircraftTypeCode: aircraftTypes.icaoTypeCode,
      plannedTypeCode: plannedType.icaoTypeCode,
      distanceNm: routes.distanceNm,
      cancellationReason: flightInstances.cancellationReason,
    })
    .from(flightInstances)
    .innerJoin(origin, eq(origin.id, flightInstances.originAirportId))
    .innerJoin(destination, eq(destination.id, flightInstances.destinationAirportId))
    .innerJoin(routes, eq(routes.id, flightInstances.routeId))
    .leftJoin(recurringSchedules, eq(recurringSchedules.id, flightInstances.scheduleId))
    .leftJoin(plannedType, eq(plannedType.id, recurringSchedules.aircraftTypeId))
    .leftJoin(aircraft, eq(aircraft.id, flightInstances.aircraftId))
    .leftJoin(aircraftTypes, eq(aircraftTypes.id, aircraft.aircraftTypeId))
    .where(inArray(flightInstances.serviceDate, dates));
  const flights = rows.filter((row) => keys.has(`${row.flightNumber}|${row.serviceDate}`));

  const flightIds = flights.map((flight) => flight.id);
  const aircraftIds = [...new Set(flights.flatMap((flight) => flight.aircraftId ?? []))];
  const plannedCodes = flights.flatMap((flight) => flight.plannedTypeCode ?? []);

  const [
    seatsByAircraft,
    plannedLayouts,
    cabinRows,
    blockRows,
    keptCoupons,
    products,
    countryRows,
  ] = await Promise.all([
    loadLayoutSeatsByAircraft(aircraftIds),
    loadTypeLayouts(plannedCodes),
    db
      .select({
        aircraftId: aircraftCabins.aircraftId,
        cabinClass: aircraftCabins.cabinClass,
        seatCount: aircraftCabins.seatCount,
      })
      .from(aircraftCabins)
      .where(inArray(aircraftCabins.aircraftId, aircraftIds)),
    db
      .select({
        flightId: flightSeatBlocks.flightInstanceId,
        seatLabel: flightSeatBlocks.seatLabel,
      })
      .from(flightSeatBlocks)
      .where(inArray(flightSeatBlocks.flightInstanceId, flightIds)),
    // The seed's own coupons are gone by now: these are the console's.
    db
      .select({
        flightId: coupons.flightInstanceId,
        cabinClass: bookingSegments.cabinClass,
        passengerType: passengers.passengerType,
        status: coupons.status,
        seatId: coupons.seatId,
        seatLabel: coupons.seatLabel,
      })
      .from(coupons)
      .innerJoin(bookingSegments, eq(bookingSegments.id, coupons.bookingSegmentId))
      .innerJoin(passengers, eq(passengers.id, coupons.passengerId))
      .where(inArray(coupons.flightInstanceId, flightIds)),
    db
      .select({
        id: fareProducts.id,
        code: fareProducts.code,
        cabinClass: fareProducts.cabinClass,
        seatSelection: fareProducts.seatSelection,
      })
      .from(fareProducts)
      .where(eq(fareProducts.active, true)),
    db.select({ code: countries.code }).from(countries),
  ]);

  const cabinsByAircraft = new Map<string, SeatsByCabin>();
  for (const cabin of cabinRows) {
    cabinsByAircraft.set(cabin.aircraftId, {
      ...cabinsByAircraft.get(cabin.aircraftId),
      [cabin.cabinClass]: cabin.seatCount,
    });
  }
  const blocksByFlight = new Map<string, { seatLabel: string }[]>();
  for (const { flightId, seatLabel } of blockRows) {
    blocksByFlight.set(flightId, [...(blocksByFlight.get(flightId) ?? []), { seatLabel }]);
  }

  // What rows that are staying hold, once the seed's own have been cleared.
  const staying = await db.select({ id: bookings.id, pnr: bookings.pnr }).from(bookings);
  const takenTickets = await db
    .select({ number: passengers.ticketNumber })
    .from(passengers)
    .where(isNotNull(passengers.ticketNumber));

  return {
    reference,
    now,
    hub: HUB,
    flights,
    seatsByAircraft,
    cabinsByAircraft,
    plannedLayouts,
    blocksByFlight,
    keptCoupons,
    fareProducts: products,
    countries: countryRows.map((country) => country.code),
    takenBookingIds: new Set(staying.map((row) => row.id)),
    takenPnrs: new Set(staying.map((row) => row.pnr)),
    takenTickets: new Set(takenTickets.flatMap((row) => row.number ?? [])),
    policy: DEFAULT_POLICY,
  };
}

/**
 * Insert rows in large batches, each column passed as one array parameter and
 * unnested, which costs a handful of statements where row-by-row values would
 * cost hundreds. The column names and types are read from the table.
 */
async function insertRows(
  tx: Transaction,
  table: PgTable,
  rows: readonly Record<string, unknown>[],
): Promise<void> {
  const columns = Object.entries(getTableColumns(table));
  const names = sql.join(
    columns.map(([, column]) => sql.identifier(column.name)),
    sql`, `,
  );
  for (let start = 0; start < rows.length; start += BATCH) {
    const batch = rows.slice(start, start + BATCH);
    const arrays = sql.join(
      columns.map(
        ([key, column]) =>
          sql`${sql.param(batch.map((row) => row[key]))}::${sql.raw(column.getSQLType())}[]`,
      ),
      sql`, `,
    );
    await tx.execute(sql`insert into ${table} (${names}) select * from unnest(${arrays})`);
  }
}

/** Sell the generated flights, and write what was sold. */
export async function seedBookings(
  generated: readonly GeneratedFlight[],
  reference: string,
  now: string,
): Promise<{ sale: SeededSale; timings: Record<string, number> }> {
  const timings: Record<string, number> = {};
  const timed = async <T>(phase: string, work: () => T | Promise<T>): Promise<T> => {
    const started = performance.now();
    const result = await work();
    timings[phase] = Math.round(performance.now() - started);
    return result;
  };

  const input = await timed("load", () => loadSaleInput(generated, reference, now));
  const sale = await timed("build", () => buildSeededSale(input));

  await timed("insert", () =>
    // In the order the foreign keys need them.
    db.transaction(async (tx) => {
      await insertRows(tx, bookings, sale.bookings);
      await insertRows(tx, passengers, sale.passengers);
      await insertRows(tx, bookingSegments, sale.segments);
      await insertRows(tx, coupons, sale.coupons);
      await insertRows(tx, ancillaryServices, sale.ancillaries);
      await insertRows(tx, specialServiceRequests, sale.ssrs);
    }),
  );
  // Tens of thousands of new rows: the planner is told before anything reads them.
  await timed("analyze", () =>
    db.execute(
      sql`analyze ${bookings}, ${passengers}, ${bookingSegments}, ${coupons}, ${ancillaryServices}, ${specialServiceRequests}`,
    ),
  );

  return { sale, timings };
}
