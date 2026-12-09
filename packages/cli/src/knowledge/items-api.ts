// The knowledge manager's item and skill routes, as the CLI calls them: the
// same `/knowledge/items*` and `/knowledge/skills*` routes the app's
// Instructions, Memory and Skills pages call, with this machine's saved
// runner token. `harbor instructions`, `harbor memory` and `harbor skills`
// use these; their tests mock this module, and nothing here holds state.

import type { Session } from '../console-api.js';
import { knowledgeCall as call } from './app-api.js';
import type {
  EditAppliedResponse,
  ItemBulkBody,
  ItemCreateBody,
  ItemEditBody,
  ItemRelocateBody,
  ItemRelocateResponse,
  ItemWriteResponse,
  KnowledgeItemView,
  KnowledgeSummary,
  SkillCreateBody,
  SkillEditBody,
  SkillFileResponse,
  SkillMoveBody,
  SkillRemoveBody,
  SkillSettingBody,
  SkillView,
} from './contract.js';

const list = <T>(rows: unknown): T[] => (Array.isArray(rows) ? (rows as T[]) : []);

/** An answer with its file changes, whatever an older server left out. */
function written(answer: Partial<ItemWriteResponse> | null): ItemWriteResponse {
  return {
    changes: list(answer?.changes),
    historyId: answer?.historyId ?? null,
    editId: answer?.editId ?? null,
  };
}

const at = (id: string): string => `/items/${encodeURIComponent(id)}`;

export async function listItems(s: Session): Promise<KnowledgeItemView[]> {
  return list<KnowledgeItemView>(await call<unknown>(s, '/items')).filter((i) => typeof i?.id === 'string');
}

/** The scan's projects by id and name, for `--project` and the list's group names. */
export async function summary(s: Session): Promise<KnowledgeSummary> {
  return call<KnowledgeSummary>(s, '/summary');
}

export async function createItem(s: Session, body: ItemCreateBody): Promise<ItemWriteResponse> {
  return written(await call(s, '/items', { method: 'POST', body }));
}

/** New words for a rule, and for the other places it is written (`alsoIds`): one change, one Undo. */
export async function editItem(s: Session, id: string, text: string, alsoIds: readonly string[] = []): Promise<ItemWriteResponse> {
  const body: ItemEditBody = alsoIds.length > 0 ? { text, alsoIds: [...alsoIds] } : { text };
  return written(await call(s, at(id), { method: 'PATCH', body }));
}

export async function deleteItem(s: Session, id: string): Promise<ItemWriteResponse> {
  return written(await call(s, at(id), { method: 'DELETE' }));
}

export async function bulkItems(s: Session, body: ItemBulkBody): Promise<ItemWriteResponse> {
  return written(await call(s, '/items/bulk', { method: 'POST', body }));
}

/** Give or move: the server picks the file an agent reads and drops second copies (`relocate.ts`). */
export async function relocateItems(s: Session, body: ItemRelocateBody): Promise<ItemRelocateResponse> {
  const answer = await call<Partial<ItemRelocateResponse> | null>(s, '/items/relocate', { method: 'POST', body });
  return {
    ...written(answer),
    placed: list(answer?.placed),
    summary: answer?.summary ?? '',
    widen: answer?.widen ?? null,
  };
}

/** The app wrote (or could not write) the files of an item or skill write. */
export async function reportEdit(s: Session, editId: string, body: { ok: boolean; error?: string }): Promise<EditAppliedResponse> {
  const answer = await call<Partial<EditAppliedResponse> | null>(s, `/items/edits/${encodeURIComponent(editId)}/applied`, {
    method: 'POST',
    body,
  });
  return { historyId: answer?.historyId ?? null };
}

export async function listSkills(s: Session): Promise<SkillView[]> {
  return list<SkillView>(await call<unknown>(s, '/skills')).filter((k) => typeof k?.path === 'string');
}

export async function skillFile(s: Session, path: string): Promise<SkillFileResponse> {
  return call<SkillFileResponse>(s, `/skills/file?path=${encodeURIComponent(path)}`);
}

export async function setSkill(s: Session, body: SkillSettingBody): Promise<ItemWriteResponse> {
  return written(await call(s, '/skills/setting', { method: 'POST', body }));
}

/** A plugin's setting, as `harbor plugins` planned it: Harbor holds it to put in History once it is written. */
export async function setPlugin(
  s: Session,
  body: { path: string; plugin: string; value: boolean | null; before: boolean | null }
): Promise<ItemWriteResponse> {
  return written(await call(s, '/plugins/setting', { method: 'POST', body }));
}

export async function editSkill(s: Session, body: SkillEditBody): Promise<ItemWriteResponse> {
  return written(await call(s, '/skills/file', { method: 'PATCH', body }));
}

export async function createSkill(s: Session, body: SkillCreateBody): Promise<ItemWriteResponse> {
  return written(await call(s, '/skills', { method: 'POST', body }));
}

export async function removeSkill(s: Session, body: SkillRemoveBody): Promise<ItemWriteResponse> {
  return written(await call(s, '/skills/remove', { method: 'POST', body }));
}

export async function moveSkill(s: Session, body: SkillMoveBody): Promise<ItemWriteResponse> {
  return written(await call(s, '/skills/move', { method: 'POST', body }));
}
