import { useQuery } from "@tanstack/react-query";
import {
  Alert,
  Box,
  Button,
  Chip,
  Divider,
  LinearProgress,
  Paper,
  Skeleton,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tooltip,
  Typography,
  useTheme,
} from "@mui/material";
import { Link as RouterLink } from "react-router-dom";
import { BarChart } from "@mui/x-charts/BarChart";
import {
  CABIN_CLASS_LABELS,
  type CrewSummary,
  type Dashboard,
  type LoadByDate,
  type PassengerSummary,
} from "@airsoko/contracts";
import { formatLocalDate } from "@airsoko/domain";
import { ApiRequestError, apiRequest } from "../api/client.ts";
import { useAuth } from "../auth/AuthContext.tsx";
import { infantsOnLaps } from "../components/flight/FlightLoad.tsx";
import { grouped, percent } from "../format.ts";

/**
 * The operational overview for today.
 *
 * Every figure is derived from the flights, the roster and the bookings --
 * nothing about the operation is stored twice, so there is no path by which this
 * page and the flight list can disagree.
 */

/**
 * Series colours for the movements chart.
 *
 * Validated with the palette checker rather than chosen by eye -- the first
 * pair tried (blue against violet) came back at a colour-difference of 0.4 for
 * deuteranopia, which is to say identical. This pair clears every check in both
 * themes: separation 22+ under all three CVD simulations, and inside each
 * theme's lightness band against its own surface.
 *
 * They are deliberately not the status colours. Green, amber and red mean
 * something operational in this product and are never spent on a series.
 */
const SERIES = {
  light: { departures: "#0f6ea8", arrivals: "#c07a10" },
  dark: { departures: "#3f95cc", arrivals: "#bf8722" },
} as const;

/**
 * The two parts of each day's seats on the trend chart, and the ink of the
 * figure written on the first. Only "sold" is a series: the grey is the seats
 * that were not, context rather than a second measure, so it is kept quiet. The
 * pair passed the palette checker's CVD separation and 3:1 contrast on both
 * surfaces.
 */
const TREND = {
  light: { sold: "#0f5f8f", unsold: "#8494a1", label: "#ffffff" },
  dark: { sold: "#3d9ad1", unsold: "#5a6b78", label: "#0c1319" },
} as const;

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** "2026-12-25" as "25 Dec": read from the date itself, so no zone can move it. */
function dayLabel(date: string): string {
  const [, month, day] = date.split("-").map(Number) as [number, number, number];
  return `${day} ${MONTHS[month - 1]}`;
}

function StatTile({
  label,
  value,
  unit,
  detail,
  tone = "default",
  hint,
}: {
  label: string;
  value: string | number;
  unit?: string;
  detail?: string;
  tone?: "default" | "good" | "warning" | "critical";
  hint?: string;
}) {
  const colour =
    tone === "good"
      ? "success.main"
      : tone === "warning"
        ? "warning.main"
        : tone === "critical"
          ? "error.main"
          : "text.primary";

  const tile = (
    <Paper variant="outlined" sx={{ p: 2, height: "100%", minWidth: 0 }}>
      <Typography
        variant="overline"
        sx={{ color: "text.secondary", display: "block", lineHeight: 1.4 }}
      >
        {label}
      </Typography>
      <Stack direction="row" spacing={0.75} sx={{ alignItems: "baseline", mt: 0.5 }}>
        <Typography
          sx={{ fontSize: "1.9rem", fontWeight: 650, lineHeight: 1.05, color: colour }}
        >
          {value}
        </Typography>
        {unit ? (
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {unit}
          </Typography>
        ) : null}
      </Stack>
      {detail ? (
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          {detail}
        </Typography>
      ) : null}
    </Paper>
  );

  return hint ? (
    <Tooltip title={hint}>
      <Box sx={{ height: "100%" }}>{tile}</Box>
    </Tooltip>
  ) : (
    tile
  );
}

/**
 * Seats sold on each service date against the seats there were, past days and
 * days still selling alike.
 */
function LoadTrend({
  trend,
  date,
  hubTimeZone,
}: {
  trend: readonly LoadByDate[];
  date: string;
  hubTimeZone: string;
}) {
  const theme = useTheme();
  const colours = theme.palette.mode === "dark" ? TREND.dark : TREND.light;
  // "Today" only when the dashboard's day is the hub's day now.
  const isToday = date === formatLocalDate(new Date().toISOString(), hubTimeZone);
  const labels = trend.map((day) =>
    isToday && day.date === date ? `${dayLabel(day.date)} · today` : dayLabel(day.date),
  );
  const described = trend
    .map(
      (day) =>
        `${dayLabel(day.date)} ${day.loadFactor === null ? "no seats" : percent(day.loadFactor)}`,
    )
    .join(", ");

  return (
    <Paper variant="outlined" sx={{ p: 2.5, minWidth: 0 }}>
      <Typography variant="subtitle2">Seats sold by service date</Typography>
      <Typography variant="caption" sx={{ color: "text.secondary" }}>
        Operating passenger flights. Past days are what flew; the days ahead are still selling.
      </Typography>
      <Box role="img" aria-label={`Seats sold by service date: ${described}`} sx={{ mt: 1 }}>
        <BarChart
          height={300}
          xAxis={[{ data: labels, scaleType: "band" }]}
          yAxis={[
            {
              label: "Seats",
              width: "auto",
              valueFormatter: (value: number) => grouped(value),
            },
          ]}
          series={[
            {
              data: trend.map((day) => day.sold),
              label: "Seats sold",
              stack: "seats",
              color: colours.sold,
              valueFormatter: (value, { dataIndex }) =>
                value === null
                  ? "—"
                  : `${grouped(value)} (${percent(trend[dataIndex]?.loadFactor ?? null)})`,
              barLabel: ({ dataIndex }, { bar }) => {
                const day = trend[dataIndex];
                // Only where the figure fits inside the bar.
                if (!day || day.capacity === 0 || bar.height < 18 || bar.width < 32) {
                  return null;
                }
                return percent(day.loadFactor);
              },
            },
            {
              data: trend.map((day) => Math.max(0, day.capacity - day.sold)),
              label: "Unsold seats",
              stack: "seats",
              color: colours.unsold,
              valueFormatter: (value) => (value === null ? "—" : grouped(value)),
            },
          ]}
          margin={{ left: 8, right: 8, top: 8, bottom: 8 }}
          borderRadius={4}
          sx={{
            // A gap in the surface colour, so the two parts read apart.
            "& .MuiBarChart-element": {
              stroke: theme.palette.background.paper,
              strokeWidth: 2,
            },
            "& .MuiBarChart-label": { fill: colours.label, fontWeight: 600 },
          }}
        />
      </Box>
    </Paper>
  );
}

/** Links on the panel: the first few oversold flights, and how many more. */
const OVERSOLD_LINKED = 5;

/** The day's passengers, and how full the day's flights are. */
function PassengersPanel({ passengers, date }: { passengers: PassengerSummary; date: string }) {
  const { total, oversoldFlights, provisionalFlights } = passengers;
  const figures: [string, number, string][] = [
    [
      "Expected",
      total.sold,
      total.infants > 0
        ? `plus ${infantsOnLaps(total.infants)}`
        : `on ${grouped(passengers.flights)} flight${passengers.flights === 1 ? "" : "s"}`,
    ],
    [
      "Checked in",
      total.checkedIn,
      total.sold > 0
        ? `${percent(total.checkedIn / total.sold)} of expected`
        : "nobody expected",
    ],
    ["Bookings", passengers.bookings, "on the day's flights"],
    ["Standby", total.standby, "holding no seat"],
  ];

  return (
    <Paper variant="outlined" sx={{ p: 2.5, minWidth: 0 }} data-testid="dashboard-passengers">
      <Stack
        direction="row"
        spacing={1}
        sx={{ alignItems: "center", justifyContent: "space-between", mb: 1.5 }}
      >
        <Typography variant="subtitle2">Passengers</Typography>
        <Button size="small" component={RouterLink} to={`/flights?date=${date}`}>
          Flight board
        </Button>
      </Stack>
      <Box sx={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 1.5 }}>
        {figures.map(([label, value, detail]) => (
          <Box key={label}>
            <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
              {label}
            </Typography>
            <Typography sx={{ fontSize: "1.4rem", fontWeight: 650, lineHeight: 1.2 }}>
              {grouped(value)}
            </Typography>
            <Typography variant="caption" sx={{ color: "text.secondary" }}>
              {detail}
            </Typography>
          </Box>
        ))}
      </Box>

      <Divider sx={{ my: 1.5 }} />

      <Stack
        direction="row"
        spacing={1}
        sx={{ alignItems: "baseline", justifyContent: "space-between" }}
      >
        <Typography variant="subtitle2">Load factor {percent(total.loadFactor)}</Typography>
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          {grouped(total.sold)} of {grouped(total.capacity)} seats
        </Typography>
      </Stack>
      <Stack spacing={0.75} sx={{ mt: 1 }}>
        {passengers.cabins.map((cabin) => (
          <Box key={cabin.cabinClass}>
            <Stack
              direction="row"
              spacing={1}
              sx={{ alignItems: "baseline", justifyContent: "space-between" }}
            >
              <Typography variant="body2">
                {CABIN_CLASS_LABELS[cabin.cabinClass]} · {percent(cabin.loadFactor)}
              </Typography>
              <Typography variant="caption" sx={{ color: "text.secondary" }}>
                {grouped(cabin.sold)} of {grouped(cabin.capacity)}
              </Typography>
            </Stack>
            <LinearProgress
              aria-hidden
              variant="determinate"
              value={Math.min(100, (cabin.loadFactor ?? 0) * 100)}
              sx={{ height: 4, borderRadius: 2, mt: 0.25 }}
            />
          </Box>
        ))}
      </Stack>

      <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: "wrap", mt: 1.5 }}>
        {oversoldFlights.length === 0 ? (
          <Chip size="small" color="success" variant="outlined" label="No flight oversold" />
        ) : (
          oversoldFlights
            .slice(0, OVERSOLD_LINKED)
            .map((flight) => (
              <Chip
                key={flight.flightId}
                size="small"
                color="error"
                component={RouterLink}
                to={`/flights/${flight.flightId}#passengers`}
                clickable
                label={`${flight.flightNumber} +${grouped(flight.oversold)}`}
              />
            ))
        )}
        {oversoldFlights.length > OVERSOLD_LINKED ? (
          <Chip
            size="small"
            variant="outlined"
            color="error"
            label={`+${grouped(oversoldFlights.length - OVERSOLD_LINKED)} more`}
          />
        ) : null}
        {provisionalFlights > 0 ? (
          <Tooltip title="These flights have no aircraft yet, so they count their planned type's seats.">
            <Chip
              size="small"
              variant="outlined"
              label={`${grouped(provisionalFlights)} on planned seats`}
            />
          </Tooltip>
        ) : null}
      </Stack>
    </Paper>
  );
}

/**
 * The day's crew, as a scheduler reads it at a glance: who is flying, who is
 * away, and what is still open. "Short" counts only flights with an airframe
 * -- a flight without one has no complement yet, which is a different problem
 * with a different owner, and is counted on its own.
 */
function CrewPanel({
  crew,
  date,
  canOpen,
}: {
  crew: CrewSummary;
  date: string;
  canOpen: boolean;
}) {
  const figures: [string, number, string][] = [
    ["Rostered today", crew.rostered, `of ${crew.total} on the books`],
    ["On duty now", crew.onDuty, "between report and release"],
    ["Away now", crew.unavailable, "leave, sickness, training"],
  ];
  return (
    <Paper variant="outlined" sx={{ p: 2.5, height: "100%" }} data-testid="dashboard-crew">
      <Stack
        direction="row"
        spacing={1}
        sx={{ alignItems: "center", justifyContent: "space-between", mb: 1.5 }}
      >
        <Typography variant="subtitle2">Crew</Typography>
        {canOpen ? (
          <Button size="small" component={RouterLink} to={`/crew?view=board&date=${date}`}>
            Assignment board
          </Button>
        ) : null}
      </Stack>
      <Stack direction="row" spacing={2.5} useFlexGap sx={{ flexWrap: "wrap" }}>
        {figures.map(([label, value, detail]) => (
          <Box key={label} sx={{ minWidth: 90 }}>
            <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
              {label}
            </Typography>
            <Typography sx={{ fontSize: "1.4rem", fontWeight: 650, lineHeight: 1.2 }}>
              {value}
            </Typography>
            <Typography variant="caption" sx={{ color: "text.secondary" }}>
              {detail}
            </Typography>
          </Box>
        ))}
      </Stack>
      <Divider sx={{ my: 1.5 }} />
      <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: "wrap" }}>
        {crew.flightsShortOfCrew > 0 ? (
          <Chip
            size="small"
            color="error"
            label={`${crew.flightsShortOfCrew} short · ${crew.openPositions} ${crew.openPositions === 1 ? "position" : "positions"} open`}
            {...(canOpen
              ? {
                  component: RouterLink,
                  to: `/crew?view=board&date=${date}&shortOnly=1`,
                  clickable: true,
                }
              : {})}
          />
        ) : (
          <Chip
            size="small"
            color="success"
            variant="outlined"
            label="Every complement filled"
          />
        )}
        {crew.overDutyLimit > 0 ? (
          <Chip
            size="small"
            color="error"
            label={`${crew.overDutyLimit} over the duty limit`}
          />
        ) : null}
        {crew.approachingDutyLimit > 0 ? (
          <Chip
            size="small"
            color="warning"
            variant="outlined"
            label={`${crew.approachingDutyLimit} near the duty limit`}
          />
        ) : null}
        {crew.flightsWithoutComplement > 0 ? (
          <Tooltip title="How many crew a flight needs follows the aircraft flying it, so these have nothing to fill until one is assigned.">
            <Chip
              size="small"
              variant="outlined"
              label={`${crew.flightsWithoutComplement} awaiting an aircraft`}
            />
          </Tooltip>
        ) : null}
      </Stack>
    </Paper>
  );
}

const STATUS_LABELS: readonly (readonly [keyof Dashboard["flights"], string])[] = [
  ["scheduled", "Scheduled"],
  ["checkInOpen", "Check-in open"],
  ["boarding", "Boarding"],
  ["gateClosed", "Gate closed"],
  ["taxiOut", "Taxiing out"],
  ["airborne", "Airborne"],
  ["taxiIn", "Taxiing in"],
  ["arrived", "Arrived"],
  ["diverted", "Diverted"],
  ["cancelled", "Cancelled"],
];

export function DashboardPage() {
  const theme = useTheme();
  const { can } = useAuth();
  const palette = theme.palette.mode === "dark" ? SERIES.dark : SERIES.light;

  const dashboard = useQuery({
    queryKey: ["dashboard"],
    queryFn: () => apiRequest<Dashboard>("/api/analytics/dashboard"),
    // The operation moves; so should the numbers.
    refetchInterval: 60_000,
  });

  if (dashboard.isError) {
    return (
      <Box sx={{ p: 3 }}>
        <Alert severity="error">
          {dashboard.error instanceof ApiRequestError
            ? dashboard.error.message
            : "Could not load the operational overview."}
        </Alert>
      </Box>
    );
  }

  const data = dashboard.data;
  const flights = data?.flights;
  const fleet = data?.fleet;

  const otp = flights ? Math.round(flights.onTimePerformance * 100) : 0;
  const inTheAir = flights ? flights.airborne + flights.taxiOut + flights.taxiIn : 0;

  return (
    <Box sx={{ p: 3 }}>
      <Stack
        direction="row"
        spacing={2}
        sx={{ alignItems: "flex-end", justifyContent: "space-between", mb: 2 }}
      >
        <Box>
          <Typography variant="h1">Dashboard</Typography>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {data
              ? `Operating day ${data.date}, set by ${data.hubIataCode} (${data.hubTimeZone}).`
              : "Today's operation."}
          </Typography>
        </Box>
        {dashboard.isFetching ? (
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            Refreshing…
          </Typography>
        ) : null}
      </Stack>

      {dashboard.isLoading || !flights || !fleet || !data ? (
        <Box
          sx={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))",
            gap: 2,
          }}
        >
          {Array.from({ length: 6 }, (_, index) => (
            <Skeleton key={index} variant="rounded" height={104} />
          ))}
        </Box>
      ) : (
        <Stack spacing={2}>
          {/* Anything needing a controller comes first, above the metrics. */}
          {flights.withoutAircraft > 0 || flights.cancelled > 0 ? (
            <Alert
              severity={flights.withoutAircraft > 0 ? "warning" : "info"}
              action={
                flights.withoutAircraft > 0 ? (
                  <Button size="small" component={RouterLink} to="/flights?unassignedOnly=1">
                    Solve them
                  </Button>
                ) : null
              }
            >
              {flights.withoutAircraft > 0 ? (
                <>
                  <strong>
                    {flights.withoutAircraft} flight{flights.withoutAircraft === 1 ? "" : "s"}{" "}
                    today without an aircraft.
                  </strong>{" "}
                  No airframe of the required type was free at the origin. Each one needs an
                  airframe allocating before it can operate.
                </>
              ) : (
                <>
                  {flights.cancelled} flight{flights.cancelled === 1 ? "" : "s"} cancelled
                  today.
                </>
              )}
            </Alert>
          ) : null}

          <Box
            sx={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))",
              gap: 2,
            }}
          >
            <StatTile
              label="Flights today"
              value={flights.total}
              detail={`${flights.arrived} arrived · ${flights.cancelled} cancelled`}
            />
            <StatTile
              label="In the air now"
              value={inTheAir}
              detail={`${flights.airborne} airborne · ${flights.taxiOut + flights.taxiIn} taxiing`}
            />
            <StatTile
              label="On-time performance"
              value={otp}
              unit="%"
              tone={otp >= 80 ? "good" : otp >= 65 ? "warning" : "critical"}
              detail={`${flights.delayed} delayed`}
              hint="Share of non-cancelled flights whose estimated departure is not more than 15 minutes after schedule."
            />
            <StatTile
              label="Average delay"
              value={flights.averageDelayMinutes}
              unit="min"
              tone={flights.averageDelayMinutes >= 45 ? "warning" : "default"}
              detail="across delayed flights only"
              hint="Averaged over delayed flights, not the whole day — including the on-time ones would hide it."
            />
            <StatTile
              label="Without an aircraft"
              value={flights.withoutAircraft}
              tone={flights.withoutAircraft > 0 ? "warning" : "good"}
              detail={flights.withoutAircraft > 0 ? "needs a controller" : "fully covered"}
            />
            <StatTile
              label="Fleet utilisation"
              value={fleet.sectorsPerAvailableAircraft}
              unit="sectors/tail"
              detail={`${fleet.sectorsToday} sectors flown today`}
            />
          </Box>

          <Box
            sx={{
              display: "grid",
              gridTemplateColumns: { xs: "1fr", lg: "2fr 1fr" },
              gap: 2,
              alignItems: "stretch",
            }}
          >
            <Paper variant="outlined" sx={{ p: 2.5, minWidth: 0 }}>
              <Typography variant="subtitle2">Movements through the day</Typography>
              <Typography variant="caption" sx={{ color: "text.secondary" }}>
                Departures and arrivals at {data.hubIataCode}, by hour, in station local time.
              </Typography>
              <Box sx={{ mt: 1, overflowX: "auto" }}>
                <BarChart
                  height={260}
                  xAxis={[
                    {
                      data: data.movements.map((m) => `${String(m.hour).padStart(2, "0")}`),
                      scaleType: "band",
                      label: "Hour (local)",
                    },
                  ]}
                  yAxis={[{ label: "Flights" }]}
                  series={[
                    {
                      data: data.movements.map((m) => m.departures),
                      label: "Departures",
                      color: palette.departures,
                    },
                    {
                      data: data.movements.map((m) => m.arrivals),
                      label: "Arrivals",
                      color: palette.arrivals,
                    },
                  ]}
                  margin={{ left: 8, right: 8, top: 8, bottom: 8 }}
                  borderRadius={4}
                />
              </Box>
            </Paper>

            <Paper variant="outlined" sx={{ p: 2.5, minWidth: 0 }}>
              <Typography variant="subtitle2" gutterBottom>
                Flights by status
              </Typography>
              <Stack spacing={0.75} sx={{ mt: 1.5 }}>
                {STATUS_LABELS.map(([key, label]) => {
                  const count = flights[key] as number;
                  if (count === 0) return null;
                  const share = flights.total === 0 ? 0 : (count / flights.total) * 100;
                  return (
                    <Box key={key}>
                      <Stack
                        direction="row"
                        sx={{ justifyContent: "space-between", alignItems: "baseline" }}
                      >
                        <Typography variant="body2">{label}</Typography>
                        <Typography variant="body2" sx={{ fontWeight: 600 }}>
                          {count}
                        </Typography>
                      </Stack>
                      <LinearProgress
                        variant="determinate"
                        value={share}
                        sx={{ height: 4, borderRadius: 2, mt: 0.25 }}
                        color={
                          key === "cancelled"
                            ? "error"
                            : key === "diverted"
                              ? "warning"
                              : "primary"
                        }
                      />
                    </Box>
                  );
                })}
              </Stack>

              <Divider sx={{ my: 2 }} />

              <Typography variant="subtitle2" gutterBottom>
                Fleet
              </Typography>
              <Stack
                direction="row"
                spacing={1}
                sx={{ flexWrap: "wrap", gap: 0.75, rowGap: 0.75 }}
              >
                <Chip size="small" label={`${fleet.total} tails`} />
                <Chip size="small" color="primary" label={`${fleet.airborne} airborne`} />
                {fleet.turnaround > 0 ? (
                  <Chip
                    size="small"
                    color="warning"
                    variant="outlined"
                    label={`${fleet.turnaround} turnaround`}
                  />
                ) : null}
                <Chip size="small" variant="outlined" label={`${fleet.onGround} on ground`} />
                {fleet.maintenance > 0 ? (
                  <Chip
                    size="small"
                    color="warning"
                    label={`${fleet.maintenance} maintenance`}
                  />
                ) : null}
                {fleet.stored > 0 ? (
                  <Chip size="small" variant="outlined" label={`${fleet.stored} stored`} />
                ) : null}
                {fleet.outOfService > 0 ? (
                  <Chip
                    size="small"
                    color="error"
                    label={`${fleet.outOfService} out of service`}
                  />
                ) : null}
                {fleet.maintenanceDue > 0 ? (
                  <Chip
                    size="small"
                    color="warning"
                    variant="outlined"
                    component={RouterLink}
                    to="/fleet?maintenanceDue=1"
                    clickable
                    label={`${fleet.maintenanceDue} check due`}
                  />
                ) : null}
              </Stack>
            </Paper>
          </Box>

          <Box
            sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", lg: "2fr 1fr" }, gap: 2 }}
          >
            <LoadTrend
              trend={data.passengers.trend}
              date={data.date}
              hubTimeZone={data.hubTimeZone}
            />
            <PassengersPanel passengers={data.passengers} date={data.date} />
          </Box>

          <Box
            sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", lg: "2fr 1fr" }, gap: 2 }}
          >
            <Paper variant="outlined" sx={{ minWidth: 0 }}>
              <Box sx={{ p: 2.5, pb: 1 }}>
                <Typography variant="subtitle2">Busiest routes</Typography>
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                  Last seven days.
                </Typography>
              </Box>
              <TableContainer sx={{ overflowX: "auto" }}>
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>Route</TableCell>
                      <TableCell align="right">Flights</TableCell>
                      <TableCell align="right">Delayed</TableCell>
                      <TableCell align="right">Distance</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {data.routes.map((route) => (
                      <TableRow key={`${route.origin}-${route.destination}`} hover>
                        <TableCell>
                          <Typography variant="overline">
                            {route.origin} → {route.destination}
                          </Typography>
                        </TableCell>
                        <TableCell align="right">{route.flights}</TableCell>
                        <TableCell align="right">
                          {route.delayed > 0 ? (
                            <Typography variant="body2" sx={{ color: "warning.main" }}>
                              {route.delayed}
                            </Typography>
                          ) : (
                            "—"
                          )}
                        </TableCell>
                        <TableCell align="right">{grouped(route.distanceNm)} nm</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            </Paper>

            <CrewPanel crew={data.crew} date={data.date} canOpen={can("crew:read")} />
          </Box>
        </Stack>
      )}
    </Box>
  );
}
