import { Fragment } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Box, Skeleton, Stack, Typography } from "@mui/material";
import { alpha, type Theme } from "@mui/material/styles";
import {
  CABIN_CLASS_LABELS,
  COUPON_STATUS_LABELS,
  SEAT_STATUS_LABELS,
  UNPLACED_REASONS,
  type FlightSeatMap as SeatMapResponse,
  type SeatMap,
  type SeatMapSeat,
  type UnplacedReason,
} from "@airsoko/contracts";
import { seatMapCabins, type SeatMapCabin } from "@airsoko/domain";
import { ApiRequestError, apiRequest } from "../../api/client.ts";
import { grouped } from "../../format.ts";

/**
 * One flight's seats, as the aircraft lays them out, nose at the top.
 *
 * It names no passenger: the seat map is read with the flight, and who is in a
 * seat is a booking question (decision 53). Every state is a glyph or a pattern
 * as well as a colour, and every seat says what it is when pointed at or read
 * aloud.
 */

/**
 * The words for a seat's status. A seat nobody holds is "empty" here, because
 * the panel above says how many are available to sell, and that is fewer: a sold
 * passenger with no seat number yet will take one of these.
 */
const STATUS_WORDS = { ...SEAT_STATUS_LABELS, available: "Empty" } as const;

/** What a seat looks like: its status, or, when occupied, the passenger's. */
type SeatKind = "available" | "checked_in" | "confirmed" | "held" | "blocked" | "unserviceable";

const GLYPHS: Readonly<Record<SeatKind, string>> = {
  available: "",
  checked_in: "✓",
  confirmed: "•",
  held: "◦",
  blocked: "×",
  unserviceable: "!",
};

const REASON_WORDS: Readonly<Record<UnplacedReason, string>> = {
  missing: "not on this aircraft",
  cabin_changed: "in another cabin here",
  taken: "taken by another passenger",
  unserviceable: "unserviceable",
};

/** Seat numbers named for each reason before the rest are only counted. */
const SEATS_LISTED = 12;

const SEAT_SIZE = 22;
const AISLE_WIDTH = 14;
/** Row numbers on one side and "Exit" on the other, equal so the aisle stays central. */
const MARGIN_WIDTH = 28;

function seatKind(seat: SeatMapSeat): SeatKind {
  if (seat.status !== "occupied") return seat.status;
  // Only a held, confirmed or checked-in coupon holds a seat.
  const status = seat.occupant?.couponStatus;
  return status === "checked_in" || status === "held" ? status : "confirmed";
}

/** "12A, Economy, window, occupied, checked in" */
function seatName(seat: SeatMapSeat): string {
  const parts = [seat.label, CABIN_CLASS_LABELS[seat.cabinClass]];
  if (seat.isWindow) parts.push("window");
  if (seat.isAisle) parts.push("aisle");
  if (seat.isExitRow) parts.push("exit row");

  if (seat.status === "blocked") {
    parts.push(`blocked: ${seat.block?.reason ?? "no reason recorded"}`);
  } else {
    parts.push(STATUS_WORDS[seat.status].toLowerCase());
  }
  if (seat.status === "occupied") {
    if (seat.occupant) {
      parts.push(COUPON_STATUS_LABELS[seat.occupant.couponStatus].toLowerCase());
    }
    // Somebody sitting on a broken seat is the thing to notice.
    if (!seat.isServiceable) parts.push("seat unserviceable");
  }
  return parts.join(", ");
}

function seatStyle(kind: SeatKind, broken: boolean) {
  return (theme: Theme) => {
    const primary = theme.palette.primary.main;
    // White on the light theme's blue, ink on the brighter blue of the dark one.
    const onPrimary =
      theme.palette.mode === "dark"
        ? theme.palette.background.default
        : theme.palette.primary.contrastText;
    const occupied = { backgroundColor: primary, borderColor: primary, color: onPrimary };
    const looks = {
      // Stronger than a divider, which all but vanishes on paper in both themes.
      available: {
        backgroundColor: theme.palette.background.paper,
        borderColor: alpha(theme.palette.text.secondary, 0.75),
      },
      checked_in: occupied,
      confirmed: occupied,
      held: {
        backgroundColor: alpha(primary, 0.45),
        borderColor: "transparent",
        color: theme.palette.text.primary,
      },
      blocked: {
        backgroundImage: `repeating-linear-gradient(45deg, ${theme.palette.text.secondary} 0 1px, transparent 1px 5px)`,
        borderColor: theme.palette.text.secondary,
        color: theme.palette.text.primary,
      },
      unserviceable: {
        backgroundColor: theme.palette.background.paper,
        borderColor: theme.palette.warning.main,
        borderWidth: 2,
        color: theme.palette.warning.main,
      },
    } satisfies Record<SeatKind, object>;

    return broken
      ? { ...looks[kind], borderColor: theme.palette.warning.main, borderWidth: 2 }
      : looks[kind];
  };
}

/** A seat, or its swatch in the legend. Named when it is a seat on the map. */
function SeatSwatch({
  kind,
  broken = false,
  name,
  glyph = broken ? "!" : GLYPHS[kind],
  size = SEAT_SIZE,
}: {
  kind: SeatKind;
  broken?: boolean;
  name?: string;
  glyph?: string;
  size?: number;
}) {
  return (
    <Box
      {...(name ? { role: "img", "aria-label": name, title: name } : { "aria-hidden": true })}
      sx={[
        {
          width: size,
          height: size,
          flex: "none",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          borderStyle: "solid",
          borderWidth: 1,
          borderRadius: "4px",
          fontSize: 13,
          fontWeight: 700,
          lineHeight: 1,
        },
        seatStyle(kind, broken),
      ]}
    >
      {glyph}
    </Box>
  );
}

/** One line of a cabin: a margin, the seats with the aisles between them, a margin. */
function SeatLine({
  cabin,
  lead,
  tail,
  cells,
}: {
  cabin: SeatMapCabin;
  lead: React.ReactNode;
  tail: React.ReactNode;
  cells: React.ReactNode[];
}) {
  return (
    // Centred, so cabins of different widths share one centre line and a
    // narrow-body's single aisle runs straight through them.
    <Box sx={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 0.5 }}>
      <Typography
        variant="caption"
        sx={{ width: MARGIN_WIDTH, textAlign: "right", color: "text.secondary" }}
      >
        {lead}
      </Typography>
      {cabin.columns.map((letter, index) => (
        <Fragment key={letter}>
          {cells[index]}
          {cabin.aisleAfter.includes(letter) ? (
            <Box sx={{ width: AISLE_WIDTH, flex: "none" }} />
          ) : null}
        </Fragment>
      ))}
      <Typography variant="caption" sx={{ width: MARGIN_WIDTH, color: "text.secondary" }}>
        {tail}
      </Typography>
    </Box>
  );
}

function Cabin({ cabin }: { cabin: SeatMapCabin }) {
  return (
    <Box>
      <Typography
        variant="caption"
        component="p"
        sx={{ fontWeight: 600, textAlign: "center", mb: 0.5 }}
      >
        {CABIN_CLASS_LABELS[cabin.cabinClass]} · {grouped(cabin.seatCount)} seats
      </Typography>
      <Stack spacing={0.5}>
        <SeatLine
          cabin={cabin}
          lead=""
          tail=""
          cells={cabin.columns.map((letter) => (
            <Typography
              variant="caption"
              sx={{ width: SEAT_SIZE, textAlign: "center", color: "text.secondary" }}
            >
              {letter}
            </Typography>
          ))}
        />
        {cabin.rows.map((row) => (
          <SeatLine
            key={row.row}
            cabin={cabin}
            lead={row.row}
            tail={row.isExitRow ? "Exit" : ""}
            cells={row.seats.map((seat) =>
              seat ? (
                <SeatSwatch
                  kind={seatKind(seat)}
                  broken={seat.status === "occupied" && !seat.isServiceable}
                  name={seatName(seat)}
                />
              ) : (
                <Box sx={{ width: SEAT_SIZE, flex: "none" }} />
              ),
            )}
          />
        ))}
      </Stack>
    </Box>
  );
}

function LegendEntry({
  kind,
  glyph,
  children,
}: {
  kind: SeatKind;
  glyph?: string;
  children: React.ReactNode;
}) {
  return (
    <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
      <SeatSwatch kind={kind} size={16} {...(glyph === undefined ? {} : { glyph })} />
      <Typography variant="caption">{children}</Typography>
    </Stack>
  );
}

/** What each look means and how many seats have it. */
function Legend({ seats }: { seats: readonly SeatMapSeat[] }) {
  const count = (status: SeatMapSeat["status"]) =>
    seats.filter((seat) => seat.status === status).length;
  const occupied = seats.filter((seat) => seat.status === "occupied");
  const checkedIn = occupied.filter((seat) => seatKind(seat) === "checked_in").length;
  const blocked = count("blocked");
  const unserviceable = count("unserviceable");

  // The glyphs on occupied seats, for those that are on the map.
  const keys = (["checked_in", "confirmed", "held"] as const)
    .filter((kind) => occupied.some((seat) => seatKind(seat) === kind))
    .map((kind) => `${GLYPHS[kind]} ${COUPON_STATUS_LABELS[kind].toLowerCase()}`);
  if (occupied.some((seat) => !seat.isServiceable)) keys.push("! seat unserviceable");

  return (
    <Box>
      <Stack direction="row" useFlexGap sx={{ flexWrap: "wrap", columnGap: 2, rowGap: 0.5 }}>
        <LegendEntry kind="available">
          {STATUS_WORDS.available} {grouped(count("available"))}
        </LegendEntry>
        <LegendEntry kind="confirmed" glyph="">
          {STATUS_WORDS.occupied} {grouped(occupied.length)} ({grouped(checkedIn)} checked in)
        </LegendEntry>
        {blocked > 0 ? (
          <LegendEntry kind="blocked">
            {STATUS_WORDS.blocked} {grouped(blocked)}
          </LegendEntry>
        ) : null}
        {unserviceable > 0 ? (
          <LegendEntry kind="unserviceable">
            {STATUS_WORDS.unserviceable} {grouped(unserviceable)}
          </LegendEntry>
        ) : null}
      </Stack>
      {keys.length > 0 ? (
        <Typography variant="caption" component="p" sx={{ color: "text.secondary", mt: 0.5 }}>
          Occupied: {keys.join(" · ")}
        </Typography>
      ) : null}
    </Box>
  );
}

/** Passengers whose seat number this aircraft cannot give them, by why. */
function UnplacedAlert({ unplaced }: { unplaced: SeatMap["unplaced"] }) {
  const groups = UNPLACED_REASONS.flatMap((reason) => {
    const labels = unplaced
      .filter((passenger) => passenger.reason === reason)
      .map((passenger) => passenger.seatLabel);
    if (labels.length === 0) return [];
    const more = labels.length - SEATS_LISTED;
    const listed = labels.slice(0, SEATS_LISTED).join(", ");
    return `${listed}${more > 0 ? ` and ${grouped(more)} more` : ""} (${REASON_WORDS[reason]})`;
  });

  return (
    <Alert severity="warning">
      {unplaced.length === 1
        ? "1 passenger holds a seat this aircraft does not have for them"
        : `${grouped(unplaced.length)} passengers hold seats this aircraft does not have for them`}
      : {groups.join("; ")}
    </Alert>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return (
    <Typography variant="caption" component="p" sx={{ color: "text.secondary" }}>
      {children}
    </Typography>
  );
}

export function FlightSeatMap({ flightId }: { flightId: string }) {
  const query = useQuery({
    queryKey: ["flight", flightId, "seat-map"],
    queryFn: () => apiRequest<SeatMapResponse>(`/api/flights/${flightId}/seat-map`),
    refetchInterval: 60_000,
  });

  if (query.isError) {
    return (
      <Alert severity="error">
        {query.error instanceof ApiRequestError
          ? query.error.message
          : "The seat map could not be loaded."}
      </Alert>
    );
  }
  if (!query.data) return <Skeleton variant="rounded" height={240} />;

  const { aircraft, map, sold, seatNumbersHeld } = query.data;

  if (!aircraft || !map) {
    return (
      <Typography variant="body2" sx={{ color: "text.secondary" }}>
        The seat map appears once an aircraft is assigned.
        {seatNumbersHeld === 1
          ? " The one passenger who holds a seat number keeps it for it."
          : seatNumbersHeld > 1
            ? ` The ${grouped(seatNumbersHeld)} passengers who hold seat numbers keep them for it.`
            : ""}
      </Typography>
    );
  }

  const unseated = sold - seatNumbersHeld;
  // A block can also miss because a passenger already sits in its seat.
  const blocksOff = map.unplacedBlocks.filter((block) => block.reason !== "taken").length;
  const blocksUnder = map.unplacedBlocks.length - blocksOff;

  return (
    <Stack spacing={1.5}>
      <Legend seats={map.seats} />
      <Box
        role="region"
        tabIndex={0}
        aria-label={`Seat map of ${aircraft.registration}`}
        sx={{
          maxHeight: 560,
          overflow: "auto",
          border: 1,
          borderColor: "divider",
          borderRadius: 1,
          py: 1.5,
        }}
      >
        <Stack spacing={2} sx={{ width: "max-content", mx: "auto", px: 1 }}>
          {seatMapCabins(map.seats).map((cabin) => (
            <Cabin key={cabin.cabinClass} cabin={cabin} />
          ))}
        </Stack>
      </Box>
      {map.unplaced.length > 0 ? <UnplacedAlert unplaced={map.unplaced} /> : null}
      {unseated > 0 ? (
        <Note>
          {unseated === 1
            ? "1 sold passenger has no seat number yet."
            : `${grouped(unseated)} sold passengers have no seat number yet.`}
        </Note>
      ) : null}
      {blocksOff > 0 ? (
        <Note>
          {blocksOff === 1
            ? "1 blocked seat is not on this aircraft."
            : `${grouped(blocksOff)} blocked seats are not on this aircraft.`}
        </Note>
      ) : null}
      {blocksUnder > 0 ? (
        <Note>
          {blocksUnder === 1
            ? "1 blocked seat is occupied by a passenger."
            : `${grouped(blocksUnder)} blocked seats are occupied by passengers.`}
        </Note>
      ) : null}
    </Stack>
  );
}
