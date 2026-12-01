// The counts under the graph.
import { statValueClass } from "@/lib/type-roles";
import { cn } from "@/lib/utils";

/**
 * The headline numbers as one line: `576 atoms · 5,191 links · 23 clusters`.
 * Each figure is `whitespace-nowrap`, so a narrow box breaks the line at a
 * `·`, never between a number and its noun. The figures take the stat face
 * (`lib/type-roles.ts`) at 13px, one step over their 12px nouns: its 20px
 * sizes would burst the 36px pill this line sits in.
 */
export function GraphStats({
  atoms,
  links,
  clusters,
}: {
  atoms: number;
  links: number;
  clusters: number | null;
}): React.ReactElement {
  const figureClass = cn(statValueClass, "text-sm");
  return (
    <>
      <span className="whitespace-nowrap">
        <span className={figureClass}>{atoms.toLocaleString()}</span>{" "}
        {atoms === 1 ? "item" : "items"}
      </span>
      {" · "}
      <span className="whitespace-nowrap">
        <span className={figureClass}>{links.toLocaleString()}</span>{" "}
        {links === 1 ? "link" : "links"}
      </span>
      {clusters !== null && (
        <>
          {" · "}
          <span className="whitespace-nowrap">
            <span className={figureClass}>{clusters.toLocaleString()}</span>{" "}
            {clusters === 1 ? "cluster" : "clusters"}
          </span>
        </>
      )}
    </>
  );
}
