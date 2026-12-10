import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link as RouterLink, useSearchParams } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  Drawer,
  FormControlLabel,
  IconButton,
  Link,
  MenuItem,
  Paper,
  Skeleton,
  Stack,
  Switch,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tabs,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import {
  CREW_DUTY_STATUSES,
  CREW_DUTY_STATUS_LABELS,
  CREW_RANKS,
  CREW_RANK_LABELS,
  CREW_SECTIONS,
  CREW_SECTION_LABELS,
  crewSection,
  type CrewBoard,
  type CrewBoardFlight,
  type CrewList,
  type CrewSection,
} from "@airsoko/contracts";
import { ApiRequestError, apiRequest } from "../api/client.ts";
import { useAuth } from "../auth/AuthContext.tsx";
import { FlightStatusChip } from "../components/flight/FlightChips.tsx";
import { CrewProfileDrawer } from "../components/crew/CrewProfileDrawer.tsx";
import { FlightCrewPanel } from "../components/crew/FlightCrewPanel.tsx";
import { CrewStatusChip, clock, seatLabel, stamp } from "../components/crew/crewParts.tsx";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  TodayIcon,
} from "../components/icons.tsx";

/**
 * Crew: the people, and the flights they are rostered on.
 *
 * Two views over one set of facts. The crew room is the people -- who holds
 * what, who is away, whose checks are running out. The assignment board is
 * the flights of a day against the complement their airframes need, which is
 * where a scheduler works: find what is short, fill it, read why anyone the
 * rules refuse is refused.
 *
 * Nothing on either is stored as a status. Who is on duty, how long a duty
 * runs and what a flight needs are worked out from the flights each time the
 * page asks (decision 40), so a delay moves all three without anyone typing.
 */

function shiftDate(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function CrewPage() {
  const [params, setParams] = useSearchParams();
  const view = params.get("view") === "board" ? "board" : "room";
  const selected = params.get("selected");

  // One update per change, however many keys it touches: two calls in a row
  // would each start from the same URL, and the second would undo the first.
  function setParam(key: string, value: string, also: Record<string, string> = {}) {
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        for (const [name, entry] of Object.entries({ [key]: value, ...also })) {
          if (entry) next.set(name, entry);
          else next.delete(name);
        }
        return next;
      },
      { replace: true },
    );
  }

  return (
    <Box sx={{ p: 3 }}>
      <Box sx={{ mb: 2 }}>
        <Typography variant="h1">Crew</Typography>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          Who may fly what, when they are free to, and who is on each flight. Status, duty
          length and each flight&rsquo;s complement are worked out from the flights every time,
          never stored.
        </Typography>
      </Box>

      <Tabs
        value={view}
        onChange={(_event, next: string) => setParam("view", next === "room" ? "" : next)}
        sx={{ mb: 2, minHeight: 36 }}
      >
        <Tab label="Crew room" value="room" sx={{ minHeight: 36 }} />
        <Tab label="Assignment board" value="board" sx={{ minHeight: 36 }} />
      </Tabs>

      {view === "room" ? (
        <CrewRoom params={params} setParam={setParam} />
      ) : (
        <AssignmentBoard params={params} setParam={setParam} />
      )}

      <CrewProfileDrawer crewId={selected} onClose={() => setParam("selected", "")} />
    </Box>
  );
}

// --- The crew room ------------------------------------------------------------------

function CrewRoom({
  params,
  setParam,
}: {
  params: URLSearchParams;
  setParam: (key: string, value: string, also?: Record<string, string>) => void;
}) {
  const search = params.get("search") ?? "";
  const section = params.get("section") ?? "";
  const rank = params.get("rank") ?? "";
  const base = params.get("base") ?? "";
  const status = params.get("status") ?? "";
  const typeRating = params.get("typeRating") ?? "";

  const list = useQuery({
    queryKey: ["crew", "list", { search, section, rank, base, status, typeRating }],
    queryFn: () =>
      apiRequest<CrewList>("/api/crew", {
        query: {
          ...(search ? { search } : {}),
          ...(section ? { section } : {}),
          ...(rank ? { rank } : {}),
          ...(base ? { base } : {}),
          ...(status ? { status } : {}),
          ...(typeRating ? { typeRating } : {}),
        },
      }),
    refetchInterval: 60_000,
    placeholderData: (previous) => previous,
  });

  const ranks = section
    ? CREW_RANKS.filter((item) => crewSection(item) === (section as CrewSection))
    : CREW_RANKS;

  const counts = useMemo(() => {
    const items = list.data?.items ?? [];
    return {
      away: items.filter((item) =>
        ["leave", "sick", "training", "unavailable"].includes(item.status),
      ).length,
      onDuty: items.filter((item) => item.status === "on_duty").length,
      attention: items.filter((item) => item.qualificationsNeedingAttention > 0).length,
    };
  }, [list.data]);

  return (
    <>
      <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
        <Stack direction="row" spacing={2} useFlexGap sx={{ flexWrap: "wrap" }}>
          <TextField
            label="Search"
            placeholder="Name or employee number"
            value={search}
            onChange={(event) => setParam("search", event.target.value)}
            size="small"
            sx={{ minWidth: 220 }}
          />
          <TextField
            select
            label="Section"
            value={section}
            onChange={(event) => setParam("section", event.target.value, { rank: "" })}
            size="small"
            sx={{ minWidth: 140 }}
          >
            <MenuItem value="">All</MenuItem>
            {CREW_SECTIONS.map((item) => (
              <MenuItem key={item} value={item}>
                {CREW_SECTION_LABELS[item]}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            select
            label="Rank"
            value={rank}
            onChange={(event) => setParam("rank", event.target.value)}
            size="small"
            sx={{ minWidth: 170 }}
          >
            <MenuItem value="">All</MenuItem>
            {ranks.map((item) => (
              <MenuItem key={item} value={item}>
                {CREW_RANK_LABELS[item]}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            select
            label="Rating"
            value={typeRating}
            onChange={(event) => setParam("typeRating", event.target.value)}
            size="small"
            sx={{ minWidth: 120 }}
          >
            <MenuItem value="">Any</MenuItem>
            {(list.data?.typeRatings ?? []).map((item) => (
              <MenuItem key={item} value={item}>
                {item}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            select
            label="Base"
            value={base}
            onChange={(event) => setParam("base", event.target.value)}
            size="small"
            sx={{ minWidth: 110 }}
          >
            <MenuItem value="">All</MenuItem>
            {(list.data?.bases ?? []).map((item) => (
              <MenuItem key={item} value={item}>
                {item}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            select
            label="Status now"
            value={status}
            onChange={(event) => setParam("status", event.target.value)}
            size="small"
            sx={{ minWidth: 150 }}
          >
            <MenuItem value="">Any</MenuItem>
            {CREW_DUTY_STATUSES.map((item) => (
              <MenuItem key={item} value={item}>
                {CREW_DUTY_STATUS_LABELS[item]}
              </MenuItem>
            ))}
          </TextField>
        </Stack>
        {list.data ? (
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {list.data.total} {list.data.total === 1 ? "person" : "people"} · {counts.onDuty} on
            duty now · {counts.away} away · {counts.attention} with a check needing attention
          </Typography>
        ) : null}
      </Paper>

      {list.isError ? (
        <Alert severity="error" sx={{ mb: 2 }}>
          {list.error instanceof ApiRequestError
            ? list.error.message
            : "The crew room could not be loaded."}
        </Alert>
      ) : null}

      <Paper variant="outlined">
        <TableContainer>
          <Table size="small" aria-label="Crew">
            <TableHead>
              <TableRow>
                <TableCell>Name</TableCell>
                <TableCell>Rank</TableCell>
                <TableCell>Base</TableCell>
                <TableCell>Status now</TableCell>
                <TableCell>Ratings</TableCell>
                <TableCell>Checks</TableCell>
                <TableCell>Next sector (UTC)</TableCell>
                <TableCell align="right">Next 7 days</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {list.isLoading
                ? Array.from({ length: 8 }, (_, index) => (
                    <TableRow key={index}>
                      {Array.from({ length: 8 }, (__, cell) => (
                        <TableCell key={cell}>
                          <Skeleton variant="text" />
                        </TableCell>
                      ))}
                    </TableRow>
                  ))
                : null}
              {(list.data?.items ?? []).map((item) => (
                <TableRow
                  key={item.id}
                  hover
                  onClick={() => setParam("selected", item.id)}
                  sx={{ cursor: "pointer" }}
                  data-testid={`crew-row-${item.employeeId}`}
                >
                  <TableCell>
                    <Typography variant="body2">
                      {item.firstName} {item.lastName}
                    </Typography>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>
                      {item.employeeId}
                    </Typography>
                  </TableCell>
                  <TableCell>{CREW_RANK_LABELS[item.rank]}</TableCell>
                  <TableCell>
                    <Typography variant="overline">{item.base.iataCode}</Typography>
                  </TableCell>
                  <TableCell>
                    <CrewStatusChip status={item.status} until={item.statusUntil} />
                  </TableCell>
                  <TableCell>
                    <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: "wrap" }}>
                      {item.typeRatings.length === 0 ? (
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>
                          —
                        </Typography>
                      ) : (
                        item.typeRatings.map((rating) => (
                          <Tooltip
                            key={rating.typeRating}
                            title={
                              rating.valid
                                ? `Flies the ${rating.covers.join(", ")} until ${rating.expiresOn}`
                                : `Lapsed on ${rating.expiresOn}: cannot fly the ${rating.covers.join(", ")}`
                            }
                          >
                            <Chip
                              size="small"
                              label={rating.typeRating}
                              variant={rating.valid ? "outlined" : "filled"}
                              color={rating.valid ? "default" : "error"}
                            />
                          </Tooltip>
                        ))
                      )}
                    </Stack>
                  </TableCell>
                  <TableCell>
                    {item.qualificationsNeedingAttention > 0 ? (
                      <Chip
                        size="small"
                        color="warning"
                        label={`${item.qualificationsNeedingAttention} need attention`}
                      />
                    ) : (
                      <Typography variant="caption" sx={{ color: "text.secondary" }}>
                        In date
                      </Typography>
                    )}
                  </TableCell>
                  <TableCell>
                    {item.nextSector ? (
                      <>
                        <Typography variant="body2">
                          {item.nextSector.flightNumber} {item.nextSector.originIata}→
                          {item.nextSector.destinationIata}
                        </Typography>
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>
                          reports {stamp(item.nextSector.report)}
                        </Typography>
                      </>
                    ) : (
                      <Typography variant="caption" sx={{ color: "text.secondary" }}>
                        Nothing rostered
                      </Typography>
                    )}
                  </TableCell>
                  <TableCell align="right">{item.upcomingSectors}</TableCell>
                </TableRow>
              ))}
              {list.data && list.data.items.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={8}>
                    <Typography variant="body2" sx={{ color: "text.secondary", py: 2 }}>
                      Nobody matches these filters.
                    </Typography>
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        </TableContainer>
      </Paper>
    </>
  );
}

// --- The assignment board ---------------------------------------------------------------

function sectionCount(flight: CrewBoardFlight, section: CrewSection) {
  const lines = flight.complement.filter((line) => crewSection(line.position) === section);
  return {
    required: lines.reduce((sum, line) => sum + line.required, 0),
    held: lines.reduce((sum, line) => sum + Math.min(line.assigned, line.required), 0),
  };
}

function SectionCount({ flight, section }: { flight: CrewBoardFlight; section: CrewSection }) {
  if (!flight.aircraft) {
    return (
      <Typography variant="caption" sx={{ color: "text.secondary" }}>
        —
      </Typography>
    );
  }
  const { required, held } = sectionCount(flight, section);
  const short = flight.status !== "cancelled" && held < required;
  return (
    <Typography
      variant="body2"
      sx={{
        fontVariantNumeric: "tabular-nums",
        color: short ? "error.main" : "text.primary",
        fontWeight: short ? 600 : 400,
      }}
    >
      {held}/{required}
    </Typography>
  );
}

function AssignmentBoard({
  params,
  setParam,
}: {
  params: URLSearchParams;
  setParam: (key: string, value: string, also?: Record<string, string>) => void;
}) {
  const { can } = useAuth();
  const today = new Date().toISOString().slice(0, 10);
  const date = params.get("date") ?? today;
  const shortOnly = params.get("shortOnly") === "1";
  const search = params.get("q") ?? "";
  const managing = params.get("flight");

  const board = useQuery({
    queryKey: ["crew", "board", date],
    queryFn: () => apiRequest<CrewBoard>("/api/crew/board", { query: { date } }),
    refetchInterval: 60_000,
    placeholderData: (previous) => previous,
  });

  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (board.data?.items ?? []).filter(
      (item) =>
        (!shortOnly || item.openPositions > 0) &&
        (!needle ||
          `${item.flightNumber} ${item.originIata}-${item.destinationIata} ${item.aircraft?.registration ?? ""}`
            .toLowerCase()
            .includes(needle)),
    );
  }, [board.data, shortOnly, search]);

  const managed = board.data?.items.find((item) => item.flightId === managing) ?? null;
  const totals = board.data?.totals;

  return (
    <>
      <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
        <Stack
          direction={{ xs: "column", lg: "row" }}
          spacing={2}
          sx={{ alignItems: { lg: "center" } }}
        >
          <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
            <IconButton
              size="small"
              aria-label="Previous day"
              onClick={() => setParam("date", shiftDate(date, -1))}
            >
              <ChevronLeftIcon fontSize="small" />
            </IconButton>
            <TextField
              type="date"
              label="Service date"
              value={date}
              onChange={(event) => setParam("date", event.target.value)}
              slotProps={{ inputLabel: { shrink: true } }}
              sx={{ minWidth: 168 }}
            />
            <IconButton
              size="small"
              aria-label="Next day"
              onClick={() => setParam("date", shiftDate(date, 1))}
            >
              <ChevronRightIcon fontSize="small" />
            </IconButton>
            <Tooltip title="Back to today">
              <span>
                <IconButton
                  size="small"
                  aria-label="Today"
                  disabled={date === today}
                  onClick={() => setParam("date", "")}
                >
                  <TodayIcon fontSize="small" />
                </IconButton>
              </span>
            </Tooltip>
          </Stack>
          <TextField
            label="Search"
            placeholder="Flight, route or registration"
            value={search}
            onChange={(event) => setParam("q", event.target.value)}
            size="small"
            sx={{ minWidth: 240 }}
          />
          <FormControlLabel
            control={
              <Switch
                checked={shortOnly}
                onChange={(event) => setParam("shortOnly", event.target.checked ? "1" : "")}
              />
            }
            label="Short of crew only"
          />
        </Stack>
        {totals ? (
          <Stack direction="row" spacing={0.75} useFlexGap sx={{ mt: 1.5, flexWrap: "wrap" }}>
            <Chip size="small" label={`${totals.flights} flights`} />
            <Chip
              size="small"
              color="success"
              variant="outlined"
              label={`${totals.crewed} fully crewed`}
            />
            {totals.short > 0 ? (
              <Chip
                size="small"
                color="error"
                label={`${totals.short} short · ${totals.openPositions} ${totals.openPositions === 1 ? "position" : "positions"} open`}
              />
            ) : null}
            {totals.withoutAircraft > 0 ? (
              <Tooltip title="The complement follows the airframe, so these have nothing to fill until one is assigned.">
                <Chip
                  size="small"
                  variant="outlined"
                  label={`${totals.withoutAircraft} without an aircraft`}
                />
              </Tooltip>
            ) : null}
            {totals.withFindings > 0 ? (
              <Chip
                size="small"
                color="warning"
                variant="outlined"
                label={`${totals.withFindings} with crew the rules flag`}
              />
            ) : null}
          </Stack>
        ) : null}
      </Paper>

      {board.isError ? (
        <Alert severity="error" sx={{ mb: 2 }}>
          {board.error instanceof ApiRequestError
            ? board.error.message
            : "The board could not be loaded."}
        </Alert>
      ) : null}

      <Paper variant="outlined">
        <TableContainer>
          <Table size="small" aria-label="Assignment board">
            <TableHead>
              <TableRow>
                <TableCell>Departs</TableCell>
                <TableCell>Flight</TableCell>
                <TableCell>Aircraft</TableCell>
                <TableCell>Status</TableCell>
                <TableCell align="center">Flight deck</TableCell>
                <TableCell align="center">Cabin</TableCell>
                <TableCell>Crew</TableCell>
                <TableCell />
              </TableRow>
            </TableHead>
            <TableBody>
              {board.isLoading
                ? Array.from({ length: 8 }, (_, index) => (
                    <TableRow key={index}>
                      {Array.from({ length: 8 }, (__, cell) => (
                        <TableCell key={cell}>
                          <Skeleton variant="text" />
                        </TableCell>
                      ))}
                    </TableRow>
                  ))
                : null}
              {rows.map((item) => {
                const flagged = item.crew.filter((seat) => seat.warnings + seat.blocking > 0);
                const cockpit = item.crew.filter(
                  (seat) => crewSection(seat.position) === "cockpit",
                );
                const cabin = item.crew.length - cockpit.length;
                return (
                  <TableRow
                    key={item.flightId}
                    hover
                    data-testid={`board-row-${item.flightNumber}`}
                    sx={{ opacity: item.status === "cancelled" ? 0.6 : 1 }}
                  >
                    <TableCell sx={{ fontVariantNumeric: "tabular-nums" }}>
                      {clock(item.departure)}
                      <Typography
                        variant="caption"
                        sx={{ display: "block", color: "text.secondary" }}
                      >
                        reports {clock(item.report)}
                      </Typography>
                    </TableCell>
                    <TableCell>
                      <Link component={RouterLink} to={`/flights/${item.flightId}`}>
                        {item.flightNumber}
                      </Link>
                      <Typography variant="caption" sx={{ display: "block" }}>
                        {item.originIata}→{item.destinationIata}
                      </Typography>
                    </TableCell>
                    <TableCell>
                      {item.aircraft ? (
                        <>
                          <Typography variant="body2">{item.aircraft.registration}</Typography>
                          <Typography variant="caption" sx={{ color: "text.secondary" }}>
                            {item.aircraft.typeCode}
                          </Typography>
                        </>
                      ) : (
                        <Typography variant="caption" sx={{ color: "warning.main" }}>
                          None assigned
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell>
                      <FlightStatusChip status={item.status} />
                    </TableCell>
                    <TableCell align="center">
                      <SectionCount flight={item} section="cockpit" />
                    </TableCell>
                    <TableCell align="center">
                      <SectionCount flight={item} section="cabin" />
                    </TableCell>
                    <TableCell sx={{ maxWidth: 360 }}>
                      {item.crew.length === 0 ? (
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>
                          Nobody rostered
                        </Typography>
                      ) : (
                        <Tooltip
                          title={item.crew
                            .map(
                              (seat) =>
                                `${seatLabel(seat, seat.position)} (${seat.employeeId})`,
                            )
                            .join(" · ")}
                        >
                          <Typography variant="caption" sx={{ display: "block" }}>
                            {cockpit.map((seat) => seatLabel(seat, seat.position)).join(" · ")}
                            {cabin > 0 ? ` · ${cabin} cabin` : ""}
                          </Typography>
                        </Tooltip>
                      )}
                      {item.openPositions > 0 ? (
                        <Chip
                          size="small"
                          color="error"
                          label={`${item.openPositions} open`}
                          sx={{ mt: 0.5, mr: 0.5 }}
                        />
                      ) : null}
                      {flagged.length > 0 ? (
                        <Chip
                          size="small"
                          color={
                            flagged.some((seat) => seat.blocking > 0) ? "error" : "warning"
                          }
                          variant="outlined"
                          label={`${flagged.length} flagged`}
                          sx={{ mt: 0.5 }}
                        />
                      ) : null}
                    </TableCell>
                    <TableCell align="right">
                      <Button size="small" onClick={() => setParam("flight", item.flightId)}>
                        {can("flight:assign_crew") ? "Manage" : "View"}
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })}
              {board.data && rows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={8}>
                    <Typography variant="body2" sx={{ color: "text.secondary", py: 2 }}>
                      {shortOnly
                        ? "Every flight with an airframe has its complement on this date."
                        : "No flights match."}
                    </Typography>
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        </TableContainer>
      </Paper>

      <Typography variant="caption" sx={{ display: "block", mt: 1, color: "text.secondary" }}>
        Times are UTC, in departure order. A delay moves the departure; the crew still report to
        the schedule, so the gap between the two is the delay they wait through. The published
        roster runs two days either side of today; later dates are left for the scheduler to
        crew.
      </Typography>

      <Drawer
        anchor="right"
        open={managed !== null}
        onClose={() => setParam("flight", "")}
        sx={{ zIndex: (theme) => theme.zIndex.modal }}
        slotProps={{ paper: { sx: { width: { xs: "100%", sm: 560 } } } }}
      >
        {managed ? (
          <Box sx={{ p: 3 }}>
            <Stack direction="row" sx={{ alignItems: "flex-start", mb: 2 }}>
              <Box sx={{ flex: 1 }}>
                <Typography variant="overline" sx={{ color: "text.secondary" }}>
                  {managed.serviceDate} · off {stamp(managed.departure)}
                </Typography>
                <Typography variant="h2">
                  {managed.flightNumber} {managed.originIata}→{managed.destinationIata}
                </Typography>
                <Button
                  size="small"
                  component={RouterLink}
                  to={`/flights/${managed.flightId}`}
                  sx={{ mt: 0.5, ml: -0.5 }}
                >
                  Open flight
                </Button>
              </Box>
              <IconButton aria-label="Close flight crew" onClick={() => setParam("flight", "")}>
                <CloseIcon />
              </IconButton>
            </Stack>
            <FlightCrewPanel
              variant="plain"
              flight={{
                id: managed.flightId,
                flightNumber: managed.flightNumber,
                originIata: managed.originIata,
                destinationIata: managed.destinationIata,
              }}
            />
          </Box>
        ) : null}
      </Drawer>
    </>
  );
}
