import { KnowledgeManagerNav } from "@/components/km/km-nav";

/**
 * The one main list (KNOWLEDGE_UX_REDESIGN_PLAN, R1): Harbor is the whole
 * app, so its own pages are plain rows beside the rest. Blocked commands (the
 * old Guardrails) is one of them; Review is reached from Rules; Spaces lives
 * in Settings.
 */
export function NavMain(): React.ReactElement {
  return <KnowledgeManagerNav />;
}
