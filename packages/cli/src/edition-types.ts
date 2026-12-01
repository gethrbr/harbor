import type { Endpoints } from './endpoints.js';

export interface CommandOptions {
  readonly cwd: string;
  readonly flags: Record<string, string | boolean | undefined>;
  readonly output: (data: unknown, line: string) => void;
}

export interface InitCommandOptions extends CommandOptions {
  readonly endpoints: Endpoints;
  readonly local: boolean;
}

export interface SignInOptions {
  readonly local?: boolean;
  readonly workspaceId?: string;
}

