import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  and,
  asc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  ne,
  notInArray,
  sql,
  type InferInsertModel,
} from "drizzle-orm";
import {
  alias,
  type PgColumn,
  type PgTable,
  type PgUpdateSetSource,
} from "drizzle-orm/pg-core";
import { seatChange } from "@airsoko/domain";
import {
  applySeatChange,
  loadBookingCounts,
  loadFlightSeating,
  loadLayoutSeatsByAircraft,
  lockForSeatChange,
  releaseSeats,
} from "../../bookings/state.ts";
import { apiPath } from "../../paths.ts";
import type { Executor } from "../client.ts";
import {
  aircraft,
  aircraftCabins,
  airports,
  amenities,
  amenityAssignments,
  bookingSegments,
  bookings,
  countries,
  coupons,
  crewAssignments,
  crewMembers,
  crewUnavailability,
  flightInstances,
  flightSeatBlocks,
  flightStatusEvents,
  recurringSchedules,
  routes,
  seats,
} from "../schema/index.ts";

/**
 * Entries an operator made through the application, kept as seed data.
 *
 * The seed owns its fixtures and nothing else, which is right for a fixture
 * and wrong for the flight somebody filed yesterday on another machine. So
 * every entry that goes through the mutation pipeline is also written here,
 * one file per entity under `src/db/seed/recorded/`, and the seed replays the
 * directory after its own fixtures. Commit the files and a second machine
 * ends up with the same rows. Decision 32.
 *
 * What is recorded is *state*, not intent: the row as it stands after the
 * change, with the children that only make sense beside it -- a cabin's
 * seats, a flight's timeline. Replaying an intent would run the rules again
 * on a different day and refuse a retiming that was fine when it was made;
 * replaying a row is an upsert. A removal is a tombstone, because the seed
 * would otherwise put a seeded row straight back.
 *
 * The recorder decides *what* to write by reading the database, never by
 * trusting a caller: the trigger in migration 0006 logs which rows a
 * transaction touched, and the current state of each is read back through
 * the same schema the application uses. A route that changes five tables
 * records five tables without knowing this module exists.
 *
 * Bookings and seat blocks are not recorded. They stand on flights and seats
 * that are, so a replay that replaces a flight, removes one or changes its
 * airframe has to take them with it (decisions 51 and 52).
 */

// Addressed from the package root, not from this file, so the production
// build reads and writes the same directory the dev server does. See
// `src/paths.ts`.
export const RECORDED_DIRECTORY: string = apiPath("src/db/seed/recorded");

/** In dependency order: an entry is replayed after everything it refers to. */
export const RECORDED_KINDS = [
  "country",
  "airport",
  "route",
  "aircraft",
  "aircraft_cabin",
  "schedule",
  "flight",
  "amenity_assignment",
  // Crew members are seeded reference data; what the console writes is
  // when they cannot work, and which flights they are on.
  "crew_unavailability",
  "crew_assignment",
] as const;
export type RecordedKind = (typeof RECORDED_KINDS)[number];

const DIRECTORY_FOR_KIND: Readonly<Record<RecordedKind, string>> = {
  country: "countries",
  airport: "airports",
  route: "routes",
  aircraft: "aircraft",
  aircraft_cabin: "aircraft-cabins",
  schedule: "schedules",
  flight: "flights",
  amenity_assignment: "amenity-assignments",
  crew_unavailability: "crew-unavailability",
  crew_assignment: "crew-assignments",
};

/**
 * Which tracked table belongs to which kind.
 *
 * A child table names the column that holds its parent's id: a seat change is
 * recorded as its cabin, a timeline event as its flight. The trigger's row
 * snapshot is in Postgres column names, so these are too.
 */
export const KIND_FOR_TABLE: Readonly<
  Record<string, { kind: RecordedKind; parentKey?: string }>
> = {
  countries: { kind: "country" },
  airports: { kind: "airport" },
  routes: { kind: "route" },
  aircraft: { kind: "aircraft" },
  aircraft_cabins: { kind: "aircraft_cabin" },
  seats: { kind: "aircraft_cabin", parentKey: "cabin_id" },
  recurring_schedules: { kind: "schedule" },
  flight_instances: { kind: "flight" },
  flight_status_events: { kind: "flight", parentKey: "flight_instance_id" },
  amenity_assignments: { kind: "amenity_assignment" },
  crew_unavailability: { kind: "crew_unavailability" },
  crew_assignments: { kind: "crew_assignment" },
};

type Row = Record<string, unknown>;

export interface LiveEntry {
  kind: RecordedKind;
  /** For the person reading `git status`; nothing reads it back. */
  label: string;
  row: Row;
  seats?: Row[];
  statusEvents?: Row[];
}

export interface Tombstone {
  kind: RecordedKind;
  label: string;
  deleted: true;
}

export type RecordedEntry = LiveEntry | Tombstone;

export function isTombstone(entry: RecordedEntry): entry is Tombstone {
  return "deleted" in entry && entry.deleted === true;
}

interface KindOps {
  /** The entity as it stands now, or null once it is gone. */
  load(executor: Executor, key: string): Promise<LiveEntry | null>;
  /** Put a recorded entity into this database, taking over its natural key. */
  upsert(executor: Executor, entry: LiveEntry): Promise<void>;
  remove(executor: Executor, key: string): Promise<void>;
  /** A label from the trigger's snapshot of a deleted row, in column names. */
  labelOf(raw: Row): string;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

async function upsertById<T extends PgTable & { id: PgColumn }>(
  executor: Executor,
  table: T,
  row: InferInsertModel<T>,
): Promise<void> {
  const { id: _id, ...rest } = row as Row;
  await executor
    .insert(table)
    .values(row)
    .onConflictDoUpdate({ target: table.id, set: rest as PgUpdateSetSource<T> });
}

const CHUNK = 500;

/** The seed's own rows carry this as `created_at`; nothing made through the application does. */
const SEED_EPOCH = "2026-01-01T00:00:00.000Z";

const country: KindOps = {
  load: async (executor, key) => {
    const [row] = await executor
      .select()
      .from(countries)
      .where(eq(countries.code, key))
      .limit(1);
    return row ? { kind: "country", label: `${row.code} ${row.name}`, row } : null;
  },
  upsert: async (executor, entry) => {
    const row = entry.row as InferInsertModel<typeof countries>;
    await executor
      .insert(countries)
      .values(row)
      .onConflictDoUpdate({ target: countries.code, set: { name: row.name } });
  },
  remove: async (executor, key) => {
    await executor.delete(countries).where(eq(countries.code, key));
  },
  labelOf: (raw) => `${text(raw.code)} ${text(raw.name)}`,
};

const airport: KindOps = {
  load: async (executor, key) => {
    const [row] = await executor.select().from(airports).where(eq(airports.id, key)).limit(1);
    return row ? { kind: "airport", label: `${row.iataCode} ${row.name}`, row } : null;
  },
  upsert: (executor, entry) =>
    upsertById(executor, airports, entry.row as InferInsertModel<typeof airports>),
  remove: async (executor, key) => {
    await executor.delete(airports).where(eq(airports.id, key));
  },
  labelOf: (raw) => `${text(raw.iata_code)} ${text(raw.name)}`,
};

const routeOrigin = alias(airports, "recorded_route_origin");
const routeDestination = alias(airports, "recorded_route_destination");

/**
 * A route's own row is the whole of it: the pair, the distance and the block.
 *
 * The id is derived from the pair -- `seededId("route", "BEG-VIE")`, in the
 * seed and in the endpoint alike -- so an upsert by id is also an upsert by
 * pair, and a recorded route cannot arrive beside a seeded row holding the
 * same pair under a different id.
 */
const route: KindOps = {
  load: async (executor, key) => {
    const [found] = await executor
      .select({
        row: routes,
        originIata: routeOrigin.iataCode,
        destinationIata: routeDestination.iataCode,
      })
      .from(routes)
      .innerJoin(routeOrigin, eq(routeOrigin.id, routes.originAirportId))
      .innerJoin(routeDestination, eq(routeDestination.id, routes.destinationAirportId))
      .where(eq(routes.id, key))
      .limit(1);
    return found
      ? {
          kind: "route",
          label: `${found.originIata}-${found.destinationIata}`,
          row: found.row,
        }
      : null;
  },
  upsert: (executor, entry) =>
    upsertById(executor, routes, entry.row as InferInsertModel<typeof routes>),
  remove: async (executor, key) => {
    await executor.delete(routes).where(eq(routes.id, key));
  },
  // The trigger's snapshot holds airport ids rather than codes, and nothing
  // reads a label back -- so a tombstone for a route names its id and leaves
  // the pair to the file it replaces.
  labelOf: (raw) => `route ${text(raw.id)}`,
};

const airframe: KindOps = {
  load: async (executor, key) => {
    const [row] = await executor.select().from(aircraft).where(eq(aircraft.id, key)).limit(1);
    return row
      ? {
          kind: "aircraft",
          label: row.name ? `${row.registration} ${row.name}` : row.registration,
          row,
        }
      : null;
  },
  upsert: (executor, entry) =>
    upsertById(executor, aircraft, entry.row as InferInsertModel<typeof aircraft>),
  remove: async (executor, key) => {
    await executor.delete(aircraft).where(eq(aircraft.id, key));
  },
  labelOf: (raw) => text(raw.registration),
};

/** Every column of a seat but its id, taken from the row an upsert tried to insert. */
const SEAT_AS_INSERTED = Object.fromEntries(
  Object.entries(getTableColumns(seats))
    .filter(([key]) => key !== "id")
    .map(([key, column]) => [key, sql`excluded.${sql.identifier(column.name)}`]),
) as PgUpdateSetSource<typeof seats>;

const aircraftCabin: KindOps = {
  load: async (executor, key) => {
    const [row] = await executor
      .select()
      .from(aircraftCabins)
      .where(eq(aircraftCabins.id, key))
      .limit(1);
    if (!row) return null;

    const [tail] = await executor
      .select({ registration: aircraft.registration })
      .from(aircraft)
      .where(eq(aircraft.id, row.aircraftId))
      .limit(1);
    const seatRows = await executor
      .select()
      .from(seats)
      .where(eq(seats.cabinId, key))
      .orderBy(asc(seats.row), asc(seats.letter));

    return {
      kind: "aircraft_cabin",
      label: `${tail?.registration ?? row.aircraftId} ${row.cabinClass} rows ${row.firstRow}-${row.lastRow}`,
      row,
      seats: seatRows,
    };
  },
  upsert: async (executor, entry) => {
    const row = entry.row as InferInsertModel<typeof aircraftCabins>;

    // The recorded cabin owns its class on this airframe. One of the same
    // class under another id is a fixture this machine grew on its own, and
    // it goes first -- its seats with it, by cascade -- so the labels the
    // recorded seats carry are free.
    await executor
      .delete(aircraftCabins)
      .where(
        and(
          eq(aircraftCabins.aircraftId, row.aircraftId),
          eq(aircraftCabins.cabinClass, row.cabinClass),
          ne(aircraftCabins.id, row.id),
        ),
      );
    await upsertById(executor, aircraftCabins, row);

    // Seats are the cabin's layout, not entries in their own right, so one that
    // has left the layout has no tombstone and goes here. The rest are upserted
    // by id, never deleted and written again: the seat of a coupon or a block
    // is ON DELETE SET NULL, so replacing the rows would take everyone on the
    // airframe off their seat at every start-up.
    const seatRows = (entry.seats ?? []) as InferInsertModel<typeof seats>[];
    await executor.delete(seats).where(
      and(
        eq(seats.cabinId, row.id),
        notInArray(
          seats.id,
          seatRows.map((seat) => seat.id),
        ),
      ),
    );
    // Postgres checks `seats_label_key` as each row is written, so a layout
    // that kept two seats' ids and swapped their labels would trip it for a
    // moment, where deleting and writing them all again passed. Nothing changes
    // a label today -- seats are written at registration, with new ids -- and a
    // layout editor would have to free the labels first.
    for (let index = 0; index < seatRows.length; index += CHUNK) {
      await executor
        .insert(seats)
        .values(seatRows.slice(index, index + CHUNK))
        .onConflictDoUpdate({ target: seats.id, set: SEAT_AS_INSERTED });
    }
  },
  remove: async (executor, key) => {
    await executor.delete(aircraftCabins).where(eq(aircraftCabins.id, key));
  },
  labelOf: (raw) =>
    `${text(raw.cabin_class)} rows ${text(raw.first_row)}-${text(raw.last_row)}`,
};

const schedule: KindOps = {
  load: async (executor, key) => {
    const [row] = await executor
      .select()
      .from(recurringSchedules)
      .where(eq(recurringSchedules.id, key))
      .limit(1);
    return row
      ? {
          kind: "schedule",
          label: `${row.flightNumber} ${row.validFrom} to ${row.validTo}`,
          row,
        }
      : null;
  },
  upsert: (executor, entry) =>
    upsertById(
      executor,
      recurringSchedules,
      entry.row as InferInsertModel<typeof recurringSchedules>,
    ),
  remove: async (executor, key) => {
    await executor.delete(recurringSchedules).where(eq(recurringSchedules.id, key));
  },
  labelOf: (raw) =>
    `${text(raw.flight_number)} ${text(raw.valid_from)} to ${text(raw.valid_to)}`,
};

/**
 * Move everyone booked on one flight, and its seat blocks, onto another. What
 * the other flight already holds stays with it: a seat label belongs to one
 * passenger on a flight, and to one block.
 */
async function moveInventory(executor: Executor, fromId: string, toId: string): Promise<void> {
  const now = new Date().toISOString();

  // A passenger whose label is taken over there gives up the label and the
  // seat that goes with it.
  await executor
    .update(coupons)
    .set({ seatId: null, seatLabel: null, updatedAt: now })
    .where(
      and(
        eq(coupons.flightInstanceId, fromId),
        inArray(
          coupons.seatLabel,
          executor
            .select({ seatLabel: coupons.seatLabel })
            .from(coupons)
            .where(and(eq(coupons.flightInstanceId, toId), isNotNull(coupons.seatLabel))),
        ),
      ),
    );

  // The coupons move with their segments: the reference between them includes
  // the flight, and updates with it.
  await executor
    .update(bookingSegments)
    .set({ flightInstanceId: toId, updatedAt: now })
    .where(eq(bookingSegments.flightInstanceId, fromId));

  // Blocks on labels the other flight has not blocked. The rest are left
  // behind, and go with the flight they were on.
  await executor
    .update(flightSeatBlocks)
    .set({ flightInstanceId: toId, updatedAt: now })
    .where(
      and(
        eq(flightSeatBlocks.flightInstanceId, fromId),
        notInArray(
          flightSeatBlocks.seatLabel,
          executor
            .select({ seatLabel: flightSeatBlocks.seatLabel })
            .from(flightSeatBlocks)
            .where(eq(flightSeatBlocks.flightInstanceId, toId)),
        ),
      ),
    );
}

/**
 * Take a flight's seats from the airframe they are on to the one it has now, as
 * an aircraft change does (decision 51): passengers onto the seat with their
 * label, or off any seat with the label kept; blocks onto their seat there, or
 * lifted. This is data catching up, not an operation, so nothing is audited and
 * no alert is raised. The flight must already be on the new airframe.
 */
async function carrySeats(
  executor: Executor,
  flightId: string,
  fromAircraftId: string | null,
  toAircraftId: string | null,
): Promise<void> {
  await lockForSeatChange(executor, [flightId]);
  const seating = (await loadFlightSeating([flightId], executor)).get(flightId);
  if (!seating || (seating.holders.length === 0 && seating.blocks.length === 0)) return;

  const now = new Date().toISOString();
  if (toAircraftId === null) {
    await releaseSeats(executor, [flightId], now);
    return;
  }
  const layouts = await loadLayoutSeatsByAircraft([toAircraftId], executor);
  const change = seatChange(seating, layouts.get(toAircraftId) ?? [], fromAircraftId !== null);
  await applySeatChange(executor, change, now);
}

/**
 * Delete a flight that a replay takes away. The seed's bookings on it go first:
 * they are fixtures, and would otherwise hold it, since a segment's flight has
 * no ON DELETE. One made through the application is somebody's work, so the
 * replay stops instead, naming the flight, its date and how many there are.
 * `consequence` finishes that sentence with what the replay was about to do.
 */
async function removeFlight(
  executor: Executor,
  flightId: string,
  consequence: string,
): Promise<void> {
  await executor
    .delete(bookings)
    .where(
      and(
        eq(bookings.createdAt, SEED_EPOCH),
        inArray(
          bookings.id,
          executor
            .select({ id: bookingSegments.bookingId })
            .from(bookingSegments)
            .where(eq(bookingSegments.flightInstanceId, flightId)),
        ),
      ),
    );

  const held = (await loadBookingCounts([flightId], executor)).get(flightId)?.total ?? 0;
  if (held > 0) {
    const [row] = await executor
      .select({
        flightNumber: flightInstances.flightNumber,
        serviceDate: flightInstances.serviceDate,
      })
      .from(flightInstances)
      .where(eq(flightInstances.id, flightId))
      .limit(1);
    throw new Error(
      `${row?.flightNumber} ${row?.serviceDate} still has ${held} booking${held === 1 ? "" : "s"} made through the application, and ${consequence}`,
    );
  }

  await executor.delete(flightInstances).where(eq(flightInstances.id, flightId));
}

const flight: KindOps = {
  load: async (executor, key) => {
    const [row] = await executor
      .select()
      .from(flightInstances)
      .where(eq(flightInstances.id, key))
      .limit(1);
    if (!row) return null;

    const events = await executor
      .select()
      .from(flightStatusEvents)
      .where(eq(flightStatusEvents.flightInstanceId, key))
      .orderBy(asc(flightStatusEvents.occurredAt), asc(flightStatusEvents.id));

    return {
      kind: "flight",
      label: `${row.flightNumber} ${row.serviceDate}`,
      row,
      statusEvents: events,
    };
  },
  upsert: async (executor, entry) => {
    const row = entry.row as InferInsertModel<typeof flightInstances>;
    const airframe = row.aircraftId ?? null;

    // The flight as this database holds it, and any other holding its number
    // on its date. A flight number on a date is one flight, and the recorded
    // one is the one somebody worked on, so it wins. What becomes of the other
    // turns on whether the recorded flight is here already.
    const [own] = await executor
      .select({ aircraftId: flightInstances.aircraftId })
      .from(flightInstances)
      .where(eq(flightInstances.id, row.id))
      .limit(1);
    const [twin] = await executor
      .select({
        id: flightInstances.id,
        flightNumber: flightInstances.flightNumber,
        aircraftId: flightInstances.aircraftId,
      })
      .from(flightInstances)
      .where(
        and(
          eq(flightInstances.flightNumber, row.flightNumber),
          eq(flightInstances.serviceDate, row.serviceDate),
          ne(flightInstances.id, row.id),
        ),
      )
      .limit(1);

    // The recorded flight is here already, at another number or date, so the
    // other is a service of its own and not this one under another id. That
    // happens when the console moved the flight onto a day its machine's seed
    // window did not hold, and this machine's later window has generated that
    // day's flight since. Each has passengers of its own, and merging them
    // would sell one airframe twice. The other goes as a removal takes it.
    if (own && twin) {
      await removeFlight(
        executor,
        twin.id,
        `the recorded ${row.flightNumber} ${row.serviceDate} would take its place`,
      );
    }

    // A recorded flight that is new here is the same service as the other,
    // under another id: the seed's window follows the calendar, so a machine
    // seeded on a later day may have generated this very sector before the
    // recorded one arrived. A booking holds on to its flight, so the twin
    // cannot simply be deleted. It gives up its number, the recorded flight
    // takes it, the bookings move across, and the twin goes once nothing is
    // left on it.
    const merged = own ? undefined : twin;
    if (merged) {
      await executor
        .update(flightInstances)
        .set({ flightNumber: `~${merged.flightNumber.slice(0, 7)}` })
        .where(eq(flightInstances.id, merged.id));
    }
    await upsertById(executor, flightInstances, row);
    if (merged) await moveInventory(executor, merged.id, row.id);

    // Seats are not recorded, so they follow the airframe here. Whoever is on
    // the recorded flight now was seated on its own airframe if it was here
    // already, and on the twin's if not.
    const seated = own ?? twin;
    if (seated && seated.aircraftId !== airframe) {
      await carrySeats(executor, row.id, seated.aircraftId, airframe);
    }

    if (merged) await executor.delete(flightInstances).where(eq(flightInstances.id, merged.id));

    await executor
      .delete(flightStatusEvents)
      .where(eq(flightStatusEvents.flightInstanceId, row.id));
    const events = (entry.statusEvents ?? []) as InferInsertModel<typeof flightStatusEvents>[];
    if (events.length > 0) await executor.insert(flightStatusEvents).values(events);
  },
  remove: (executor, key) => removeFlight(executor, key, "this entry removes it"),
  labelOf: (raw) => `${text(raw.flight_number)} ${text(raw.service_date)}`,
};

const amenityAssignment: KindOps = {
  load: async (executor, key) => {
    const [found] = await executor
      .select({ row: amenityAssignments, amenityCode: amenities.code })
      .from(amenityAssignments)
      .innerJoin(amenities, eq(amenities.id, amenityAssignments.amenityId))
      .where(eq(amenityAssignments.id, key))
      .limit(1);
    if (!found) return null;

    return {
      kind: "amenity_assignment",
      label: `${found.amenityCode} ${found.row.included ? "offered" : "withheld"} at ${found.row.scope.replace(/_/g, " ")} level`,
      row: found.row,
    };
  },
  upsert: (executor, entry) =>
    upsertById(
      executor,
      amenityAssignments,
      entry.row as InferInsertModel<typeof amenityAssignments>,
    ),
  remove: async (executor, key) => {
    await executor.delete(amenityAssignments).where(eq(amenityAssignments.id, key));
  },
  labelOf: (raw) =>
    `${raw.included ? "offered" : "withheld"} at ${text(raw.scope).replace(/_/g, " ")} level`,
};

const crewAbsence: KindOps = {
  load: async (executor, key) => {
    const [found] = await executor
      .select({ row: crewUnavailability, employeeId: crewMembers.employeeId })
      .from(crewUnavailability)
      .innerJoin(crewMembers, eq(crewMembers.id, crewUnavailability.crewMemberId))
      .where(eq(crewUnavailability.id, key))
      .limit(1);
    if (!found) return null;
    return {
      kind: "crew_unavailability",
      label: `${found.employeeId} ${found.row.kind} ${found.row.startsOn} to ${found.row.endsOn}`,
      row: found.row,
    };
  },
  upsert: (executor, entry) =>
    upsertById(
      executor,
      crewUnavailability,
      entry.row as InferInsertModel<typeof crewUnavailability>,
    ),
  remove: async (executor, key) => {
    await executor.delete(crewUnavailability).where(eq(crewUnavailability.id, key));
  },
  labelOf: (raw) => `${text(raw.kind)} ${text(raw.starts_on)} to ${text(raw.ends_on)}`,
};

const crewAssignment: KindOps = {
  load: async (executor, key) => {
    const [found] = await executor
      .select({
        row: crewAssignments,
        employeeId: crewMembers.employeeId,
        flightNumber: flightInstances.flightNumber,
        serviceDate: flightInstances.serviceDate,
      })
      .from(crewAssignments)
      .innerJoin(crewMembers, eq(crewMembers.id, crewAssignments.crewMemberId))
      .innerJoin(flightInstances, eq(flightInstances.id, crewAssignments.flightInstanceId))
      .where(eq(crewAssignments.id, key))
      .limit(1);
    if (!found) return null;
    return {
      kind: "crew_assignment",
      label: `${found.employeeId} as ${found.row.position.replace(/_/g, " ")} on ${found.flightNumber} ${found.serviceDate}`,
      row: found.row,
    };
  },
  upsert: async (executor, entry) => {
    const row = entry.row as InferInsertModel<typeof crewAssignments>;
    // One person, one flight. The seed may have rostered the same person onto
    // the same flight under its own id since this entry was recorded; the
    // recorded assignment takes the pair over rather than colliding with it.
    await executor
      .delete(crewAssignments)
      .where(
        and(
          eq(crewAssignments.flightInstanceId, row.flightInstanceId),
          eq(crewAssignments.crewMemberId, row.crewMemberId),
          ne(crewAssignments.id, row.id),
        ),
      );
    await upsertById(executor, crewAssignments, row);
  },
  remove: async (executor, key) => {
    await executor.delete(crewAssignments).where(eq(crewAssignments.id, key));
  },
  labelOf: (raw) =>
    `${text(raw.position).replace(/_/g, " ")} on ${text(raw.flight_instance_id)}`,
};

export const KIND_OPS: Readonly<Record<RecordedKind, KindOps>> = {
  country,
  airport,
  route,
  aircraft: airframe,
  aircraft_cabin: aircraftCabin,
  schedule,
  flight,
  amenity_assignment: amenityAssignment,
  crew_unavailability: crewAbsence,
  crew_assignment: crewAssignment,
};

// --- The files --------------------------------------------------------------

export function entryPath(kind: RecordedKind, key: string): string {
  return join(RECORDED_DIRECTORY, DIRECTORY_FOR_KIND[kind], `${key}.json`);
}

/**
 * Written whole or not at all. Two intents can finish close together, and a
 * file that is half of one and half of the other is worse than either.
 */
export async function writeEntry(
  kind: RecordedKind,
  key: string,
  entry: RecordedEntry,
): Promise<void> {
  const path = entryPath(kind, key);
  await mkdir(dirname(path), { recursive: true });
  const staging = `${path}.${process.pid}.tmp`;
  await writeFile(staging, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
  await rename(staging, path);
}

export async function readEntry(
  kind: RecordedKind,
  key: string,
): Promise<RecordedEntry | null> {
  const path = entryPath(kind, key);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return parseEntry(kind, key, raw, path);
}

export interface RecordedFile {
  path: string;
  key: string;
  entry: RecordedEntry;
}

/** Every file of one kind, in name order, each checked against its name. */
export async function readEntries(kind: RecordedKind): Promise<RecordedFile[]> {
  const directory = join(RECORDED_DIRECTORY, DIRECTORY_FOR_KIND[kind]);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const files: RecordedFile[] = [];
  for (const name of names.filter((candidate) => candidate.endsWith(".json")).sort()) {
    const path = join(directory, name);
    const key = name.slice(0, -".json".length);
    files.push({ path, key, entry: parseEntry(kind, key, await readFile(path, "utf8"), path) });
  }
  return files;
}

function isObject(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEntry(kind: RecordedKind, key: string, raw: string, path: string): RecordedEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `${path} is not valid JSON. If two machines changed the same entry, this is the merge conflict to resolve: keep whichever version is right and remove the markers.`,
      { cause: error },
    );
  }

  if (!isObject(parsed) || parsed.kind !== kind) {
    const found = isObject(parsed) ? text(parsed.kind) : typeof parsed;
    throw new Error(`${path}: expected a ${kind} entry, found ${found}.`);
  }
  if (parsed.deleted === true) {
    return { kind, label: text(parsed.label), deleted: true };
  }
  if (!isObject(parsed.row)) {
    throw new Error(`${path}: an entry that is not a tombstone must carry its row.`);
  }
  const rowKey = parsed.row.id ?? parsed.row.code;
  if (rowKey !== key) {
    throw new Error(
      `${path}: the row inside is ${text(rowKey)}, but the file is named for ${key}.`,
    );
  }

  return {
    kind,
    label: text(parsed.label),
    row: parsed.row,
    ...(Array.isArray(parsed.seats) ? { seats: parsed.seats as Row[] } : {}),
    ...(Array.isArray(parsed.statusEvents)
      ? { statusEvents: parsed.statusEvents as Row[] }
      : {}),
  };
}
