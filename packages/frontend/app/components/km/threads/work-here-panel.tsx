/**
 * The Memory panel's "How-tos here" and "<Agent>'s skills here": what the
 * agent can open or load in this chat's folder, one line each, a click away
 * from its own page. Hidden while there is nothing to list.
 */
import { useState } from "react";

import { BookOpen, Blocks, ChevronDown } from "lucide-react";
import { Link } from "react-router";

import { KM_FOCUS } from "@/components/km/parts";
import { skillsPath } from "@/components/km/paths";
import { skillTitle } from "@/components/km/skills";
import type { AgentId, SkillView } from "@/lib/api/knowledge-contract";
import { howToPath } from "@/lib/constants/routes";
import { cn } from "@/lib/utils";

import { firstLine } from "./folder-memory";
import { ROW, ROW_HOVER, Section } from "./memory-card";
import { agentIdOf, agentName, type AgentThread } from "./model";
import { type HowToHere, useHowTosHere, useSkillsHere } from "./work-here";

/** How many lines show before "Show all". */
const FIRST = 3;

/** The Skills list for the agent and project, with this skill's pane open. */
export function skillPath(skill: SkillView, repoId: string | null): string {
  const list = skillsPath({ agent: skill.agent, repoId });
  return `${list}&skill=${encodeURIComponent(skill.path)}`;
}

/** One line that opens its page: a mark, the name, then a quieter line under it. */
function LinkRow({
  to,
  icon: Icon,
  name,
  line,
}: {
  to: string;
  icon: React.ComponentType<{ className?: string }>;
  name: string;
  line: string | null;
}): React.ReactElement {
  return (
    <li>
      <Link
        to={to}
        title={line ? `${name}: ${line}` : name}
        className={cn(
          ROW,
          ROW_HOVER,
          "w-[calc(100%+1rem)] items-start py-1.5",
          KM_FOCUS,
        )}
      >
        <Icon
          aria-hidden
          className="mt-[3px] size-3.5 flex-none text-text-tertiary"
        />
        <span className="min-w-0 flex-1">
          <span
            dir="auto"
            className="block truncate text-xs leading-5 text-text-secondary group-hover/row:text-text-primary"
          >
            {name}
          </span>
          {line && (
            <span
              dir="auto"
              className="block truncate text-xs leading-5 text-text-tertiary"
            >
              {line}
            </span>
          )}
        </span>
      </Link>
    </li>
  );
}

/** "Show all 7" under a list longer than its first lines, "Show fewer" once open. */
function ShowAll({
  count,
  all,
  onToggle,
}: {
  count: number;
  all: boolean;
  onToggle: () => void;
}): React.ReactElement {
  return (
    <li>
      <button
        type="button"
        aria-expanded={all}
        onClick={onToggle}
        className={cn(
          ROW,
          ROW_HOVER,
          "w-[calc(100%+1rem)] text-xs text-text-tertiary hover:text-text-secondary",
          KM_FOCUS,
        )}
      >
        <ChevronDown
          aria-hidden
          className={cn(
            "size-3.5 flex-none transition-transform duration-press",
            all && "rotate-180",
          )}
        />
        {all ? "Show fewer" : `Show all ${count.toLocaleString("en-US")}`}
      </button>
    </li>
  );
}

export function HowTosSection({
  howTos,
}: {
  howTos: readonly HowToHere[];
}): React.ReactElement | null {
  const [all, setAll] = useState(false);
  if (howTos.length === 0) return null;
  const shown = all ? howTos : howTos.slice(0, FIRST);
  return (
    <Section title="How-tos here" count={howTos.length}>
      {shown.map((howTo) => (
        <LinkRow
          key={howTo.id}
          to={howToPath(howTo.id)}
          icon={BookOpen}
          name={howTo.title}
          line={firstLine(howTo.whenToUse) || null}
        />
      ))}
      {howTos.length > FIRST && (
        <ShowAll
          count={howTos.length}
          all={all}
          onToggle={() => setAll((open) => !open)}
        />
      )}
    </Section>
  );
}

export function SkillsSection({
  agent,
  skills,
  repoId,
}: {
  /** The agent's name, as the section's title says it. */
  agent: string;
  skills: readonly SkillView[];
  repoId: string | null;
}): React.ReactElement | null {
  const [all, setAll] = useState(false);
  if (skills.length === 0) return null;
  const shown = all ? skills : skills.slice(0, FIRST);
  return (
    <Section title={`${agent}'s skills here`} count={skills.length}>
      {shown.map((skill) => (
        <LinkRow
          key={skill.path}
          to={skillPath(skill, repoId)}
          icon={Blocks}
          name={skillTitle(skill.name)}
          line={skill.description ? firstLine(skill.description) : null}
        />
      ))}
      {skills.length > FIRST && (
        <ShowAll
          count={skills.length}
          all={all}
          onToggle={() => setAll((open) => !open)}
        />
      )}
    </Section>
  );
}

/** Both sections for one chat, from the lists the app already holds. */
export function WorkHere({
  thread,
}: {
  thread: AgentThread;
}): React.ReactElement {
  const agentId: AgentId | null = agentIdOf(thread.vendor);
  const howTos = useHowTosHere(thread.cwd, thread.repo);
  const { skills, repoId } = useSkillsHere(thread.cwd, agentId);
  return (
    <>
      <HowTosSection key={`howtos-${thread.id}`} howTos={howTos} />
      <SkillsSection
        key={`skills-${thread.id}`}
        agent={agentName(thread.vendor)}
        skills={skills}
        repoId={repoId}
      />
    </>
  );
}
