import { Box, Button, Chip, LinearProgress, Stack, Tooltip, Typography } from "@mui/material";
import { Link as RouterLink } from "react-router-dom";
import type { FlightLoad, FlightSummary, InventoryFigures } from "@airsoko/contracts";
import { takesBookings } from "@airsoko/domain";
import { grouped, percent } from "../../format.ts";

/**
 * The small pieces every screen that says how full a flight is shares.
 *
 * The figures are the inventory kernel's and arrive on the flight as `load`
 * (decision 53). These only lay them out: none of them works out what "sold"
 * means, so the board, the timeline, the live drawer and the flight page
 * cannot count a seat differently.
 */

/** "3 passengers more than seats" */
export function overSeats(count: number): string {
  return `${grouped(count)} passenger${count === 1 ? "" : "s"} more than seats`;
}

/** "4 infants on laps" */
export function infantsOnLaps(count: number): string {
  return count === 1 ? "1 infant on a lap" : `${grouped(count)} infants on laps`;
}

/** Every figure behind a percentage, for the tooltip on the board. */
export function loadDetail(load: FlightLoad): string {
  const parts = [
    `${grouped(load.sold)} of ${grouped(load.capacity)} seats sold`,
    `${grouped(load.available)} available`,
    `${grouped(load.blocked)} blocked`,
    `${grouped(load.checkedIn)} checked in`,
  ];
  if (load.standby > 0) parts.push(`${grouped(load.standby)} on standby`);
  if (load.oversold > 0) parts.push(overSeats(load.oversold));
  const detail = parts.join(" · ");
  return load.provisional
    ? `${detail}. Counted against the planned type until an aircraft is assigned.`
    : detail;
}

/**
 * A flight with no seats to sell and nobody sold has no load to speak of. With
 * passengers and no seats it has one, and it is the one to see.
 */
function hasSeatsToCount(load: FlightLoad): boolean {
  return load.capacity > 0 || load.sold > 0;
}

/** One line for a tooltip. Null when there is nothing to say. */
export function loadLine(flight: FlightSummary): string | null {
  if (!takesBookings(flight.flightType)) return "Carries no passengers";
  const { load } = flight;
  if (!hasSeatsToCount(load)) return null;
  return `Load ${percent(load.loadFactor)} · ${grouped(load.sold)} of ${grouped(load.capacity)} seats`;
}

/**
 * The bar under a load figure. It repeats the number beside it, so it is
 * hidden from assistive technology.
 */
export function LoadBar({
  load,
  height,
}: {
  load: Pick<InventoryFigures, "loadFactor" | "oversold">;
  height: number;
}) {
  return (
    <LinearProgress
      aria-hidden
      variant="determinate"
      value={Math.min(100, (load.loadFactor ?? 0) * 100)}
      color={load.oversold > 0 ? "error" : "primary"}
      sx={{ height, borderRadius: 2 }}
    />
  );
}

function NoFigure({ reason }: { reason: string }) {
  return (
    <Tooltip title={reason}>
      <Typography variant="body2" component="span" sx={{ color: "text.secondary" }}>
        —
      </Typography>
    </Tooltip>
  );
}

/** The board's Load column. */
export function LoadCell({ flight }: { flight: FlightSummary }) {
  const { load } = flight;
  if (!takesBookings(flight.flightType)) return <NoFigure reason="Carries no passengers" />;
  if (!hasSeatsToCount(load)) {
    return <NoFigure reason="No aircraft or planned type to sell seats against" />;
  }

  return (
    <Tooltip title={loadDetail(load)}>
      <Box sx={{ minWidth: 60, fontVariantNumeric: "tabular-nums" }}>
        <Stack
          direction="row"
          spacing={0.5}
          sx={{ alignItems: "center", justifyContent: "flex-end" }}
        >
          {load.oversold > 0 ? (
            <Chip
              size="small"
              color="error"
              label={`+${grouped(load.oversold)}`}
              sx={{ height: 18, "& .MuiChip-label": { px: 0.75 } }}
            />
          ) : null}
          <Typography variant="body2">{percent(load.loadFactor)}</Typography>
        </Stack>
        {/* "planned" drops to its own line where the board is short of width. */}
        <Typography variant="caption" sx={{ display: "block", color: "text.secondary" }}>
          {grouped(load.sold)}/{grouped(load.capacity)}
          {load.provisional ? " planned" : ""}
        </Typography>
        <LoadBar load={load} height={4} />
      </Box>
    </Tooltip>
  );
}

/** The live drawer's section on the passengers aboard the selected flight. */
export function PassengerLoad({ flight }: { flight: FlightSummary }) {
  return (
    <Box data-testid="live-load">
      <Typography variant="overline">Passenger load</Typography>
      <PassengerLoadBody flight={flight} />
    </Box>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return (
    <Typography variant="caption" color="text.secondary" component="p">
      {children}
    </Typography>
  );
}

function PassengerLoadBody({ flight }: { flight: FlightSummary }) {
  const { load } = flight;
  if (!takesBookings(flight.flightType)) return <Note>This flight carries no passengers.</Note>;
  if (!hasSeatsToCount(load)) {
    return <Note>No aircraft or planned type to sell seats against.</Note>;
  }

  const figures: [string, number][] = [
    ["Available", load.available],
    ["Checked in", load.checkedIn],
    ["Standby", load.standby],
    ["Blocked", load.blocked],
  ];

  return (
    <Stack spacing={1} sx={{ alignItems: "flex-start" }}>
      <Typography variant="body2">
        {grouped(load.sold)} of {grouped(load.capacity)} seats sold · {percent(load.loadFactor)}
      </Typography>
      <Box sx={{ alignSelf: "stretch" }}>
        <LoadBar load={load} height={5} />
      </Box>
      <Box
        component="dl"
        sx={{
          alignSelf: "stretch",
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: 1,
          m: 0,
        }}
      >
        {figures.map(([label, value]) => (
          <Box key={label}>
            <Typography component="dt" variant="caption" color="text.secondary">
              {label}
            </Typography>
            <Typography component="dd" variant="body2" sx={{ m: 0 }}>
              {grouped(value)}
            </Typography>
          </Box>
        ))}
      </Box>
      {load.oversold > 0 ? (
        <Chip size="small" color="error" label={overSeats(load.oversold)} />
      ) : null}
      {load.infants > 0 ? <Note>plus {infantsOnLaps(load.infants)}</Note> : null}
      {load.provisional ? (
        <Note>No aircraft yet: counted against the planned type&rsquo;s seats.</Note>
      ) : null}
      <Button size="small" component={RouterLink} to={`/flights/${flight.id}#passengers`}>
        Cabins and seat map
      </Button>
    </Stack>
  );
}
