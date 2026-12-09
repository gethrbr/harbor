/**
 * `/graph`: every rule and skill as a dot, each project in its own colour,
 * lines where the same rule is written twice, two disagree or a file is
 * imported (`rule-graph-view.tsx`; its own sidebar row after Memory). The
 * same filters, search and rule pane as Instructions; `?pair=` opens two
 * places' shared rules and `?project=` shows one project alone, so an old
 * Graph link still lands.
 */
import { KM_NAMES } from "@/components/km/paths";
import { KnowledgeGraph } from "@/routes/app/km/knowledge";

export function meta(): { title: string }[] {
  return [{ title: `${KM_NAMES.graph} | Harbor` }];
}

export default function GraphRoute(): React.ReactElement {
  return <KnowledgeGraph />;
}
