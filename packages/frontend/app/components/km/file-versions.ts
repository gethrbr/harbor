/**
 * The versions Harbor keeps of an agent's file before every change it makes
 * (`harbor restore`), as the desktop app's bridge answers them. A plain
 * browser has no bridge, and no versions: they live on the Mac.
 */
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";

// The `harbor` bridge's type on `window`.
import "./bridge";

/** One kept version (desktop `versions-bridge.ts`). */
export interface KeptVersion {
  id: string;
  at: string;
  path: string;
  kind: "file" | "folder" | "absent";
  size: number | null;
  files: number | null;
  reason: string;
  /** The path holds exactly this version now. */
  current: boolean;
}

export type VersionsReply =
  | { ok: true; versions: KeptVersion[] }
  | { ok: false; error: string };

export interface RestoredFile {
  path: string;
  previous: string;
  changedSince: boolean;
}

export type RestoreReply =
  | { ok: true; restored: RestoredFile[] }
  | { ok: false; cancelled: true; error: string }
  | { ok: false; error: string };

export interface VersionsQuery {
  historyId?: string;
  path?: string;
}

/** The bridge calls; absent on a desktop app from before them. */
export interface VersionsBridge {
  fileVersions?(query: VersionsQuery): Promise<VersionsReply>;
  restoreVersions?(
    ids: string[],
    historyId: string | null,
  ): Promise<RestoreReply>;
}

/** The bridge, when this app can read and restore versions. */
export function versionsBridge(): Required<VersionsBridge> | null {
  // Read at call time, so a test can install or remove it.
  const bridge = typeof window === "undefined" ? undefined : window.harbor;
  const read = bridge?.fileVersions;
  const restore = bridge?.restoreVersions;
  if (!bridge || !read || !restore) return null;
  return {
    fileVersions: (query) => read.call(bridge, query),
    restoreVersions: (ids, historyId) => restore.call(bridge, ids, historyId),
  };
}

const versionsKey = (query: VersionsQuery): readonly unknown[] => [
  "km",
  "versions",
  query.historyId ?? null,
  query.path ?? null,
];

/** The kept versions for a change or a file; an error says why in plain words. */
export function useFileVersions(
  query: VersionsQuery | null,
): UseQueryResult<KeptVersion[]> {
  return useQuery({
    queryKey: versionsKey(query ?? {}),
    enabled: query !== null && versionsBridge() !== null,
    queryFn: async () => {
      const bridge = versionsBridge();
      if (!bridge || !query) return [];
      const reply = await bridge.fileVersions(query);
      if (!reply.ok) throw new Error(reply.error);
      return reply.versions;
    },
  });
}

/** Put versions back, after the app asks; every versions list is read again after. */
export function useRestoreVersions(): UseMutationResult<
  RestoreReply,
  Error,
  { ids: string[]; historyId: string | null }
> {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ ids, historyId }) => {
      const bridge = versionsBridge();
      if (!bridge)
        throw new Error("Restoring a file needs the Harbor desktop app.");
      return bridge.restoreVersions(ids, historyId);
    },
    onSettled: () =>
      void client.invalidateQueries({ queryKey: ["km", "versions"] }),
  });
}

/** "4,210 bytes", "3 files", "not there". */
export function versionSize(version: KeptVersion): string {
  if (version.kind === "absent") return "not there";
  if (version.kind === "folder") {
    const n = version.files ?? 0;
    return `${n.toLocaleString("en-US")} ${n === 1 ? "file" : "files"}`;
  }
  const n = version.size ?? 0;
  return `${n.toLocaleString("en-US")} ${n === 1 ? "byte" : "bytes"}`;
}
