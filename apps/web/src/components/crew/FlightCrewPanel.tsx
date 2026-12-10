import { Fragment, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link as RouterLink } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  Link,
  Paper,
  Skeleton,
  Stack,
  Typography,
} from "@mui/material";
import {
  CREW_RANK_LABELS,
  CREW_RANK_SHORT,
  CREW_SECTION_LABELS,
  crewDisplayName,
  crewSection,
  type CrewRank,
  type CrewSection,
  type FlightCrew,
  type FlightCrewMember,
} from "@airsoko/contracts";
import { hasDeparted } from "@airsoko/domain";
import { ApiRequestError, apiRequest } from "../../api/client.ts";
import { useMutationFlow } from "../../api/useMutationFlow.ts";
import { useAuth } from "../../auth/AuthContext.tsx";
import { MutationConfirmDialog } from "../MutationConfirmDialog.tsx";
import { FindingLines } from "../RuleVerdict.tsx";
import { CrewAssignmentDialog } from "./CrewAssignmentDialog.tsx";
import { clock, refreshAfterCrewChange, withArticle } from "./crewParts.tsx";

/**
 * A flight's crew: what its airframe needs, who holds each seat, and what is open.
 *
 * The complement is not chosen here. It follows the aircraft on the sector --
 * an A320 needs two pilots and four in the cabin because of its seats, not
 * because anyone typed it -- so a flight with no airframe has no complement,
 * and says so rather than showing seats that may not exist.
 *
 * Each person on board is judged again, now, by the rule that admitted them.
 * A rating that has lapsed or a delay that has overrun a duty since the roster
 * was published shows against their name, without anyone having to look.
 */

export interface CrewPanelFlight {
  id: string;
  flightNumber: string;
  originIata: string;
  destinationIata: string;
}

export function FlightCrewPanel({
  flight,
  variant = "outlined",
}: {
  flight: CrewPanelFlight;
  /** "plain" sits inside something that already has a border, like a drawer. */
  variant?: "outlined" | "plain";
}) {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const [picking, setPicking] = useState<CrewRank | null>(null);
  const [leaving, setLeaving] = useState<FlightCrewMember | null>(null);

  const crew = useQuery({
    queryKey: ["flight", flight.id, "crew"],
    queryFn: () => apiRequest<FlightCrew>(`/api/flights/${flight.id}/crew`),
    refetchInterval: 60_000,
  });

  const release = useMutationFlow<{ assignmentId: string }, unknown>({
    path: ({ assignmentId }) => `/api/flights/${flight.id}/crew/${assignmentId}`,
    method: "DELETE",
    body: () => ({}),
    onApplied: () => refreshAfterCrewChange(queryClient, [flight.id]),
  });

  const data = crew.data;
  const mayChange = can("flight:assign_crew");
  const departed = data ? hasDeparted(data.status) : false;
  const cancelled = data?.status === "cancelled";
  const editable = mayChange && !departed;

  const body = (
    <>
      <Stack
        direction="row"
        spacing={1}
        sx={{ alignItems: "center", justifyContent: "space-between", mb: 0.5 }}
      >
        <Typography variant="subtitle2">Crew</Typography>
        {data ? <ComplementChip crew={data} /> : null}
      </Stack>

      {crew.isLoading ? (
        <Stack spacing={1}>
          <Skeleton variant="text" width="60%" />
          <Skeleton variant="rounded" height={96} />
        </Stack>
      ) : null}

      {crew.isError ? (
        <Alert severity="error">
          {crew.error instanceof ApiRequestError
            ? crew.error.message
            : "The crew on this flight could not be loaded."}
        </Alert>
      ) : null}

      {data ? (
        <Stack spacing={1.5}>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            Reports {clock(data.report)}, released {clock(data.release)} (UTC).
            {data.aircraft
              ? ` The complement follows ${data.aircraft.registration}, ${withArticle(data.aircraft.typeCode)} with ${data.aircraft.seatCapacity} seats, flown on the ${data.aircraft.typeRating} rating.`
              : ""}
          </Typography>

          {!data.aircraft && !cancelled ? (
            <Alert severity="info" variant="outlined">
              No airframe is assigned, so there is no complement to fill yet: how many pilots
              and cabin crew a flight needs depends on the aircraft flying it. Assign one first.
            </Alert>
          ) : null}
          {cancelled ? (
            <Alert severity="info" variant="outlined">
              Cancelled. Nobody is needed on this sector
              {data.assigned.length > 0 ? ", and anyone still rostered can be released" : ""}.
            </Alert>
          ) : null}
          {departed ? (
            <Typography variant="caption" sx={{ color: "text.secondary" }}>
              This flight has left the gate. Who operated it is part of the record now, so the
              crew below can no longer change.
            </Typography>
          ) : null}

          {(["cockpit", "cabin"] as const).map((section) => (
            <SectionBlock
              key={section}
              section={section}
              crew={data}
              showOpen={!cancelled}
              editable={editable}
              onAssign={setPicking}
              onRelease={(member) => {
                setLeaving(member);
                release.review({ assignmentId: member.assignmentId });
              }}
            />
          ))}

          <Typography variant="caption" sx={{ color: "text.disabled" }}>
            {data.disclaimer}
          </Typography>
        </Stack>
      ) : null}
    </>
  );

  return (
    <>
      {variant === "outlined" ? (
        <Paper variant="outlined" sx={{ p: 2 }} data-testid="flight-crew-panel">
          {body}
        </Paper>
      ) : (
        <Box data-testid="flight-crew-panel">{body}</Box>
      )}

      {picking && data ? (
        <CrewAssignmentDialog
          flight={{
            id: flight.id,
            flightNumber: flight.flightNumber,
            originIata: flight.originIata,
            destinationIata: flight.destinationIata,
            serviceDate: data.serviceDate,
            report: data.report,
            aircraft: data.aircraft,
          }}
          position={picking}
          onClose={() => setPicking(null)}
        />
      ) : null}

      {release.payload && leaving ? (
        <MutationConfirmDialog
          open
          title={`Take ${crewDisplayName(leaving)} off ${flight.flightNumber}?`}
          intentDescription={
            <Box component="span">
              {leaving.firstName} {leaving.lastName} comes off {flight.flightNumber}{" "}
              {flight.originIata}–{flight.destinationIata}, where they sit as{" "}
              {CREW_RANK_LABELS[leaving.position].toLowerCase()}.
            </Box>
          }
          preview={release.preview}
          loading={release.loading}
          blockedMessage={release.blocked}
          confirmLabel="Release"
          destructive
          onCancel={() => {
            release.cancel();
            setLeaving(null);
          }}
          onConfirm={release.confirm}
        />
      ) : null}
    </>
  );
}

/** Complete, short by so many, or not yet knowable. */
function ComplementChip({ crew }: { crew: FlightCrew }) {
  if (crew.status === "cancelled") {
    return <Chip size="small" variant="outlined" label="Cancelled" />;
  }
  if (!crew.aircraft) {
    return <Chip size="small" variant="outlined" label="No complement yet" />;
  }
  if (crew.openPositions > 0) {
    return (
      <Chip
        size="small"
        color="error"
        label={`${crew.openPositions} ${crew.openPositions === 1 ? "position" : "positions"} open`}
      />
    );
  }
  return <Chip size="small" color="success" variant="outlined" label="Complement complete" />;
}

function SectionBlock({
  section,
  crew,
  showOpen,
  editable,
  onAssign,
  onRelease,
}: {
  section: CrewSection;
  crew: FlightCrew;
  showOpen: boolean;
  editable: boolean;
  onAssign: (position: CrewRank) => void;
  onRelease: (member: FlightCrewMember) => void;
}) {
  const lines = crew.complement.filter((line) => crewSection(line.position) === section);
  if (lines.length === 0) return null;
  const required = lines.reduce((sum, line) => sum + line.required, 0);
  const assigned = lines.reduce((sum, line) => sum + Math.min(line.assigned, line.required), 0);

  return (
    <Box>
      <Typography variant="overline" sx={{ color: "text.secondary" }}>
        {CREW_SECTION_LABELS[section]} · {assigned} of {required}
      </Typography>
      <Stack>
        {lines.map((line) => {
          const holders = crew.assigned.filter((member) => member.position === line.position);
          const open = showOpen ? Math.max(0, line.required - holders.length) : 0;
          return (
            <Fragment key={line.position}>
              {holders.map((member) => (
                <SeatRow key={member.assignmentId} position={line.position}>
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Link
                      component={RouterLink}
                      to={`/crew?selected=${member.crewMemberId}`}
                      underline="hover"
                      variant="body2"
                    >
                      {member.firstName} {member.lastName}
                    </Link>
                    <Typography variant="caption" sx={{ color: "text.secondary", ml: 1 }}>
                      {member.employeeId} · {member.baseIata}
                      {member.rank !== member.position
                        ? ` · ${CREW_RANK_LABELS[member.rank].toLowerCase()}`
                        : ""}
                    </Typography>
                    {member.findings.length > 0 ? (
                      <Stack>
                        <FindingLines findings={member.findings} />
                      </Stack>
                    ) : null}
                  </Box>
                  {editable ? (
                    <Button size="small" color="warning" onClick={() => onRelease(member)}>
                      Release
                    </Button>
                  ) : null}
                </SeatRow>
              ))}
              {Array.from({ length: open }, (_, index) => (
                <SeatRow key={`open-${line.position}-${index}`} position={line.position}>
                  <Typography variant="body2" sx={{ flex: 1, color: "error.main" }}>
                    Open — no {CREW_RANK_LABELS[line.position].toLowerCase()} rostered
                  </Typography>
                  {editable ? (
                    <Button
                      size="small"
                      variant="outlined"
                      onClick={() => onAssign(line.position)}
                      aria-label={`Assign a ${CREW_RANK_LABELS[line.position].toLowerCase()}`}
                    >
                      Assign
                    </Button>
                  ) : null}
                </SeatRow>
              ))}
              {line.assigned > line.required ? (
                <Typography variant="caption" sx={{ color: "warning.main", pl: 6 }}>
                  {line.assigned - line.required} beyond what{" "}
                  {crew.aircraft?.typeCode ?? "the airframe"} needs as{" "}
                  {CREW_RANK_LABELS[line.position].toLowerCase()}
                </Typography>
              ) : null}
            </Fragment>
          );
        })}
      </Stack>
    </Box>
  );
}

function SeatRow({ position, children }: { position: CrewRank; children: React.ReactNode }) {
  return (
    <Stack
      direction="row"
      spacing={1.5}
      sx={{
        alignItems: "flex-start",
        py: 0.75,
        borderBottom: 1,
        borderColor: "divider",
        "&:last-of-type": { borderBottom: 0 },
      }}
    >
      <Typography
        variant="overline"
        sx={{ width: 36, flex: "none", lineHeight: 1.9, color: "text.secondary" }}
      >
        {CREW_RANK_SHORT[position]}
      </Typography>
      {children}
    </Stack>
  );
}
