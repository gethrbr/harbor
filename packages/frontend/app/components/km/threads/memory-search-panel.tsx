/**
 * The search field on top of the Memory panel: asks Harbor's memory the way
 * an agent's prompt does (`memory-search.ts`) and lists what matched, each
 * with "Add to message" (a short line naming it, put in this chat's box,
 * never sent) and Open.
 */
import { useState } from "react";

import { ArrowUpRight, BookOpen, Lightbulb, Search } from "lucide-react";
import { Link } from "react-router";

import { KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

import { ROW, ROW_HOVER } from "./memory-card";
import {
  type MemoryHit,
  type MemorySearch,
  useMemorySearch,
} from "./memory-search";
import type { AgentThread } from "./model";
import { sendToChat } from "./scripts-model";
import { useHowTosHere } from "./work-here";

function HitRow({
  hit,
  onAdd,
}: {
  hit: MemoryHit;
  onAdd: (hit: MemoryHit) => void;
}): React.ReactElement {
  const Icon = hit.kind === "howto" ? BookOpen : Lightbulb;
  return (
    <li className={cn(ROW, ROW_HOVER, "items-start py-1.5")}>
      <Icon
        aria-hidden
        className="mt-[3px] size-3.5 flex-none text-text-tertiary"
      />
      <div className="min-w-0 flex-1">
        <p
          dir="auto"
          title={hit.text}
          className="line-clamp-2 text-xs leading-5 text-text-primary"
        >
          {hit.text}
        </p>
        <p className="truncate text-xs leading-5 text-text-tertiary">
          {hit.where}
        </p>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={() => onAdd(hit)}
        className={cn(
          "h-6 flex-none px-1.5 text-xs text-text-secondary opacity-0 transition-opacity duration-press focus-visible:opacity-100 group-hover/row:opacity-100",
          KM_FOCUS,
        )}
      >
        Add to message
      </Button>
      <Link
        to={hit.href}
        aria-label={`Open ${hit.text}`}
        className={cn(
          "grid size-6 flex-none place-items-center rounded-md text-text-tertiary opacity-0 transition-opacity duration-press hover:text-text-primary focus-visible:opacity-100 group-hover/row:opacity-100",
          KM_FOCUS,
        )}
      >
        <ArrowUpRight aria-hidden className="size-3.5" />
      </Link>
    </li>
  );
}

/** The list under the field, for its test. */
export function MemorySearchResults({
  search,
  onAdd,
}: {
  search: MemorySearch;
  onAdd: (hit: MemoryHit) => void;
}): React.ReactElement | null {
  if (search.state === "idle") return null;
  if (search.state === "loading") {
    return (
      <p className="py-1 text-xs leading-5 text-text-tertiary">
        {"Asking Harbor's memory…"}
      </p>
    );
  }
  if (search.state === "none") {
    return (
      <p className="py-1 text-xs leading-5 text-text-tertiary">{search.why}</p>
    );
  }
  if (search.hits.length === 0) {
    return (
      <p className="py-1 text-xs leading-5 text-text-tertiary">
        {"Nothing in Harbor's memory matches those words."}
      </p>
    );
  }
  return (
    <ul aria-label="Found in Harbor's memory" className="flex flex-col">
      {search.hits.map((hit) => (
        <HitRow key={hit.key} hit={hit} onAdd={onAdd} />
      ))}
    </ul>
  );
}

export function MemorySearchField({
  thread,
}: {
  thread: AgentThread;
}): React.ReactElement {
  const [words, setWords] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const howTos = useHowTosHere(thread.cwd, thread.repo);
  const search = useMemorySearch(words, thread.cwd, thread.vendor, howTos);
  const add = (hit: MemoryHit): void => {
    setNote(
      sendToChat(thread.id, hit.reference)
        ? "Added to your message."
        : "This chat's box is not open to add to.",
    );
  };
  return (
    <section aria-label="Search memory" className="flex flex-col gap-1.5">
      <div className="relative">
        <Search
          aria-hidden
          className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-text-tertiary"
        />
        <Input
          type="search"
          aria-label="Search Harbor's memory"
          placeholder="Search Harbor's memory"
          value={words}
          onChange={(event) => {
            setWords(event.target.value);
            setNote(null);
          }}
          className="h-8 bg-sidebar-accent/40 pl-8 text-xs md:text-xs"
        />
      </div>
      <MemorySearchResults search={search} onAdd={add} />
      {note && (
        <p role="status" className="text-xs leading-5 text-text-tertiary">
          {note}
        </p>
      )}
    </section>
  );
}
