// Types for the direct import of this hook's functions in
// `__tests__/hook-capture-pass.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export interface CaptureMarker {
  sessionId: string;
  createdAt?: string;
  firedAt?: string;
  retries?: number;
  rearmedAt?: string;
  settled?: boolean;
  liveScannedTo?: number;
}

export type RecordCallEvent =
  | { kind: 'call'; id: string }
  | { kind: 'result'; id: string; failed: boolean }
  | { kind: 'done'; failed: boolean };

export interface RuleFollowUp {
  anchored: boolean;
  landed: boolean;
  agentText: string;
}

export const CAPTURE_MAX_RETRIES: number;
export const CAPTURE_TRIGGER_SENTINEL: RegExp;
export const TOOL_REJECTED_RE: RegExp;
export function captureMarkerPathFor(sessionId: string): string;
export function hasCaptureMarker(sessionId: string): boolean;
export function readCaptureMarker(sessionId: string): CaptureMarker | null;
export function writeCaptureMarker(sessionId: string, retries?: number, rearmedAt?: string): void;
export function settleCaptureMarker(sessionId: string): void;
export function rearmCaptureMarker(sessionId: string, at?: string): void;
export function noteLiveScan(sessionId: string, scannedTo: number): void;
export function isCaptureTriggerPrompt(text: unknown): boolean;
export function codexMcpItem(payload: unknown): Record<string, unknown> | null;
export function codexItemFailed(item: Record<string, unknown>): boolean;
export function recordCallEvents(entry: unknown): RecordCallEvent[];
export function capturePassOutcome(transcriptPath: string, sinceMs?: number): 'landed' | 'rejected' | 'none' | 'unknown';
export function recordLandedAfterWork(
  transcriptPath: string,
  root: string,
  cwd: string,
  sinceMs?: number,
  options?: { prompts?: boolean },
): boolean;
export function ruleFollowUpScan(transcriptPath: string, quote: unknown, atMs?: number): RuleFollowUp;
export function endsOnQuestion(text: unknown): boolean;
export function waitsOnPerson(text: unknown): boolean;
export function lastAgentText(transcriptPath: string): string;
export function pruneCaptureMarkers(): void;
