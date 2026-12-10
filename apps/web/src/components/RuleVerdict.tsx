import { Chip, Stack, Tooltip, Typography } from "@mui/material";
import type { MutationPreview, RuleFinding } from "@airsoko/contracts";
import { BlockIcon, CheckCircleIcon, WarningAmberIcon } from "./icons.tsx";

/**
 * A preview read the way the confirmation reads it, in the space of a table cell.
 *
 * Both pickers -- an airframe for a sector, a person for a seat -- show every
 * option already judged by the server, and they should say it the same way:
 * clear, the warnings that would need acknowledging, or the conflicts that
 * refuse it, by name.
 */

export type Verdict = "clear" | "warnings" | "blocked";

export interface Assessment {
  verdict: Verdict;
  blocking: RuleFinding[];
  warnings: RuleFinding[];
}

export function assess(preview: MutationPreview): Assessment {
  return assessFindings(preview.findings);
}

export function assessFindings(findings: readonly RuleFinding[]): Assessment {
  const blocking = findings.filter((finding) => finding.severity === "blocking");
  const warnings = findings.filter((finding) => finding.severity === "warning");
  const verdict: Verdict =
    blocking.length > 0 ? "blocked" : warnings.length > 0 ? "warnings" : "clear";
  return { verdict, blocking, warnings };
}

/** Findings named on the row before the rest are folded into a count. */
const NAMED_FINDINGS = 3;

export function VerdictCell({
  assessment,
  named: namedLimit = NAMED_FINDINGS,
}: {
  assessment: Assessment;
  named?: number;
}) {
  const { verdict, blocking, warnings } = assessment;
  // Conflicts first: they are why the option is off the table, and the
  // warnings would only matter once they were gone.
  //
  // One line per distinct title. A refusal raised once per leg of a turn
  // names the leg in its detail, which the row has no room for: two rows
  // reading "YU-APE is stored" would say nothing the first did not. The
  // detail of each is still in the confirmation, where there is room.
  const named = [...blocking, ...warnings].filter(
    (finding, index, all) => all.findIndex((other) => other.title === finding.title) === index,
  );

  return (
    <Stack spacing={0.5} sx={{ alignItems: "flex-start" }}>
      {verdict === "blocked" ? (
        <Chip
          size="small"
          color="error"
          icon={<BlockIcon />}
          label={`${blocking.length} ${blocking.length === 1 ? "conflict" : "conflicts"}`}
        />
      ) : verdict === "warnings" ? (
        <Chip
          size="small"
          color="warning"
          icon={<WarningAmberIcon />}
          label={`${warnings.length} ${warnings.length === 1 ? "warning" : "warnings"}`}
        />
      ) : (
        <Chip
          size="small"
          color="success"
          variant="outlined"
          icon={<CheckCircleIcon />}
          label="Clear"
        />
      )}
      <FindingLines findings={named} limit={namedLimit} />
    </Stack>
  );
}

/** Each finding's title, its detail a hover away, coloured by severity. */
export function FindingLines({
  findings,
  limit = Number.POSITIVE_INFINITY,
}: {
  findings: readonly RuleFinding[];
  limit?: number;
}) {
  return (
    <>
      {findings.slice(0, limit).map((finding, index) => (
        <Tooltip key={`${finding.code}-${index}`} title={finding.detail} placement="top-start">
          <Typography
            variant="caption"
            sx={{
              color: finding.severity === "blocking" ? "error.main" : "warning.main",
              cursor: "help",
              lineHeight: 1.3,
            }}
          >
            {finding.title}
          </Typography>
        </Tooltip>
      ))}
      {findings.length > limit ? (
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          and {findings.length - limit} more
        </Typography>
      ) : null}
    </>
  );
}
