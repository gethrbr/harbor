// Types for the direct import of this hook's functions in
// `__tests__/hook-fire-drain.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export interface OutgoingFire {
  candidateKey: string;
  program: string;
  via: string;
  sessionId: string | null;
  fireId?: string;
  firedAt: string;
  targetClass: string | null;
  operandCount: number;
  mode: 'OBSERVE' | 'HOLD' | 'BLOCK';
  localMode?: 'OBSERVE' | 'HOLD' | 'BLOCK';
  exceptionReason?: string;
  agent?: string;
  machineKey?: string;
}

export type PostAnswer = 'sent' | 'rejected' | { kind: 'unsupported' | 'error'; message: string; refused?: boolean };

export type DrainResult =
  | { kind: 'idle' }
  | { kind: 'drained'; sent: number; skipped: number; rejected: number }
  | { kind: 'unsupported'; queued: number }
  | { kind: 'error'; message: string; queued: number };

export interface DrainIo {
  firesPath: string;
  sendingPath: string;
  post: (originUrl: string, fires: OutgoingFire[]) => Promise<PostAnswer>;
  withLock: (path: string, critical: () => Promise<DrainResult>) => Promise<DrainResult>;
}

export const BUCKETS: string[];
export const REFUSED_HOLD_MS: number;

export function wireServerName(program: string): string;
export function wireVia(via: string): string;
export function toOutgoingFire(row: unknown): OutgoingFire | null;
export function groupByOrigin(lines: string[]): { batches: Map<string, OutgoingFire[]>; skipped: number };
export function answerForStatus(status: number): PostAnswer;
export function drainFireQueue(io: DrainIo): Promise<DrainResult>;
