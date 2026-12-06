import { Chip, Tooltip } from "@mui/material";
import type { QueryClient } from "@tanstack/react-query";
import {
  CREW_DUTY_STATUS_LABELS,
  CREW_RANK_SHORT,
  type CrewDutyStatus,
  type CrewRank,
  type DutyStanding,
  type QualificationStanding,
} from "@airsoko/contracts";

/**
 * The small pieces every crew view repeats.
 *
 * Times on the crew screens are UTC, always, and say so with a Z. A duty runs
 * from a report in one country to a release in another and its limit is
 * measured across both, so a roster printed in station clocks would leave the
 * arithmetic to the reader -- the one person who should not have to do it.
 */

type ChipColour = "default" | "primary" | "success" | "warning" | "error" | "info";

const STATUS_COLOUR: Readonly<Record<CrewDutyStatus, ChipColour>> = {
  available: "success",
  on_duty: "primary",
  resting: "default",
  leave: "info",
  sick: "warning",
  training: "info",
  unavailable: "warning",
};

/** "14:05Z" */
export function clock(instant: string): string {
  return `${instant.slice(11, 16)}Z`;
}

/** "12-06 14:05Z": with the day, for anything that may not be today's. */
export function stamp(instant: string): string {
  return `${instant.slice(5, 10)} ${instant.slice(11, 16)}Z`;
}

/**
 * "an A320", "a B738". Type codes are read letter by letter, so the article
 * follows how the first letter is said rather than how it is spelt.
 */
export function withArticle(code: string): string {
  return `${/^[AEFHILMNORSX]/i.test(code) ? "an" : "a"} ${code}`;
}

/** "CPT Kovačević", as a roster board prints a seat. */
export function seatLabel(person: { lastName: string }, position: CrewRank): string {
  return `${CREW_RANK_SHORT[position]} ${person.lastName}`;
}

/** Status is a label first; the colour only repeats it. */
export function CrewStatusChip({
  status,
  until,
}: {
  status: CrewDutyStatus;
  until?: string | null;
}) {
  const chip = (
    <Chip
      size="small"
      label={CREW_DUTY_STATUS_LABELS[status]}
      color={STATUS_COLOUR[status]}
      variant={status === "on_duty" ? "filled" : "outlined"}
    />
  );
  return until ? (
    <Tooltip title={`Until ${stamp(until)}`}>
      <span>{chip}</span>
    </Tooltip>
  ) : (
    chip
  );
}

const DUTY: Readonly<Record<DutyStanding, { label: string; colour: ChipColour }>> = {
  within: { label: "Within limit", colour: "success" },
  approaching: { label: "Near the limit", colour: "warning" },
  exceeded: { label: "Over the limit", colour: "error" },
};

export function DutyStandingChip({ standing }: { standing: DutyStanding }) {
  return (
    <Chip
      size="small"
      label={DUTY[standing].label}
      color={DUTY[standing].colour}
      variant={standing === "within" ? "outlined" : "filled"}
    />
  );
}

const QUALIFICATION: Readonly<
  Record<QualificationStanding, { label: string; colour: ChipColour }>
> = {
  valid: { label: "Valid", colour: "success" },
  expiring: { label: "Expiring", colour: "warning" },
  expired: { label: "Lapsed", colour: "error" },
};

export function QualificationChip({ standing }: { standing: QualificationStanding }) {
  return (
    <Chip
      size="small"
      label={QUALIFICATION[standing].label}
      color={QUALIFICATION[standing].colour}
      variant={standing === "valid" ? "outlined" : "filled"}
    />
  );
}

/**
 * Everything a crew change can move: the people, the board, the flight's own
 * crew and detail, and the dashboard's figures. Invalidated together, so no
 * screen keeps showing a seat as open after someone has filled it.
 */
export function refreshAfterCrewChange(queryClient: QueryClient, flightIds: readonly string[]) {
  void queryClient.invalidateQueries({ queryKey: ["crew"] });
  void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
  for (const id of flightIds) {
    void queryClient.invalidateQueries({ queryKey: ["flight", id] });
  }
}
