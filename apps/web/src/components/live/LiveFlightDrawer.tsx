import {
  Box,
  Button,
  Chip,
  Divider,
  IconButton,
  LinearProgress,
  Paper,
  Skeleton,
  Stack,
  Typography,
  Alert,
} from "@mui/material";
import { useQuery } from "@tanstack/react-query";
import { Link as RouterLink } from "react-router-dom";
import {
  CREW_SECTION_LABELS,
  crewSection,
  type FlightCrew,
  type LiveFlight,
} from "@airsoko/contracts";
import { apiRequest } from "../../api/client.ts";
import { useAuth } from "../../auth/AuthContext.tsx";
import { grouped } from "../../format.ts";
import { seatLabel } from "../crew/crewParts.tsx";
import { DelayChip, FlightStatusChip } from "../flight/FlightChips.tsx";
import { CloseIcon } from "../icons.tsx";

function utc(value: string | null) {
  return value ? `${value.slice(5, 10)} ${value.slice(11, 16)}` : "—";
}

export function LiveFlightDrawer({
  item,
  onClose,
  stale,
}: {
  item: LiveFlight;
  onClose: () => void;
  stale: boolean;
}) {
  const { flight: f, telemetry: t } = item;
  const { can } = useAuth();
  const figures: [string, string][] = [
    ["Altitude", t.altitudeFt === null ? "—" : `${grouped(t.altitudeFt)} ft`],
    ["Ground speed", t.groundSpeedKts === null ? "—" : `${grouped(t.groundSpeedKts)} kt`],
    [
      "Heading",
      t.heading === null
        ? "—"
        : `${String(Math.round(t.heading) % 360).padStart(3, "0")}° true`,
    ],
    [
      "Remaining distance",
      t.remainingDistanceNm === null ? "—" : `${grouped(t.remainingDistanceNm)} nm`,
    ],
    [
      "Time to arrival",
      t.remainingMinutes === null ? "—" : `${grouped(Math.ceil(t.remainingMinutes))} min`,
    ],
    [
      "Coordinates",
      t.position
        ? `${t.position.latitude.toFixed(4)}, ${t.position.longitude.toFixed(4)}`
        : "—",
    ],
  ];
  return (
    <Paper
      component="aside"
      aria-label="Selected flight details"
      square
      sx={{ height: "100%", overflowY: "auto", borderLeft: 1, borderColor: "divider" }}
    >
      <Stack spacing={2} sx={{ p: 2 }}>
        <Stack direction="row" sx={{ justifyContent: "space-between", alignItems: "center" }}>
          <Box>
            <Typography variant="overline">Flight detail · {f.serviceDate}</Typography>
            <Typography variant="h2">{f.flightNumber}</Typography>
            <Typography variant="caption" color="text.secondary">
              {f.callsign}
            </Typography>
          </Box>
          <IconButton aria-label="Close flight details" onClick={onClose}>
            <CloseIcon />
          </IconButton>
        </Stack>
        <Stack direction="row" spacing={1}>
          <FlightStatusChip status={f.status} />
          <DelayChip minutes={f.delayMinutes} />
        </Stack>
        <Box>
          <Typography variant="h2">
            {f.origin.iataCode} → {f.destination.iataCode}
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {f.origin.city} to {f.destination.city}
          </Typography>
        </Box>
        <Button component={RouterLink} to={`/flights/${f.id}`} variant="contained">
          Open flight
        </Button>
        {(t.reason || stale) && (
          <Alert severity="warning">
            {stale ? "Connection stale. These are the last received values." : t.reason}
          </Alert>
        )}
        <Box>
          <Typography variant="overline">Telemetry phase</Typography>
          <Typography sx={{ textTransform: "capitalize" }}>
            {t.phase?.replaceAll("_", " ") ?? "Unavailable"}
          </Typography>
          {t.routeProgress !== null && (
            <>
              <LinearProgress
                variant="determinate"
                value={t.routeProgress * 100}
                sx={{ my: 1, height: 5, borderRadius: 1 }}
              />
              <Typography variant="caption" color="text.secondary">
                {Math.round(t.routeProgress * 100)}% of route · {Math.round(f.progress * 100)}%
                of block time elapsed
              </Typography>
            </>
          )}
        </Box>
        <Box
          component="dl"
          sx={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 1, m: 0 }}
        >
          {figures.map(([label, value]) => (
            <Box key={label}>
              <Typography component="dt" variant="caption" color="text.secondary">
                {label}
              </Typography>
              <Typography component="dd" variant="body2" sx={{ m: 0 }}>
                {value}
              </Typography>
            </Box>
          ))}
        </Box>
        <Divider />
        <Box>
          <Typography variant="overline">Schedule · UTC · month-day time</Typography>
          <Box
            component="table"
            sx={{
              width: "100%",
              fontSize: "0.78rem",
              textAlign: "left",
              "& th, & td": { py: 0.5 },
            }}
          >
            <thead>
              <tr>
                <th>Time</th>
                <th>Departure</th>
                <th>Arrival</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th>Scheduled</th>
                <td>{utc(f.scheduledDeparture)}</td>
                <td>{utc(f.scheduledArrival)}</td>
              </tr>
              <tr>
                <th>Estimated</th>
                <td>{utc(f.estimatedDeparture)}</td>
                <td>{utc(f.estimatedArrival)}</td>
              </tr>
              <tr>
                <th>Actual</th>
                <td>{utc(f.actualDeparture)}</td>
                <td>{utc(f.actualArrival)}</td>
              </tr>
            </tbody>
          </Box>
          <Typography variant="caption" color="text.secondary">
            Local: {f.origin.localTime} {f.origin.iataCode} / {f.destination.localTime}{" "}
            {f.destination.iataCode}
          </Typography>
        </Box>
        <Box>
          <Typography variant="overline">Aircraft</Typography>
          <Typography variant="body2">
            {f.aircraft
              ? `${f.aircraft.registration} · ${f.aircraft.icaoTypeCode}`
              : "Unassigned"}
          </Typography>
          {f.aircraft && (
            <>
              <Typography variant="caption" color="text.secondary">
                {grouped(f.aircraft.seatCapacity)} seats installed
              </Typography>
              {can("aircraft:read") && (
                <Button
                  size="small"
                  component={RouterLink}
                  to={`/fleet?selected=${f.aircraft.id}`}
                >
                  Open aircraft
                </Button>
              )}
            </>
          )}
        </Box>
        <Typography variant="body2">
          Departure: terminal {f.origin.terminal ?? "—"}, gate {f.origin.gate ?? "—"}
          <br />
          Arrival: terminal {f.destination.terminal ?? "—"}, gate {f.destination.gate ?? "—"}
        </Typography>
        {can("crew:read") ? <CrewOnBoard flightId={f.id} /> : null}
        <Typography variant="caption" color="text.secondary">
          Passenger load and available seats arrive in Phase 6.
        </Typography>
        <Typography variant="caption" color="text.secondary">
          Observed {utc(t.observedAt)} UTC
        </Typography>
      </Stack>
    </Paper>
  );
}

/**
 * Who is flying it, read from the flight's own crew record -- the same request,
 * under the same cache key, as the flight page -- so the map and the flight
 * page cannot name different people.
 */
function CrewOnBoard({ flightId }: { flightId: string }) {
  const crew = useQuery({
    queryKey: ["flight", flightId, "crew"],
    queryFn: () => apiRequest<FlightCrew>(`/api/flights/${flightId}/crew`),
    refetchInterval: 60_000,
  });
  const data = crew.data;

  return (
    <Box data-testid="live-crew">
      <Typography variant="overline">Crew</Typography>
      {crew.isLoading ? <Skeleton variant="rounded" height={56} /> : null}
      {crew.isError ? (
        <Typography variant="caption" color="text.secondary" component="p">
          The crew could not be loaded.
        </Typography>
      ) : null}
      {data ? (
        !data.aircraft ? (
          <Typography variant="body2" color="text.secondary">
            No airframe, so no complement to fill yet.
          </Typography>
        ) : (
          <Stack spacing={0.75}>
            <Stack
              direction="row"
              spacing={1}
              useFlexGap
              sx={{ alignItems: "center", flexWrap: "wrap" }}
            >
              {(["cockpit", "cabin"] as const).map((section) => {
                const lines = data.complement.filter(
                  (line) => crewSection(line.position) === section,
                );
                const required = lines.reduce((sum, line) => sum + line.required, 0);
                const held = lines.reduce(
                  (sum, line) => sum + Math.min(line.assigned, line.required),
                  0,
                );
                return (
                  <Typography key={section} variant="caption" color="text.secondary">
                    {CREW_SECTION_LABELS[section]} {held}/{required}
                  </Typography>
                );
              })}
              {data.openPositions > 0 && data.status !== "cancelled" ? (
                <Chip size="small" color="error" label={`${data.openPositions} open`} />
              ) : null}
            </Stack>
            {data.assigned.length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                Nobody rostered.
              </Typography>
            ) : (
              <Box
                component="ul"
                sx={{ m: 0, p: 0, listStyle: "none", columns: 2, columnGap: 2 }}
              >
                {data.assigned.map((member) => (
                  <Typography
                    key={member.assignmentId}
                    component="li"
                    variant="body2"
                    sx={{
                      breakInside: "avoid",
                      color: member.findings.length > 0 ? "warning.main" : "text.primary",
                    }}
                    title={member.findings.map((finding) => finding.title).join("; ")}
                  >
                    {seatLabel(member, member.position)}
                  </Typography>
                ))}
              </Box>
            )}
          </Stack>
        )
      ) : null}
    </Box>
  );
}
