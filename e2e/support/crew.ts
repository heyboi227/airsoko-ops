import { expect, type APIRequestContext } from "@playwright/test";
import { auth } from "./api.ts";

/**
 * Crew fixtures, found rather than named.
 *
 * The seed publishes a roster two days either side of today and leaves the
 * days after it for the scheduler, so a sector four or more days out has
 * every seat open and nobody committed near it. These helpers look for one
 * there, by what it is rather than by flight number, so a reseed on another
 * day finds the same kind of sector.
 */

export interface Ref {
  kind: string;
  id: string;
  label: string;
}

export interface Finding {
  code: string;
  severity: "blocking" | "warning";
  title: string;
  detail: string;
  subject?: Ref;
  related: Ref[];
}

export interface Preview {
  intent: string;
  applicable: boolean;
  requiresAcknowledgement: string[];
  findings: Finding[];
  consequences: { kind: string; summary: string; count?: number }[];
}

export interface ComplementLine {
  position: string;
  required: number;
  assigned: number;
}

export interface BoardFlight {
  flightId: string;
  flightNumber: string;
  serviceDate: string;
  status: string;
  departure: string;
  arrival: string;
  aircraft: { registration: string; typeCode: string; typeRating: string } | null;
  complement: ComplementLine[];
  crew: { assignmentId: string; crewMemberId: string; employeeId: string; position: string }[];
  openPositions: number;
}

export interface Board {
  date: string;
  items: BoardFlight[];
  totals: {
    flights: number;
    crewed: number;
    short: number;
    openPositions: number;
    withoutAircraft: number;
    withFindings: number;
  };
}

export interface Candidate {
  crewMemberId: string;
  employeeId: string;
  rank: string;
  typeRatings: string[];
  preview: Preview;
}

/** A service date this many days from today, in UTC. */
export function dayFromToday(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export async function readJson<T>(
  request: APIRequestContext,
  path: string,
  token: string,
  params?: Record<string, string>,
): Promise<T> {
  const response = await request.get(path, {
    headers: auth(token),
    ...(params ? { params } : {}),
  });
  const text = await response.text();
  expect(response.status(), `GET ${path}: ${text}`).toBe(200);
  return JSON.parse(text) as T;
}

export const crewBoard = (request: APIRequestContext, token: string, date: string) =>
  readJson<Board>(request, "/api/crew/board", token, { date });

function seatOpen(flight: BoardFlight, position: string): boolean {
  const line = flight.complement.find((item) => item.position === position);
  return line !== undefined && line.assigned < line.required;
}

/**
 * Sectors nobody has crewed: past the published roster, flown on the A320
 * rating, both pilots' seats open. Searched over a few days rather than pinned
 * to one, so a day the timetable happens to thin out does not fail the suite.
 */
export async function uncrewedA320Sectors(
  request: APIRequestContext,
  token: string,
): Promise<BoardFlight[]> {
  for (const offset of [4, 5, 6]) {
    const day = await crewBoard(request, token, dayFromToday(offset));
    const sectors = day.items.filter(
      (item) =>
        item.status === "scheduled" &&
        item.aircraft?.typeRating === "A320" &&
        seatOpen(item, "captain") &&
        seatOpen(item, "first_officer"),
    );
    if (sectors.length >= 2) return sectors;
  }
  throw new Error("No uncrewed A320 sectors beyond the published roster. Has the seed run?");
}

/** Someone the rules would let into the seat, judged by the picker itself. */
export async function acceptableCandidate(
  request: APIRequestContext,
  token: string,
  flightId: string,
  position: string,
): Promise<Candidate> {
  const { items } = await readJson<{ items: Candidate[] }>(
    request,
    `/api/flights/${flightId}/crew/candidates`,
    token,
    { position },
  );
  const found = items.find((item) => item.rank === position && item.preview.applicable);
  if (!found) throw new Error(`Nobody the rules accept as ${position} on ${flightId}.`);
  return found;
}
