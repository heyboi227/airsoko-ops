import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  Skeleton,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from "@mui/material";
import {
  CREW_RANK_LABELS,
  crewDisplayName,
  type CrewCandidate,
  type CrewCandidates,
  type CrewRank,
} from "@airsoko/contracts";
import { ApiRequestError, apiRequest } from "../../api/client.ts";
import { useMutationFlow } from "../../api/useMutationFlow.ts";
import { MutationConfirmDialog } from "../MutationConfirmDialog.tsx";
import { VerdictCell, assess, type Assessment, type Verdict } from "../RuleVerdict.tsx";
import { CrewStatusChip, clock, refreshAfterCrewChange, withArticle } from "./crewParts.tsx";

/**
 * Scenario D, as a scheduler performs it.
 *
 * Every person who could sit in the position arrives already judged against
 * this sector: the rating the airframe needs, the checks the section
 * requires, absences, overlapping duties, the duty limit, and where they will
 * be when it reports. A pilot without the rating is in the list -- hiding them
 * would leave the scheduler wondering where they went -- but greyed, with the
 * reason on the row, and the review that follows refuses them by name.
 *
 * The verdicts are a snapshot taken when the picker opened. Review runs the
 * same rule again inside the transaction that would write the assignment,
 * and that evaluation is the one the confirmation shows and the write obeys.
 */

export interface CrewDialogFlight {
  id: string;
  flightNumber: string;
  originIata: string;
  destinationIata: string;
  serviceDate: string;
  report: string;
  aircraft: { registration: string; typeCode: string; typeRating: string } | null;
}

interface AssessedCandidate {
  item: CrewCandidate;
  assessment: Assessment;
}

export function CrewAssignmentDialog({
  flight,
  position,
  onClose,
}: {
  flight: CrewDialogFlight;
  position: CrewRank;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [hideRefused, setHideRefused] = useState(false);
  const [chosen, setChosen] = useState<CrewCandidate | null>(null);

  const candidates = useQuery({
    queryKey: ["flight", flight.id, "crew-candidates", position],
    queryFn: () =>
      apiRequest<CrewCandidates>(`/api/flights/${flight.id}/crew/candidates`, {
        query: { position },
      }),
    // A snapshot of the roster: a picker opened again takes a fresh one.
    staleTime: 0,
  });

  const flow = useMutationFlow<{ crewMemberId: string; position: CrewRank }, unknown>({
    path: () => `/api/flights/${flight.id}/crew`,
    onApplied: () => {
      refreshAfterCrewChange(queryClient, [flight.id]);
      onClose();
    },
  });

  const assessed = useMemo<AssessedCandidate[]>(
    () =>
      (candidates.data?.items ?? []).map((item) => ({
        item,
        assessment: assess(item.preview),
      })),
    [candidates.data],
  );

  const tally = useMemo(() => {
    const counts: Record<Verdict, number> = { clear: 0, warnings: 0, blocked: 0 };
    for (const { assessment } of assessed) counts[assessment.verdict] += 1;
    return counts;
  }, [assessed]);

  // The server has already ordered them: clear, then needing acknowledgement,
  // then refused; the rank the seat asks for before those who outrank it.
  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return assessed.filter(
      ({ item, assessment }) =>
        !(hideRefused && assessment.verdict === "blocked") &&
        (!needle ||
          `${item.firstName} ${item.lastName} ${item.employeeId} ${item.baseIata}`
            .toLowerCase()
            .includes(needle)),
    );
  }, [assessed, search, hideRefused]);

  const label = CREW_RANK_LABELS[position].toLowerCase();

  return (
    <>
      <Dialog open={flow.payload === null} onClose={onClose} maxWidth="lg" fullWidth>
        <DialogTitle>
          Roster a {label} on {flight.flightNumber}
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {flight.originIata} → {flight.destinationIata} on {flight.serviceDate}, reporting{" "}
            {clock(flight.report)}
            {flight.aircraft
              ? ` · ${flight.aircraft.registration}, ${withArticle(flight.aircraft.typeCode)} flown on the ${flight.aircraft.typeRating} rating`
              : ""}
          </Typography>
        </DialogTitle>
        <DialogContent dividers>
          <Stack
            direction="row"
            spacing={2}
            useFlexGap
            sx={{ mb: 2, alignItems: "center", flexWrap: "wrap" }}
          >
            <TextField
              label="Search"
              placeholder="Name, employee number or base"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              size="small"
              sx={{ minWidth: 260 }}
            />
            {candidates.data ? (
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {tally.clear} clear · {tally.warnings} with warnings · {tally.blocked} the rules
                refuse
              </Typography>
            ) : null}
            <Box sx={{ flex: 1 }} />
            <FormControlLabel
              control={
                <Switch
                  size="small"
                  checked={hideRefused}
                  onChange={(event) => setHideRefused(event.target.checked)}
                />
              }
              label="Hide the ones the rules refuse"
            />
          </Stack>

          {candidates.isError ? (
            <Alert severity="error" sx={{ mb: 2 }}>
              {candidates.error instanceof ApiRequestError
                ? candidates.error.message
                : "The crew could not be checked against this sector."}
            </Alert>
          ) : null}

          <TableContainer sx={{ maxHeight: 440 }}>
            <Table size="small" stickyHeader aria-label={`Candidates for ${label}`}>
              <TableHead>
                <TableRow>
                  <TableCell>Name</TableCell>
                  <TableCell>Rank</TableCell>
                  <TableCell>Base</TableCell>
                  <TableCell>At report</TableCell>
                  <TableCell>Ratings</TableCell>
                  <TableCell>Checks</TableCell>
                  <TableCell />
                </TableRow>
              </TableHead>
              <TableBody>
                {candidates.isLoading
                  ? Array.from({ length: 6 }, (_, index) => (
                      <TableRow key={index}>
                        {Array.from({ length: 7 }, (__, cell) => (
                          <TableCell key={cell}>
                            <Skeleton variant="text" />
                          </TableCell>
                        ))}
                      </TableRow>
                    ))
                  : null}

                {rows.map(({ item, assessment }) => {
                  const refused = assessment.verdict === "blocked";
                  return (
                    <TableRow
                      key={item.crewMemberId}
                      hover
                      sx={{ opacity: refused ? 0.6 : 1 }}
                      data-testid={`candidate-${item.employeeId}`}
                    >
                      <TableCell>
                        <Typography variant="body2">
                          {item.firstName} {item.lastName}
                        </Typography>
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>
                          {item.employeeId}
                        </Typography>
                      </TableCell>
                      <TableCell>
                        <Typography variant="body2">{CREW_RANK_LABELS[item.rank]}</Typography>
                        {item.rank !== position ? (
                          <Typography variant="caption" sx={{ color: "text.secondary" }}>
                            flying down a rank
                          </Typography>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <Typography
                          variant="overline"
                          sx={{
                            color:
                              item.baseIata === flight.originIata
                                ? "success.main"
                                : "text.primary",
                          }}
                        >
                          {item.baseIata}
                        </Typography>
                      </TableCell>
                      <TableCell>
                        <CrewStatusChip status={item.status} />
                      </TableCell>
                      <TableCell>
                        <Stack
                          direction="row"
                          spacing={0.5}
                          useFlexGap
                          sx={{ flexWrap: "wrap" }}
                        >
                          {item.typeRatings.length === 0 ? (
                            <Typography variant="caption" sx={{ color: "text.secondary" }}>
                              —
                            </Typography>
                          ) : (
                            item.typeRatings.map((rating) => (
                              <Chip
                                key={rating}
                                size="small"
                                variant="outlined"
                                label={rating}
                                color={
                                  rating === flight.aircraft?.typeRating ? "primary" : "default"
                                }
                              />
                            ))
                          )}
                        </Stack>
                      </TableCell>
                      <TableCell>
                        <VerdictCell assessment={assessment} />
                      </TableCell>
                      <TableCell align="right">
                        <Button
                          size="small"
                          onClick={() => {
                            setChosen(item);
                            flow.review({ crewMemberId: item.crewMemberId, position });
                          }}
                        >
                          Review
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}

                {candidates.data && rows.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7}>
                      <Typography variant="body2" sx={{ color: "text.secondary", py: 2 }}>
                        {assessed.length === 0
                          ? `Nobody on the books can sit as ${label}.`
                          : hideRefused
                            ? "Nobody here the rules would accept. Show the ones they refuse to see why."
                            : "Nobody matches the search."}
                      </Typography>
                    </TableCell>
                  </TableRow>
                ) : null}
              </TableBody>
            </Table>
          </TableContainer>

          <Alert severity="info" variant="outlined" sx={{ mt: 2 }}>
            Everyone has been checked against this sector as the roster stands: type rating,
            required checks, absences, overlapping duties, the duty limit and where they will be
            when it reports. Review runs the same checks again at the moment of assignment, and
            nothing is written until the result is confirmed.
          </Alert>
        </DialogContent>
        <DialogActions>
          <Button onClick={onClose}>Close</Button>
        </DialogActions>
      </Dialog>

      {flow.payload && chosen ? (
        <MutationConfirmDialog
          open
          title={`Roster ${crewDisplayName(chosen)} on ${flight.flightNumber}?`}
          intentDescription={
            <Box component="span">
              {chosen.firstName} {chosen.lastName} ({CREW_RANK_LABELS[chosen.rank]}, based{" "}
              {chosen.baseIata}) flies {flight.flightNumber} {flight.originIata}–
              {flight.destinationIata} on {flight.serviceDate} as {label}, reporting{" "}
              {clock(flight.report)}.
            </Box>
          }
          preview={flow.preview}
          loading={flow.loading}
          blockedMessage={flow.blocked}
          confirmLabel="Assign"
          onCancel={flow.cancel}
          onConfirm={flow.confirm}
        />
      ) : null}
    </>
  );
}
