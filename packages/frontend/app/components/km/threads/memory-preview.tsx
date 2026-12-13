/**
 * Where a Harbor rule lives in the app. The line under the chat box that
 * previewed the rules an agent would be reminded of was removed on
 * 2026-12-13 (Roei: "remove this line the reminder, I hate it").
 */
import { knowledgePath } from "@/components/km/paths";

/** A rule's place on Learnings. */
export function learningPath(id: string): string {
  return `${knowledgePath("learnings")}&item=${encodeURIComponent(id)}`;
}
