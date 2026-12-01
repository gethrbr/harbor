import { useState } from "react";

import { Check, ClipboardCopy } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";

/**
 * A labelled, copyable snippet, so every snippet copies the same way.
 */
export function CopyBlock({
  content,
  label,
}: {
  content: string;
  label: string;
}) {
  const { t } = useTranslation("context");
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="relative">
      <div className="mb-1.5 text-xs text-text-tertiary">{label}</div>
      <div className="relative rounded-lg border border-border bg-neutral-50 p-4 pr-12">
        <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs text-text-primary">
          {content}
        </pre>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={handleCopy}
          // Named for what it copies: a page can draw several of these.
          aria-label={`Copy: ${label}`}
          className="absolute right-2 top-2"
        >
          {copied ? <Check /> : <ClipboardCopy />}
        </Button>
      </div>
      {copied && (
        <div className="mt-1 text-xs text-[hsl(var(--certainty-green-text))]">
          {t("setup.copied")}
        </div>
      )}
    </div>
  );
}
