import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link as RouterLink } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  Drawer,
  IconButton,
  Link,
  MenuItem,
  Skeleton,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from "@mui/material";
import {
  CREW_RANK_LABELS,
  CREW_RANK_SHORT,
  CREW_UNAVAILABILITY_KINDS,
  CREW_UNAVAILABILITY_LABELS,
  crewDisplayName,
  type CrewProfile,
  type CrewUnavailability,
  type CrewUnavailabilityKind,
} from "@airsoko/contracts";
import { formatDuration } from "@airsoko/domain";
import { ApiRequestError, apiRequest } from "../../api/client.ts";
import { useMutationFlow } from "../../api/useMutationFlow.ts";
import { useAuth } from "../../auth/AuthContext.tsx";
import { MutationConfirmDialog } from "../MutationConfirmDialog.tsx";
import { FlightStatusChip } from "../flight/FlightChips.tsx";
import { CloseIcon } from "../icons.tsx";
import {
  CrewStatusChip,
  DutyStandingChip,
  QualificationChip,
  refreshAfterCrewChange,
  stamp,
} from "./crewParts.tsx";

/**
 * One person, in full: what they hold, when they are away, what they fly.
 *
 * A drawer rather than a page, for the reason the fleet uses one: a scheduler
 * working down the crew room wants the detail without losing the list.
 *
 * Recording an absence is the one write here, and it is not a form that
 * quietly saves. It goes through the same review as every other change,
 * because it takes the person off every sector the absence covers -- the
 * review names them before anything is written.
 */

interface AbsencePayload {
  kind: CrewUnavailabilityKind;
  startsOn: string;
  endsOn: string;
  note?: string;
}

export function CrewProfileDrawer({
  crewId,
  onClose,
}: {
  crewId: string | null;
  onClose: () => void;
}) {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const [recording, setRecording] = useState(false);
  const [withdrawing, setWithdrawing] = useState<CrewUnavailability | null>(null);

  const profile = useQuery({
    queryKey: ["crew", "member", crewId],
    queryFn: () => apiRequest<CrewProfile>(`/api/crew/${crewId}`),
    enabled: crewId !== null,
  });

  const person = profile.data;
  const flightIds = person?.roster.map((sector) => sector.flightId) ?? [];

  const record = useMutationFlow<AbsencePayload, unknown>({
    path: () => `/api/crew/${crewId}/unavailability`,
    onApplied: () => {
      setRecording(false);
      refreshAfterCrewChange(queryClient, flightIds);
    },
  });

  const withdraw = useMutationFlow<{ periodId: string }, unknown>({
    path: ({ periodId }) => `/api/crew/${crewId}/unavailability/${periodId}`,
    method: "DELETE",
    body: () => ({}),
    onApplied: () => {
      setWithdrawing(null);
      refreshAfterCrewChange(queryClient, flightIds);
    },
  });

  const mayRecord = can("crew:write");
  const today = new Date().toISOString().slice(0, 10);

  return (
    <>
      <Drawer
        anchor="right"
        open={crewId !== null}
        onClose={onClose}
        // Over the app bar, which the shell lifts above the navigation drawer:
        // a modal drawer under it would lose its first lines behind it.
        sx={{ zIndex: (theme) => theme.zIndex.modal }}
        slotProps={{ paper: { sx: { width: { xs: "100%", sm: 640 } } } }}
      >
        {profile.isLoading || (!person && !profile.isError) ? (
          <Box sx={{ p: 3 }}>
            <Skeleton variant="text" width={240} height={40} />
            <Skeleton variant="rounded" height={120} sx={{ mt: 2 }} />
            <Skeleton variant="rounded" height={220} sx={{ mt: 2 }} />
          </Box>
        ) : profile.isError || !person ? (
          <Box sx={{ p: 3 }}>
            <Alert severity="error">
              {profile.error instanceof ApiRequestError
                ? profile.error.message
                : "This crew member could not be loaded."}
            </Alert>
          </Box>
        ) : (
          <Box sx={{ p: 3 }} data-testid="crew-profile">
            <Stack direction="row" sx={{ alignItems: "flex-start" }}>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography variant="overline" sx={{ color: "text.secondary" }}>
                  {person.employeeId} · based {person.base.iataCode}, {person.base.city}
                </Typography>
                <Typography variant="h2">
                  {person.firstName} {person.lastName}
                </Typography>
                <Stack direction="row" spacing={1} sx={{ mt: 1, alignItems: "center" }}>
                  <Chip size="small" label={CREW_RANK_LABELS[person.rank]} />
                  <CrewStatusChip status={person.status} until={person.statusUntil} />
                </Stack>
              </Box>
              <IconButton aria-label="Close crew profile" onClick={onClose}>
                <CloseIcon />
              </IconButton>
            </Stack>

            <Stack direction="row" spacing={3} useFlexGap sx={{ mt: 2, flexWrap: "wrap" }}>
              <Field label="Email">{person.email}</Field>
              <Field label="Phone">{person.phone ?? "—"}</Field>
              <Field label="With Air Soko since">{person.hiredOn}</Field>
              <Field label="Languages">{person.languages.join(", ").toUpperCase()}</Field>
            </Stack>

            {/* --- Ratings ------------------------------------------------- */}
            {person.typeRatings.length > 0 ? (
              <Section title="Type ratings">
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>Rating</TableCell>
                      <TableCell>Flies</TableCell>
                      <TableCell>Expires</TableCell>
                      <TableCell />
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {person.typeRatings.map((rating) => (
                      <TableRow key={rating.typeRating}>
                        <TableCell>{rating.typeRating}</TableCell>
                        <TableCell>
                          <Typography variant="caption">{rating.covers.join(", ")}</Typography>
                        </TableCell>
                        <TableCell>{rating.expiresOn}</TableCell>
                        <TableCell>
                          <QualificationChip standing={rating.valid ? "valid" : "expired"} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Section>
            ) : null}

            {/* --- Checks -------------------------------------------------- */}
            <Section title="Recurrent checks">
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Check</TableCell>
                    <TableCell>Expires</TableCell>
                    <TableCell />
                  </TableRow>
                </TableHead>
                <TableBody>
                  {person.qualifications.map((item) => (
                    <TableRow key={item.code}>
                      <TableCell>
                        <Typography variant="body2">{item.name}</Typography>
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>
                          {item.code}
                          {item.required ? " · required to operate" : " · held, not required"}
                        </Typography>
                      </TableCell>
                      <TableCell>
                        {item.expiresOn ?? "Does not lapse"}
                        {item.daysRemaining !== null && item.standing !== "valid" ? (
                          <Typography
                            variant="caption"
                            sx={{
                              display: "block",
                              color:
                                item.standing === "expired" ? "error.main" : "warning.main",
                            }}
                          >
                            {item.daysRemaining < 0
                              ? `lapsed ${-item.daysRemaining} days ago`
                              : `${item.daysRemaining} days left`}
                          </Typography>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <QualificationChip standing={item.standing} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Section>

            {/* --- Availability ------------------------------------------- */}
            <Section
              title="Absences"
              action={
                mayRecord ? (
                  <Button size="small" variant="outlined" onClick={() => setRecording(true)}>
                    Record absence
                  </Button>
                ) : null
              }
            >
              {person.unavailability.length === 0 ? (
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  Nothing recorded from a fortnight ago onwards.
                </Typography>
              ) : (
                <Stack>
                  {person.unavailability.map((period) => (
                    <Stack
                      key={period.id}
                      direction="row"
                      spacing={1.5}
                      sx={{
                        py: 0.75,
                        alignItems: "center",
                        borderBottom: 1,
                        borderColor: "divider",
                        "&:last-of-type": { borderBottom: 0 },
                      }}
                    >
                      <Chip
                        size="small"
                        variant="outlined"
                        label={CREW_UNAVAILABILITY_LABELS[period.kind]}
                        sx={{ flex: "none" }}
                      />
                      <Box sx={{ flex: 1, minWidth: 0 }}>
                        <Typography variant="body2">
                          {period.startsOn === period.endsOn
                            ? period.startsOn
                            : `${period.startsOn} to ${period.endsOn}`}
                        </Typography>
                        {period.note ? (
                          <Typography variant="caption" sx={{ color: "text.secondary" }}>
                            {period.note}
                          </Typography>
                        ) : null}
                      </Box>
                      {mayRecord && period.endsOn >= today ? (
                        <Button
                          size="small"
                          color="warning"
                          onClick={() => {
                            setWithdrawing(period);
                            withdraw.review({ periodId: period.id });
                          }}
                        >
                          Withdraw
                        </Button>
                      ) : null}
                    </Stack>
                  ))}
                </Stack>
              )}
            </Section>

            {/* --- Duty ---------------------------------------------------- */}
            <Section title="Duty periods">
              <Typography variant="caption" sx={{ color: "text.secondary" }}>
                From the first report to the last release, worked out from the flights each
                time, so a delay lengthens a duty without anyone recording it. Held to{" "}
                {formatDuration(person.limits.maxDutyMinutes)}, or{" "}
                {formatDuration(person.limits.augmentedMaxDutyMinutes)} with a relief pilot
                aboard, with at least {formatDuration(person.limits.minimumRestMinutes)} of rest
                between. All times UTC.
              </Typography>
              {person.duties.length === 0 ? (
                <Typography variant="body2" sx={{ color: "text.secondary", mt: 1 }}>
                  No duties in the roster window.
                </Typography>
              ) : (
                <Table size="small" sx={{ mt: 1 }}>
                  <TableBody>
                    {person.duties.map((duty) => (
                      <TableRow key={duty.report}>
                        <TableCell sx={{ pl: 0 }}>
                          <Typography
                            variant="body2"
                            sx={{ fontVariantNumeric: "tabular-nums" }}
                          >
                            {stamp(duty.report)} – {duty.release.slice(11, 16)}Z
                          </Typography>
                          <Typography variant="caption" sx={{ color: "text.secondary" }}>
                            {duty.flightNumbers.join(" · ")}
                          </Typography>
                        </TableCell>
                        <TableCell align="right">
                          <Typography variant="body2">
                            {formatDuration(duty.minutes)}
                          </Typography>
                          <Typography variant="caption" sx={{ color: "text.secondary" }}>
                            of {formatDuration(duty.limitMinutes)}
                            {duty.augmented ? ", augmented" : ""}
                          </Typography>
                        </TableCell>
                        <TableCell align="right" sx={{ pr: 0 }}>
                          <DutyStandingChip standing={duty.standing} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </Section>

            {/* --- Roster -------------------------------------------------- */}
            <Section title="Roster">
              {person.roster.length === 0 ? (
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  Nothing rostered from two days ago onwards.
                </Typography>
              ) : (
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell sx={{ pl: 0 }}>Date</TableCell>
                      <TableCell>Flight</TableCell>
                      <TableCell>As</TableCell>
                      <TableCell>Off – on (UTC)</TableCell>
                      <TableCell sx={{ pr: 0 }} />
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {person.roster.map((sector) => (
                      <TableRow key={sector.assignmentId}>
                        <TableCell sx={{ pl: 0 }}>{sector.serviceDate.slice(5)}</TableCell>
                        <TableCell>
                          <Link
                            component={RouterLink}
                            to={`/flights/${sector.flightId}`}
                            underline="hover"
                          >
                            {sector.flightNumber}
                          </Link>
                          <Typography variant="caption" sx={{ display: "block" }}>
                            {sector.originIata}→{sector.destinationIata}
                            {sector.aircraftRegistration
                              ? ` · ${sector.aircraftRegistration}`
                              : ""}
                          </Typography>
                        </TableCell>
                        <TableCell>
                          <Typography variant="overline">
                            {CREW_RANK_SHORT[sector.position]}
                          </Typography>
                        </TableCell>
                        <TableCell sx={{ fontVariantNumeric: "tabular-nums" }}>
                          {sector.departure.slice(11, 16)} – {sector.arrival.slice(11, 16)}
                        </TableCell>
                        <TableCell align="right" sx={{ pr: 0 }}>
                          <FlightStatusChip status={sector.status} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </Section>

            <Typography
              variant="caption"
              sx={{ color: "text.disabled", display: "block", mt: 2 }}
            >
              {person.limits.disclaimer}
            </Typography>
          </Box>
        )}
      </Drawer>

      {recording && person && record.payload === null ? (
        <AbsenceFormDialog
          person={person}
          onCancel={() => setRecording(false)}
          onReview={(payload) => record.review(payload)}
        />
      ) : null}

      {record.payload && person ? (
        <MutationConfirmDialog
          open
          title={`Record ${CREW_UNAVAILABILITY_LABELS[record.payload.kind].toLowerCase()} for ${crewDisplayName(person)}?`}
          intentDescription={
            <Box component="span">
              {person.firstName} {person.lastName} is away{" "}
              {record.payload.startsOn === record.payload.endsOn
                ? `on ${record.payload.startsOn}`
                : `from ${record.payload.startsOn} to ${record.payload.endsOn}`}
              , counted in {person.base.iataCode}&rsquo;s calendar.
            </Box>
          }
          preview={record.preview}
          loading={record.loading}
          blockedMessage={record.blocked}
          confirmLabel="Record"
          onCancel={() => {
            record.cancel();
            setRecording(false);
          }}
          onConfirm={record.confirm}
        />
      ) : null}

      {withdraw.payload && withdrawing && person ? (
        <MutationConfirmDialog
          open
          title={`Withdraw this ${CREW_UNAVAILABILITY_LABELS[withdrawing.kind].toLowerCase()}?`}
          intentDescription={
            <Box component="span">
              {person.firstName} {person.lastName}&rsquo;s{" "}
              {CREW_UNAVAILABILITY_LABELS[withdrawing.kind].toLowerCase()} from{" "}
              {withdrawing.startsOn} to {withdrawing.endsOn} comes off the books.
            </Box>
          }
          preview={withdraw.preview}
          loading={withdraw.loading}
          blockedMessage={withdraw.blocked}
          confirmLabel="Withdraw"
          destructive
          onCancel={() => {
            withdraw.cancel();
            setWithdrawing(null);
          }}
          onConfirm={withdraw.confirm}
        />
      ) : null}
    </>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Stack sx={{ minWidth: 0 }}>
      <Typography variant="caption" sx={{ color: "text.secondary" }}>
        {label}
      </Typography>
      <Typography variant="body2" component="div">
        {children}
      </Typography>
    </Stack>
  );
}

function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Box sx={{ mt: 3 }}>
      <Divider sx={{ mb: 2 }} />
      <Stack
        direction="row"
        sx={{ alignItems: "center", justifyContent: "space-between", mb: 1 }}
      >
        <Typography variant="subtitle2">{title}</Typography>
        {action}
      </Stack>
      {children}
    </Box>
  );
}

/**
 * The absence itself. Reviewing it is the next step, not saving: the server
 * says which sectors it would take the person off before anything happens.
 */
function AbsenceFormDialog({
  person,
  onCancel,
  onReview,
}: {
  person: CrewProfile;
  onCancel: () => void;
  onReview: (payload: AbsencePayload) => void;
}) {
  const today = new Date().toISOString().slice(0, 10);
  const [kind, setKind] = useState<CrewUnavailabilityKind>("sick");
  const [startsOn, setStartsOn] = useState(today);
  const [endsOn, setEndsOn] = useState(today);
  const [note, setNote] = useState("");

  const backwards = endsOn < startsOn;
  const complete = startsOn.length === 10 && endsOn.length === 10 && !backwards;

  return (
    <Dialog open onClose={onCancel} maxWidth="xs" fullWidth>
      <DialogTitle>
        Record an absence
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {crewDisplayName(person)}, based {person.base.iataCode}
        </Typography>
      </DialogTitle>
      <DialogContent dividers>
        <Stack spacing={2}>
          <TextField
            select
            label="Kind"
            value={kind}
            onChange={(event) => setKind(event.target.value as CrewUnavailabilityKind)}
          >
            {CREW_UNAVAILABILITY_KINDS.map((option) => (
              <MenuItem key={option} value={option}>
                {CREW_UNAVAILABILITY_LABELS[option]}
              </MenuItem>
            ))}
          </TextField>
          <Stack direction="row" spacing={2}>
            <TextField
              type="date"
              label="First day away"
              value={startsOn}
              onChange={(event) => setStartsOn(event.target.value)}
              slotProps={{ inputLabel: { shrink: true } }}
              fullWidth
            />
            <TextField
              type="date"
              label="Last day away"
              value={endsOn}
              onChange={(event) => setEndsOn(event.target.value)}
              slotProps={{ inputLabel: { shrink: true } }}
              error={backwards}
              helperText={backwards ? "Cannot be before the first day." : " "}
              fullWidth
            />
          </Stack>
          <TextField
            label="Note"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            helperText="Optional. Seen by schedulers, so keep medical detail out of it."
            multiline
            minRows={2}
          />
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            Whole days in {person.base.iataCode}&rsquo;s calendar, first to last inclusive.
          </Typography>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onCancel}>Cancel</Button>
        <Button
          variant="contained"
          disabled={!complete}
          onClick={() =>
            onReview({
              kind,
              startsOn,
              endsOn,
              ...(note.trim() ? { note: note.trim() } : {}),
            })
          }
        >
          Review
        </Button>
      </DialogActions>
    </Dialog>
  );
}
