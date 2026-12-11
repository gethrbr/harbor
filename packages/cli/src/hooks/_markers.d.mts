// Types for the direct import of this hook's functions in
// `__tests__/hook-markers.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

/** One session marker as written to disk. Fields beyond these are carried as they are. */
export interface SessionMarker {
  sessionId: string;
  createdAt: string;
  lastSeenAt: string;
  reported: boolean;
  signature?: unknown[];
  transcriptPath?: string;
  [field: string]: unknown;
}

export interface ListedMarker {
  sessionId: string;
  path: string;
  reported: boolean;
  createdAt: number;
  lastSeenAt: number;
  transcriptPath: string;
}

export interface RecallPatch {
  scanOffset?: number;
  deliveredAt?: string;
  redeliveryAttempts?: number;
  failureNoticedAt?: string;
  repairedAt?: string;
  barAt?: string | null;
  toolServedKeys?: string[];
  contextReset?: boolean;
}

export function markerPathFor(sessionId: string): string;
export function readMarker(path: string): SessionMarker | null;
export function writeMarker(sessionId: string, reported: boolean, signature?: unknown[] | null, transcriptPath?: string): void;
export function updateMarkerSignature(sessionId: string, signature: unknown): void;
export function updateMarkerEmptyAsk(sessionId: string, emptyAsk: unknown): void;
export function updateMarkerRecall(sessionId: string, patch: RecallPatch): void;
export function captureBarHeld(sessionId: string): boolean;
export function transcriptHostVersion(transcriptPath: unknown): [number, number, number] | null;
export function codexHeadless(transcriptPath: unknown): boolean;
export function versionAtLeast(version: unknown, floor: number[]): boolean;
export function touchMarker(sessionId: string): void;
export function updateMarkerReportKey(sessionId: string, reportKey: string): void;
export function markReported(sessionId: string, explicitPath?: string): void;
export function listMarkers(): ListedMarker[];
