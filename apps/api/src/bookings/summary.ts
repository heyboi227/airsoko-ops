import { and, eq, gte, lte, ne, notInArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type {
  LoadByDate,
  LocalDate,
  OversoldFlight,
  PassengerSummary,
} from "@airsoko/contracts";
import {
  NON_SELLING_FLIGHT_TYPES,
  addLocalDays,
  combineInventories,
  localDateRange,
} from "@airsoko/domain";
import { db, type Executor } from "../db/client.ts";
import {
  aircraftTypes,
  airports,
  flightInstances,
  recurringSchedules,
} from "../db/schema/index.ts";
import { countLiveBookings, loadFlightInventories, loadInstalledSeats } from "./state.ts";

/** The trend runs from this many days before the date to this many after it. */
const TREND_DAYS = { before: 2, after: 6 } as const;

const origin = alias(airports, "origin_airport");
const destination = alias(airports, "destination_airport");
const plannedType = alias(aircraftTypes, "planned_type");

/**
 * The flights of these service dates that are expected to carry passengers:
 * not cancelled, and of a type that sells seats.
 */
async function loadSellingFlights(from: LocalDate, to: LocalDate, executor: Executor) {
  return executor
    .select({
      id: flightInstances.id,
      serviceDate: flightInstances.serviceDate,
      flightNumber: flightInstances.flightNumber,
      flightType: flightInstances.flightType,
      aircraftId: flightInstances.aircraftId,
      plannedTypeCode: plannedType.icaoTypeCode,
      origin: origin.iataCode,
      destination: destination.iataCode,
    })
    .from(flightInstances)
    .innerJoin(origin, eq(origin.id, flightInstances.originAirportId))
    .innerJoin(destination, eq(destination.id, flightInstances.destinationAirportId))
    .leftJoin(recurringSchedules, eq(recurringSchedules.id, flightInstances.scheduleId))
    .leftJoin(plannedType, eq(plannedType.id, recurringSchedules.aircraftTypeId))
    .where(
      and(
        gte(flightInstances.serviceDate, from),
        lte(flightInstances.serviceDate, to),
        ne(flightInstances.status, "cancelled"),
        notInArray(flightInstances.flightType, [...NON_SELLING_FLIGHT_TYPES]),
      ),
    );
}

/** Each of those flights with its seat figures, loaded for all of them at once. */
async function withInventories(
  flights: Awaited<ReturnType<typeof loadSellingFlights>>,
  executor: Executor,
) {
  const installed = await loadInstalledSeats(
    flights.flatMap((flight) => (flight.aircraftId ? [flight.aircraftId] : [])),
    executor,
  );
  const inventories = await loadFlightInventories(
    flights.map((flight) => ({
      id: flight.id,
      flightType: flight.flightType,
      aircraftId: flight.aircraftId,
      aircraftSeats: flight.aircraftId
        ? (installed.get(flight.aircraftId)?.byCabin ?? {})
        : null,
      plannedTypeCode: flight.plannedTypeCode,
    })),
    executor,
  );
  return flights.map((flight) => {
    const loaded = inventories.get(flight.id);
    if (!loaded) throw new Error(`No seat inventory was loaded for flight ${flight.id}.`);
    return { ...flight, inventory: loaded.inventory };
  });
}

/**
 * The dashboard's passenger figures for a service date, and seats sold on the
 * days around it.
 *
 * Read through the same loader and the same kernel as the flight board, for the
 * reason the crew figures are (`crew/summary.ts`): a second, SQL-only
 * definition of "sold" or "oversold" would drift from the first, and the
 * dashboard would disagree with the board open beside it (decision 53).
 */
export async function loadPassengerSummary(
  date: LocalDate,
  executor: Executor = db,
): Promise<PassengerSummary> {
  const from = addLocalDays(date, -TREND_DAYS.before);
  const to = addLocalDays(date, TREND_DAYS.after);

  const selling = await loadSellingFlights(from, to, executor);
  const [flights, bookings] = await Promise.all([
    withInventories(selling, executor),
    countLiveBookings(
      selling.filter((flight) => flight.serviceDate === date).map((flight) => flight.id),
      executor,
    ),
  ]);
  const flightsOn = (day: LocalDate) => flights.filter((flight) => flight.serviceDate === day);

  const trend = localDateRange(from, to).map((day): LoadByDate => {
    const flying = flightsOn(day);
    const { total } = combineInventories(flying.map((flight) => flight.inventory));
    return {
      date: day,
      flights: flying.length,
      capacity: total.capacity,
      sold: total.sold,
      loadFactor: total.loadFactor,
    };
  });

  const ofTheDay = flightsOn(date);
  const { cabins, total } = combineInventories(ofTheDay.map((flight) => flight.inventory));
  const oversoldFlights = ofTheDay
    .filter((flight) => flight.inventory.total.oversold > 0)
    .map((flight): OversoldFlight => ({
      flightId: flight.id,
      flightNumber: flight.flightNumber,
      origin: flight.origin,
      destination: flight.destination,
      oversold: flight.inventory.total.oversold,
      cabins: flight.inventory.cabins
        .filter((cabin) => cabin.oversold > 0)
        .map((cabin) => cabin.cabinClass),
    }))
    .sort((a, b) => b.oversold - a.oversold || a.flightNumber.localeCompare(b.flightNumber));

  return {
    available: true,
    flights: ofTheDay.length,
    provisionalFlights: ofTheDay.filter((flight) => flight.inventory.provisional).length,
    bookings,
    oversoldFlights,
    cabins,
    total,
    trend,
  };
}
