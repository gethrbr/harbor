// The line that tells a person on the local app what waits for them in Review.
//
// The local app sends no email and has no inbox, so a rule held for a person's
// approval was found only by someone who opened the Review page. On a session's
// first prompt the hook counts what waits and, when anything does, the person
// reads one line with the link.
//
// Never throws, and costs the prompt nothing it waits on: it runs beside the
// recall read and gives up after REVIEW_TIMEOUT_MS.

import { getJson, isOnePerson, readUsableAuth } from './_shared.mjs';

/** Short: the line is a nudge, and a slow answer only means no line this session. */
const REVIEW_TIMEOUT_MS = 1500;

/** The web app beside `apiBase` (which ends in `/v1`), or the one the sign-in saved. */
function webBase(auth, apiBase) {
  if (typeof auth.webUrl === 'string' && auth.webUrl !== '') return auth.webUrl.replace(/\/+$/, '');
  return apiBase.replace(/\/v1\/?$/, '');
}

/** The line for `count` items, or null for none. */
export function reviewWaitingLine(count, reviewUrl) {
  if (!Number.isInteger(count) || count <= 0) return null;
  const what = count === 1 ? '1 learning waits' : `${count} learnings wait`;
  return `⚓ Harbor: ${what} for your approval in Review: ${reviewUrl}`;
}

/**
 * On a session's first prompt, on a machine signed in to the local app: how
 * many learnings wait in Review, as one line. Null otherwise, and on any fault.
 */
export async function reviewWaitingNotice({
  apiBase,
  authHeader,
  firstTurn,
  fetchJson = getJson,
  onePerson = isOnePerson,
  readAuth = readUsableAuth,
}) {
  try {
    if (!firstTurn || !onePerson()) return null;
    const auth = readAuth();
    if (auth === null) return null;
    const url = `${apiBase}/workspaces/${encodeURIComponent(auth.workspaceId)}/context/recommendations?status=PENDING`;
    const res = await fetchJson(url, authHeader, REVIEW_TIMEOUT_MS);
    if (res?.status !== 200) return null;
    const rows = Array.isArray(res.body) ? res.body : Array.isArray(res.body?.data) ? res.body.data : null;
    if (rows === null) return null;
    return reviewWaitingLine(rows.length, `${webBase(auth, apiBase)}/review`);
  } catch {
    return null;
  }
}
