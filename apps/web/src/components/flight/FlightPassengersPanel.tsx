import { useState } from "react";
import {
  Box,
  Button,
  Chip,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tooltip,
  Typography,
} from "@mui/material";
import {
  CABIN_CLASS_LABELS,
  type FlightDetail,
  type InventoryFigures,
} from "@airsoko/contracts";
import { takesBookings } from "@airsoko/domain";
import { grouped, percent } from "../../format.ts";
import { infantsOnLaps, LoadBar } from "./FlightLoad.tsx";
import { FlightSeatMap } from "./FlightSeatMap.tsx";

/**
 * Who is booked on the flight, cabin by cabin, and where they sit.
 *
 * Every figure is the inventory kernel's (decisions 50 and 53), the same one the
 * capacity rules read when the aircraft changes, so this panel cannot disagree
 * with a refusal. It counts people without naming any of them: names are a
 * booking's, and this page is a flight's.
 */

const COLUMNS: readonly { label: string; hint?: string }[] = [
  { label: "Capacity" },
  {
    label: "Sold",
    hint: "Held, confirmed and checked-in passengers. Lap infants and standby are not counted.",
  },
  { label: "Available", hint: "What can still be sold." },
  {
    label: "Blocked",
    hint: "Seats off sale: blocked by hand, unserviceable, or held back by policy for operational moves.",
  },
  { label: "Checked in", hint: "Of the sold, how many have checked in." },
  { label: "Standby", hint: "Listed for the flight without a seat." },
  { label: "Load" },
];

/** Eight columns have to fit the flight page's wide column: about 530 px at 1200. */
const TABLE_SX = {
  "& .MuiTableCell-root": { px: 0.5 },
  "& .MuiTableCell-root:first-of-type": { pl: 0 },
  "& .MuiTableCell-root:last-of-type": { pr: 0 },
  "& .MuiTableCell-head": {
    fontSize: "0.72rem",
    lineHeight: 1.3,
    color: "text.secondary",
    verticalAlign: "bottom",
  },
} as const;

function FiguresRow({
  label,
  figures,
  total = false,
}: {
  label: string;
  figures: InventoryFigures;
  total?: boolean;
}) {
  const sold = grouped(figures.sold);
  return (
    <TableRow sx={total ? { "& .MuiTableCell-root": { fontWeight: 700 } } : {}}>
      <TableCell component="th" scope="row">
        {label}
      </TableCell>
      <TableCell align="right">{grouped(figures.capacity)}</TableCell>
      <TableCell align="right">
        {figures.oversold > 0 ? (
          <Box component="span" sx={{ color: "error.main", fontWeight: 700 }}>
            {sold}{" "}
            <Box component="span" sx={{ whiteSpace: "nowrap" }}>
              +{grouped(figures.oversold)}
            </Box>
          </Box>
        ) : (
          sold
        )}
      </TableCell>
      <TableCell align="right">{grouped(figures.available)}</TableCell>
      <TableCell align="right">{grouped(figures.blocked)}</TableCell>
      <TableCell align="right">{grouped(figures.checkedIn)}</TableCell>
      <TableCell align="right">{grouped(figures.standby)}</TableCell>
      <TableCell align="right">
        {percent(figures.loadFactor)}
        <LoadBar load={figures} height={3} />
      </TableCell>
    </TableRow>
  );
}

function Caption({ children }: { children: React.ReactNode }) {
  return (
    <Typography variant="caption" component="p" sx={{ color: "text.secondary" }}>
      {children}
    </Typography>
  );
}

export function FlightPassengersPanel({ flight }: { flight: FlightDetail }) {
  const [mapOpen, setMapOpen] = useState(false);
  const selling = takesBookings(flight.flightType);
  const { cabins, total, provisional } = flight.inventory;

  return (
    <Paper
      variant="outlined"
      id="passengers"
      data-testid="flight-passengers-panel"
      // The app bar is fixed, so a jump to this panel has to stop below it.
      sx={{ p: 2, scrollMarginTop: "68px" }}
    >
      <Stack
        direction="row"
        spacing={1}
        sx={{ alignItems: "center", justifyContent: "space-between", mb: 1 }}
      >
        <Typography variant="subtitle2">Passengers</Typography>
        {!selling ? null : total.oversold > 0 ? (
          <Chip size="small" color="error" label={`Oversold by ${grouped(total.oversold)}`} />
        ) : (
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            Load {percent(total.loadFactor)}
          </Typography>
        )}
      </Stack>

      {!selling ? (
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          Positioning, cargo and ferry flights carry no passengers.
        </Typography>
      ) : (
        <Stack spacing={1.5}>
          <TableContainer sx={{ overflowX: "auto" }}>
            <Table size="small" aria-label="Seats by cabin" sx={TABLE_SX}>
              <TableHead>
                <TableRow>
                  <TableCell>Cabin</TableCell>
                  {COLUMNS.map((column) => (
                    <TableCell key={column.label} align="right">
                      {column.hint ? (
                        <Tooltip title={column.hint} describeChild>
                          <span tabIndex={0}>{column.label}</span>
                        </Tooltip>
                      ) : (
                        column.label
                      )}
                    </TableCell>
                  ))}
                </TableRow>
              </TableHead>
              <TableBody>
                {cabins.map((cabin) => (
                  <FiguresRow
                    key={cabin.cabinClass}
                    label={CABIN_CLASS_LABELS[cabin.cabinClass]}
                    figures={cabin}
                  />
                ))}
                <FiguresRow label="Total" figures={total} total />
              </TableBody>
            </Table>
          </TableContainer>

          <Box>
            {provisional ? (
              <Caption>
                No aircraft assigned. Counted against the planned type, {flight.plannedTypeCode}
                , whose seats may differ from the aircraft that flies.
              </Caption>
            ) : null}
            {!provisional && total.capacity === 0 ? (
              <Caption>No aircraft or planned type to sell seats against.</Caption>
            ) : null}
            {total.infants > 0 ? (
              <Caption>{infantsOnLaps(total.infants)}, not counted as sold.</Caption>
            ) : null}
            <Caption>The capacity rules read these figures on every aircraft change.</Caption>
          </Box>

          {flight.aircraft ? (
            <>
              <Button
                size="small"
                variant="outlined"
                aria-expanded={mapOpen}
                onClick={() => setMapOpen((open) => !open)}
                sx={{ alignSelf: "flex-start" }}
              >
                {mapOpen ? "Hide seat map" : "Show seat map"}
              </Button>
              {/* Mounted only while open, so the map is fetched when asked for. */}
              {mapOpen ? <FlightSeatMap flightId={flight.id} /> : null}
            </>
          ) : (
            <Caption>The seat map appears once an aircraft is assigned.</Caption>
          )}
        </Stack>
      )}
    </Paper>
  );
}
