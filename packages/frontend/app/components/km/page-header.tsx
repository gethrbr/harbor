/**
 * The one way every page opens (UX_PAGES_PLAN): the page's name, one plain
 * sentence on what it shows, and at most one next step on the right. A new
 * person should know within five seconds what they are looking at and what
 * to do here.
 */
import { cn } from "@/lib/utils";

export function PageHeader({
  title,
  line,
  action,
  className,
}: {
  title: string;
  /** One plain sentence: what this page shows. */
  line: React.ReactNode;
  /** The one next step, when there is one. */
  action?: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <header
      className={cn(
        "mb-8 flex flex-wrap items-start gap-x-6 gap-y-3",
        className,
      )}
    >
      <div className="min-w-0 flex-1">
        <h1 className="text-[22px] font-semibold tracking-[-0.01em] text-text-primary">
          {title}
        </h1>
        <p className="mt-1.5 max-w-[72ch] text-[14px] leading-6 text-text-secondary">
          {line}
        </p>
      </div>
      {action && (
        <div className="flex flex-none items-center gap-2">{action}</div>
      )}
    </header>
  );
}

/** A section inside a page: a heading, an optional plain line, its content. */
export function PageSection({
  title,
  line,
  action,
  children,
  className,
}: {
  title: string;
  line?: React.ReactNode;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <section aria-label={title} className={cn("mt-10 first:mt-0", className)}>
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-[16px] font-semibold text-text-primary">
            {title}
          </h2>
          {line && (
            <p className="mt-1 max-w-[72ch] text-[14px] leading-6 text-text-secondary">
              {line}
            </p>
          )}
        </div>
        {action}
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}
