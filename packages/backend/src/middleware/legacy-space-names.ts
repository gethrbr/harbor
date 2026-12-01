import type { NextFunction, Request, Response } from 'express';

/**
 * `project` is the older name of a Space.
 * Released clients still send the old names: the 0.6.x CLI posts a repo
 * binding's `projectId` and a rule's `projectIds`, and an MCP server pod from
 * before the deploy forwards `projectId`. Each old name in the body or the
 * query string is moved to its new one here, once, so no handler or schema
 * needs to know the old names. A new name the request also sends wins.
 *
 * Top-level keys only: a nested `projectId` belongs to whoever owns that
 * object (a GitLab or Jira payload), not to Harbor.
 */
const LEGACY_REQUEST_KEYS: ReadonlyArray<
  readonly [legacy: string, current: string]
> = [
  ['projectId', 'spaceId'],
  ['projectIds', 'spaceIds'],
  ['manageProjectId', 'manageSpaceId'],
];

function renameLegacyKeys(target: unknown): void {
  if (typeof target !== 'object' || target === null || Array.isArray(target))
    return;
  const fields = target as Record<string, unknown>;
  for (const [legacy, current] of LEGACY_REQUEST_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(fields, legacy)) continue;
    if (!Object.prototype.hasOwnProperty.call(fields, current)) {
      fields[current] = fields[legacy];
    }
    delete fields[legacy];
  }
}

export function legacySpaceNames(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  renameLegacyKeys(req.body);
  renameLegacyKeys(req.query);
  next();
}

/** Each new name a response carries, and the old name a released client reads. */
const LEGACY_RESPONSE_KEYS: ReadonlyArray<
  readonly [current: string, legacy: string]
> = [
  ['spaceId', 'projectId'],
  ['spaceIds', 'projectIds'],
  ['space', 'project'],
];

/** Deep enough for `{ success, data: [{ space: { name } }] }`, shallow enough to stay cheap. */
const MAX_DEPTH = 6;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function addLegacyKeys(value: unknown, depth: number): void {
  if (depth > MAX_DEPTH) return;
  if (Array.isArray(value)) {
    for (const item of value) addLegacyKeys(item, depth + 1);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [current, legacy] of LEGACY_RESPONSE_KEYS) {
    if (
      Object.prototype.hasOwnProperty.call(value, current) &&
      !Object.prototype.hasOwnProperty.call(value, legacy)
    ) {
      value[legacy] = value[current];
    }
  }
  for (const child of Object.values(value)) addLegacyKeys(child, depth + 1);
}

/**
 * For the responses a released client reads by the old names (the 0.6.x CLI
 * and its hooks: repo bindings, rules, memories, how-tos, review items,
 * guardrails, loop metrics), every `spaceId` / `spaceIds` / `space` in the
 * JSON is sent again as `projectId` / `projectIds` / `project`. Mounted on
 * those routers only, so other responses carry only the new names.
 */
export function keepProjectNames(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  const json = res.json.bind(res);
  res.json = (body?: unknown) => {
    addLegacyKeys(body, 0);
    return json(body);
  };
  next();
}
