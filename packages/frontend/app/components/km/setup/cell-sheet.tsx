/**
 * One cell, opened: exactly what one agent reads in one place. Each rules
 * file with its path and its rules under their headings, the files it does
 * not read, and how many notes and skills it has there, with links into the
 * lists. Read only: changing a rule happens in Knowledge. It opens in the
 * pane beside the list, the way every page opens a row (`side-pane.tsx`).
 */
import { Link } from "react-router";

import {
  PANE_ACTION,
  PaneBody,
  PaneFact,
  PaneFacts,
  PaneFooter,
  PaneSection,
  PaneSummary,
  PaneTitle,
} from "@/components/km/pane-frame";
import { SidePane } from "@/components/km/side-pane";
import { Button } from "@/components/ui/button";

import { AgentLogo } from "../agent-logo";
import { harborBridge } from "../bridge";
import { EVERYWHERE } from "../manager";
import { AGENTS } from "../model";
import { OpenFileButtons } from "../open-file";
import {
  KM_NAMES,
  missingPath,
  needsPath,
  placePath,
  skillsPath,
} from "../paths";
import { StateMark, hereLine, plural } from "./parts";
import {
  rulesByHeading,
  type SetupCell,
  type SetupFile,
  type SetupRow,
} from "./setup-model";

function summaryLine(cell: SetupCell, row: SetupRow): string {
  const name = AGENTS[cell.agent].name;
  if (cell.gap) return cell.gap.reason;
  if (cell.state === "all") {
    return `${name} gets all ${plural(cell.rules, "rule")} written for agents in ${row.name}.`;
  }
  return `Nothing is written here for agents to read.`;
}

function FileBlock({ file }: { file: SetupFile }): React.ReactElement {
  const bridge = harborBridge();
  return (
    <section
      aria-label={file.name}
      className="rounded-lg border border-border/70"
    >
      <header className="flex items-start gap-2 border-b border-border/70 px-3 py-2">
        <div className="min-w-0 flex-1">
          <h4 className="text-xs font-medium text-text-primary">
            {file.name}
            <span className="ml-2 tabular-nums text-text-tertiary">
              {plural(file.rules.length, "rule")}
            </span>
          </h4>
          <p className="mt-0.5 break-all font-mono text-[11px] leading-4 text-text-tertiary">
            {file.path}
          </p>
        </div>
        {bridge && <OpenFileButtons path={file.path} name={file.path} />}
      </header>
      <div className="grid gap-3 px-3 py-2.5">
        {rulesByHeading(file).map((group, index) => (
          <div key={`${group.heading ?? ""}-${index}`}>
            {group.heading && (
              <h5 className="mb-1 text-xs font-medium text-text-secondary">
                {group.heading}
              </h5>
            )}
            <ul className="grid list-disc gap-1 pl-4 marker:text-text-tertiary">
              {group.rules.map((rule) => (
                <li
                  key={rule.id}
                  className="text-xs leading-relaxed text-text-primary"
                >
                  {rule.text}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * One cell, opened in the pane beside the list (`side-pane.tsx`): what one
 * agent reads in one place.
 */
export function CellPane({
  cell,
  row,
  onClose,
}: {
  cell: SetupCell;
  row: SetupRow;
  onClose: () => void;
}): React.ReactElement {
  const name = AGENTS[cell.agent].name;
  const used = hereLine(cell.uses, row.id === EVERYWHERE);
  const gap = cell.gap;
  return (
    <SidePane
      label={`${name} in ${row.name}`}
      kind="What it reads"
      status={
        <span className="inline-flex items-center gap-1.5">
          <StateMark state={cell.state} />
          {row.name}
        </span>
      }
      mark={<AgentLogo id={cell.agent} size={16} />}
      onClose={onClose}
    >
      <PaneBody>
        <PaneTitle>
          {name} in {row.name}
        </PaneTitle>
        <PaneSummary>
          {summaryLine(cell, row)}
          {used && <span className="block text-text-tertiary">{used}</span>}
        </PaneSummary>

        <PaneSection
          title={
            cell.files.length > 0
              ? `Reads ${plural(cell.files.length, "file")}`
              : "Reads no rules file here"
          }
        >
          <div className="grid gap-3">
            {cell.files.map((file) => (
              <FileBlock key={file.path} file={file} />
            ))}
          </div>
        </PaneSection>

        {gap && gap.files.length > 0 && (
          <PaneSection title="Doesn’t read">
            <ul className="grid gap-2">
              {gap.files.map((file) => (
                <li
                  key={file.path}
                  className="flex items-start gap-2 rounded-lg border border-dashed border-border px-3 py-2"
                >
                  <StateMark state="gap" className="mt-0.5" />
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-text-primary">
                      {file.name}
                      <span className="ml-2 tabular-nums text-text-tertiary">
                        {plural(file.rules.length, "rule")}
                      </span>
                    </p>
                    <p className="mt-0.5 break-all font-mono text-[11px] leading-4 text-text-tertiary">
                      {file.path}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          </PaneSection>
        )}

        <PaneSection title="Also here">
          <PaneFacts className="mt-0 border-t-0 pt-0">
            <PaneFact label="Learnings">
              {cell.harborRules > 0
                ? `${plural(cell.harborRules, "learning")}, every agent gets them`
                : "None"}
            </PaneFact>
            <PaneFact label="Agent memory">
              {cell.notes > 0 ? (
                <Link
                  to={placePath(row.id, "notes")}
                  className="tabular-nums underline-offset-4 hover:underline"
                >
                  {plural(cell.notes, "memory", "memories")}
                </Link>
              ) : (
                "None"
              )}
            </PaneFact>
            <PaneFact label="Skills">
              {cell.skills > 0 ? (
                <Link
                  to={skillsPath({
                    agent: cell.agent,
                    repoId: row.id === EVERYWHERE ? null : row.id,
                  })}
                  className="tabular-nums underline-offset-4 hover:underline"
                >
                  {plural(cell.skills, "skill")}
                  {cell.unusedSkills > 0 &&
                    `, ${cell.unusedSkills.toLocaleString("en-US")} not used in 30 days`}
                </Link>
              ) : (
                "None"
              )}
            </PaneFact>
          </PaneFacts>
        </PaneSection>
      </PaneBody>
      {gap && (
        <PaneFooter>
          <Button asChild size="sm" className={PANE_ACTION}>
            <Link
              to={
                gap.findingId
                  ? needsPath(gap.findingId)
                  : missingPath(cell.agent, row.id)
              }
            >
              {gap.findingId
                ? `Fix it in ${KM_NAMES.toFix}`
                : `See the ${plural(gap.missed, "rule")} ${name} misses`}
            </Link>
          </Button>
        </PaneFooter>
      )}
    </SidePane>
  );
}
