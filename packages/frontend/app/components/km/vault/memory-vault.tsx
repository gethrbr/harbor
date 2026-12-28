/**
 * Obsidian-style Memory Vault (`/knowledge`).
 *
 * Two calm panes:
 *  - Left: collapsible project & Global folder tree with instant search and `+` New rule.
 *  - Right: clean readable note canvas for the selected file/Learnings, with quick Edit,
 *    Copy, Delete, Open file, Graph jump, and the slide-in `RulePanel` for full actions.
 */
import { useEffect, useMemo, useRef, useState } from "react";

import {
  AlertTriangle,
  BookOpen,
  ChevronRight,
  Copy,
  ExternalLink,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  History,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { Link } from "react-router";
import { toast } from "sonner";

import { AgentLogo } from "@/components/km/agent-logo";
import { harborBridge } from "@/components/km/bridge";
import { EmptyState } from "@/components/km/empty-state";
import { AGENTS, type ItemFlag } from "@/components/km/model";
import { KM_FOCUS } from "@/components/km/parts";
import { KM_PATHS } from "@/components/km/paths";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import type {
  AgentId,
  Finding,
  KnowledgeItemView,
} from "@/lib/api/knowledge-contract";
import { isOverlayOpen, isPlainKeyContext } from "@/lib/keyboard";
import { cn } from "@/lib/utils";

import {
  buildVaultTree,
  type VaultDoc,
  type VaultDocKind,
  type VaultFolder,
} from "./vault-model";

const DOC_ICON: Record<
  VaultDocKind,
  React.ComponentType<{ className?: string }>
> = {
  learnings: Sparkles,
  rules: FileText,
  notes: BookOpen,
  skills: Wrench,
};

function shortPath(path: string): string {
  return path.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}

function defaultDocId(
  folders: readonly VaultFolder[],
  preferredKind: VaultDocKind | null,
  selectedItemId: string | null,
): string | null {
  if (selectedItemId) {
    for (const folder of folders) {
      for (const doc of folder.docs) {
        if (doc.items.some((item) => item.id === selectedItemId)) return doc.id;
      }
    }
  }
  if (preferredKind) {
    for (const folder of folders) {
      const match = folder.docs.find((doc) => doc.kind === preferredKind);
      if (match) return match.id;
    }
  }
  return folders[0]?.docs[0]?.id ?? null;
}

export interface MemoryVaultProps {
  items: readonly KnowledgeItemView[];
  findings: readonly Finding[];
  repoNames: ReadonlyMap<string, string>;
  repoPaths?: ReadonlyMap<string, string>;
  solo?: boolean;
  pickedRepo: string | null;
  preferredKind: VaultDocKind | null;
  selectedId: string | null;
  busy: boolean;
  canDelete: (item: KnowledgeItemView) => boolean;
  onSelectItem: (item: KnowledgeItemView) => void;
  onEditItem: (item: KnowledgeItemView) => void;
  onAddRule: (context: {
    repoId: string | null;
    where: "harbor" | "file";
    initialText: string;
  }) => void;
  onDeleteItem: (item: KnowledgeItemView) => void;
  onOpenGraph: (repoId: string | null) => void;
}

export function MemoryVault({
  items,
  findings,
  repoNames,
  repoPaths,
  solo = false,
  pickedRepo,
  preferredKind,
  selectedId,
  busy,
  canDelete,
  onSelectItem,
  onEditItem,
  onAddRule,
  onDeleteItem,
  onOpenGraph,
}: MemoryVaultProps): React.ReactElement {
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  const { folders, docsById, flags } = useMemo(
    () =>
      buildVaultTree({
        items,
        findings,
        repoNames,
        repoPaths,
        solo,
        pickedRepo,
        query,
      }),
    [items, findings, repoNames, repoPaths, solo, pickedRepo, query],
  );

  // Track explicitly collapsed folders so every project opens expanded by default (like Obsidian).
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [activeDocId, setActiveDocId] = useState<string | null>(() =>
    defaultDocId(folders, preferredKind, selectedId),
  );

  // Keep a valid document selected whenever filters, project, or URL selection change.
  const activeDoc: VaultDoc | null =
    (activeDocId ? docsById.get(activeDocId) : undefined) ??
    (() => {
      const fallback = defaultDocId(folders, preferredKind, selectedId);
      return fallback ? (docsById.get(fallback) ?? null) : null;
    })();

  // Only snap activeDocId when `selectedId` changes to a new non-null item, so clicking
  // another document in the Vault explorer works even while RulePanel is open.
  const prevSelectedIdRef = useRef<string | null>(selectedId);
  useEffect(() => {
    if (selectedId === prevSelectedIdRef.current) return;
    prevSelectedIdRef.current = selectedId;
    if (!selectedId) return;
    const owner = defaultDocId(folders, null, selectedId);
    if (owner) setActiveDocId(owner);
  }, [selectedId, folders]);

  // When the picked project or preferred kind changes (e.g. via sidebar picker or deep link),
  // jump cleanly to that project's / kind's default doc.
  const prevScopeRef = useRef<{
    pickedRepo: string | null;
    preferredKind: VaultDocKind | null;
  }>({ pickedRepo, preferredKind });
  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev.pickedRepo === pickedRepo && prev.preferredKind === preferredKind)
      return;
    prevScopeRef.current = { pickedRepo, preferredKind };
    const nextDoc = defaultDocId(folders, preferredKind, null);
    setActiveDocId(nextDoc);
  }, [pickedRepo, preferredKind, folders]);

  // Keyboard shortcuts: `/` focuses vault search, `n` adds a new rule in the open doc.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (
        event.defaultPrevented ||
        isOverlayOpen() ||
        !isPlainKeyContext(event)
      )
        return;
      if (event.key === "/") {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (event.key === "n" || event.key === "N") {
        event.preventDefault();
        onAddRule({
          repoId: activeDoc?.repoId ?? pickedRepo,
          where: activeDoc?.kind === "rules" ? "file" : "harbor",
          initialText: query.trim(),
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeDoc, pickedRepo, query, onAddRule]);

  const toggleFolder = (folderId: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  };

  const openDiskFile = (path: string): void => {
    const bridge = harborBridge();
    if (!bridge?.openPath) return;
    bridge.openPath(path);
  };

  const copyText = (text: string): void => {
    void navigator.clipboard?.writeText(text).then(
      () => toast.success("Copied to clipboard"),
      () => undefined,
    );
  };

  const hasDesktopOpen = Boolean(harborBridge()?.openPath);

  if (items.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-8">
        <EmptyState
          icon={Sparkles}
          title="Your memory vault is empty"
          description="Add a rule or run a session in any project. Harbor collects every learning, rules file, note, and skill here."
          action={
            <Button
              size="sm"
              onClick={() =>
                onAddRule({
                  repoId: pickedRepo,
                  where: "harbor",
                  initialText: "",
                })
              }
            >
              <Plus className="size-3.5" />
              New rule
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div
      data-memory-vault=""
      className="flex min-h-0 flex-1 overflow-hidden bg-background"
    >
      {/* Left pane: Obsidian-style vault file tree */}
      <aside
        aria-label="Vault explorer"
        className="flex w-[264px] shrink-0 flex-col border-r border-border bg-sidebar/30"
      >
        <div className="flex items-center gap-1.5 border-b border-border px-2.5 py-2">
          <div className="relative flex min-w-0 flex-1 items-center">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-2 size-3.5 text-text-tertiary"
            />
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search vault… (/)"
              aria-label="Search vault"
              className={cn(
                "h-7 w-full rounded-md bg-muted/50 pl-7 pr-6 text-xs text-text-primary placeholder:text-text-tertiary focus:bg-muted focus:outline-none",
                KM_FOCUS,
              )}
            />
            {query !== "" && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setQuery("")}
                className="absolute right-1.5 rounded p-0.5 text-text-tertiary hover:text-text-primary"
              >
                <X className="size-3" />
              </button>
            )}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            title="New rule (N)"
            aria-label="New rule"
            className="size-7 shrink-0 text-text-secondary hover:text-text-primary"
            onClick={() =>
              onAddRule({
                repoId: activeDoc?.repoId ?? pickedRepo,
                where: activeDoc?.kind === "rules" ? "file" : "harbor",
                initialText: query.trim(),
              })
            }
          >
            <Plus className="size-3.5" />
          </Button>
        </div>

        <ScrollArea className="min-h-0 flex-1">
          <nav aria-label="Vault folders" className="space-y-1 p-2">
            {folders.length === 0 ? (
              <p className="px-2 py-6 text-center text-xs text-text-tertiary">
                No matches for &ldquo;{query}&rdquo;
              </p>
            ) : (
              folders.map((folder) => {
                const isOpen = query !== "" || !collapsed.has(folder.id);
                const FolderIcon = isOpen ? FolderOpen : Folder;
                return (
                  <div key={folder.id} className="select-none">
                    <button
                      type="button"
                      onClick={() => toggleFolder(folder.id)}
                      aria-expanded={isOpen}
                      className={cn(
                        "flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs font-medium text-text-secondary transition-colors hover:bg-sidebar-accent/70 hover:text-text-primary",
                        KM_FOCUS,
                      )}
                    >
                      <ChevronRight
                        aria-hidden
                        className={cn(
                          "size-3 shrink-0 text-text-tertiary transition-transform duration-150",
                          isOpen && "rotate-90",
                        )}
                      />
                      <FolderIcon
                        aria-hidden
                        className="size-3.5 shrink-0 text-text-tertiary"
                      />
                      <span className="min-w-0 flex-1 truncate">
                        {folder.label}
                      </span>
                      <span className="text-[11px] tabular-nums text-text-tertiary">
                        {folder.totalItems}
                      </span>
                    </button>

                    {isOpen && (
                      <div className="mt-0.5 space-y-px pl-4">
                        {folder.docs.map((doc) => {
                          const Icon = DOC_ICON[doc.kind];
                          const active = activeDoc?.id === doc.id;
                          return (
                            <button
                              key={doc.id}
                              type="button"
                              onClick={() => setActiveDocId(doc.id)}
                              aria-current={active ? "page" : undefined}
                              className={cn(
                                "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors",
                                active
                                  ? "bg-sidebar-accent font-medium text-text-primary"
                                  : "text-text-secondary hover:bg-sidebar-accent/50 hover:text-text-primary",
                                KM_FOCUS,
                              )}
                            >
                              <Icon
                                aria-hidden
                                className={cn(
                                  "size-3.5 shrink-0",
                                  active
                                    ? "text-text-primary"
                                    : "text-text-tertiary",
                                )}
                              />
                              <span className="min-w-0 flex-1 truncate">
                                {doc.title}
                              </span>
                              {doc.problemCount > 0 && (
                                <span
                                  title={`${doc.problemCount} issue${doc.problemCount === 1 ? "" : "s"}`}
                                  className="size-1.5 shrink-0 rounded-full bg-status-warning"
                                />
                              )}
                              <span className="text-[11px] tabular-nums text-text-tertiary">
                                {doc.items.length}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </nav>
        </ScrollArea>

        {/* Quiet footer links for secondary tools so top header stays clutter-free */}
        <div className="flex items-center justify-between gap-1 border-t border-border px-2.5 py-2 text-[11px] text-text-tertiary">
          <Link
            to={KM_PATHS.history}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-sidebar-accent hover:text-text-primary"
          >
            <History className="size-3" />
            <span>Changes</span>
          </Link>
          <Link
            to={KM_PATHS.tools}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-sidebar-accent hover:text-text-primary"
          >
            <Wrench className="size-3" />
            <span>Tools</span>
          </Link>
          <Link
            to={KM_PATHS.handoffs}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-sidebar-accent hover:text-text-primary"
          >
            <GitBranch className="size-3" />
            <span>Handoffs</span>
          </Link>
        </div>
      </aside>

      {/* Right pane: clean Obsidian note canvas */}
      <section
        aria-label="Vault document"
        className="flex min-w-0 flex-1 flex-col overflow-hidden"
      >
        {activeDoc ? (
          <>
            <header className="flex flex-none items-center justify-between gap-4 border-b border-border px-8 py-4">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-xs text-text-tertiary">
                  <span>{activeDoc.folderLabel}</span>
                  <span>/</span>
                  <span className="truncate font-mono text-[11px]">
                    {activeDoc.path
                      ? shortPath(activeDoc.path)
                      : activeDoc.title}
                  </span>
                </div>
                <div className="mt-1 flex items-center gap-3">
                  <h1 className="truncate text-lg font-semibold tracking-tight text-text-primary">
                    {activeDoc.title}
                  </h1>
                  <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] tabular-nums text-text-secondary">
                    {activeDoc.items.length}{" "}
                    {activeDoc.items.length === 1 ? "entry" : "entries"}
                  </span>
                  {activeDoc.agents.length > 0 && (
                    <div
                      className="flex items-center gap-1"
                      aria-label={`Read by ${activeDoc.agents.map((a) => AGENTS[a].name).join(", ")}`}
                    >
                      {activeDoc.agents.map((agent: AgentId) => (
                        <span
                          key={agent}
                          title={`Read by ${AGENTS[agent].name}`}
                          className="inline-flex items-center"
                        >
                          <AgentLogo id={agent} size={14} />
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {activeDoc.path && hasDesktopOpen && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 gap-1 px-2.5 text-xs text-text-secondary"
                    onClick={() => openDiskFile(activeDoc.path!)}
                  >
                    <ExternalLink className="size-3" />
                    Open file
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2.5 text-xs text-text-secondary"
                  onClick={() => onOpenGraph(activeDoc.repoId)}
                >
                  Graph
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="h-7 gap-1 px-2.5 text-xs"
                  onClick={() =>
                    onAddRule({
                      repoId: activeDoc.repoId,
                      where: activeDoc.kind === "rules" ? "file" : "harbor",
                      initialText: "",
                    })
                  }
                >
                  <Plus className="size-3" />
                  Add rule
                </Button>
              </div>
            </header>

            <ScrollArea className="min-h-0 flex-1">
              <div className="mx-auto max-w-3xl space-y-2 px-8 py-6">
                {activeDoc.items.map((item) => {
                  const isSelected = item.id === selectedId;
                  const flag: ItemFlag | undefined = flags.get(item.id);
                  const body = item.said ?? item.text;
                  return (
                    <article
                      key={item.id}
                      className={cn(
                        "group relative rounded-lg border transition-colors",
                        isSelected
                          ? "border-foreground/25 bg-muted/50"
                          : "border-transparent bg-card/40 hover:border-border hover:bg-card/80",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectItem(item)}
                        className={cn(
                          "block w-full rounded-lg px-4 pb-8 pt-3 text-left",
                          KM_FOCUS,
                        )}
                      >
                        <p className="whitespace-pre-wrap text-[14px] leading-relaxed text-text-primary">
                          {body}
                        </p>
                      </button>

                      <div className="pointer-events-none absolute inset-x-4 bottom-2.5 flex items-center justify-between gap-3">
                        <div className="flex min-w-0 flex-wrap items-center gap-2 text-[11px] text-text-tertiary">
                          {activeDoc.path &&
                            item.source.line !== null &&
                            item.source.line > 0 && (
                              <span className="font-mono">
                                L{item.source.line}
                              </span>
                            )}
                          {item.topic && item.topic !== "Other" && (
                            <span className="rounded bg-muted/70 px-1.5 py-0.5 text-text-secondary">
                              {item.topic}
                            </span>
                          )}
                          {typeof item.usedCount === "number" &&
                            item.usedCount > 0 && (
                              <span>Used {item.usedCount}×</span>
                            )}
                          {flag && (
                            <span className="inline-flex items-center gap-1 rounded bg-status-warning/15 px-1.5 py-0.5 text-status-warning">
                              <AlertTriangle className="size-3" />
                              <span>{flag.label}</span>
                            </span>
                          )}
                        </div>

                        <div className="pointer-events-auto flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                          {item.source.kind !== "skill" && (
                            <button
                              type="button"
                              title="Edit"
                              aria-label="Edit rule"
                              onClick={() => onEditItem(item)}
                              className="rounded p-1 text-text-tertiary hover:bg-muted hover:text-text-primary"
                            >
                              <Pencil className="size-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            title="Copy"
                            aria-label="Copy rule"
                            onClick={() => copyText(body)}
                            className="rounded p-1 text-text-tertiary hover:bg-muted hover:text-text-primary"
                          >
                            <Copy className="size-3.5" />
                          </button>
                          {canDelete(item) && (
                            <button
                              type="button"
                              title="Delete"
                              aria-label="Delete rule"
                              disabled={busy}
                              onClick={() => onDeleteItem(item)}
                              className="rounded p-1 text-text-tertiary hover:bg-destructive/15 hover:text-destructive disabled:opacity-40"
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            </ScrollArea>
          </>
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center p-8 text-sm text-text-tertiary">
            Select a note or file from your vault.
          </div>
        )}
      </section>
    </div>
  );
}
