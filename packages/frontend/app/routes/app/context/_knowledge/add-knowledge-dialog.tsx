// the drop dialog.
//
// It has a drop target, so the file lands somewhere rather than defaulting to
// the workspace. Scope is not a choice the user makes here: the target comes
// from the tree node they were standing on, and the server derives the rung
// from it. There is no scope dropdown, on purpose.

import { useCallback, useEffect, useRef, useState } from "react";

import { FileText, Link as LinkIcon, Loader2, Upload, X } from "lucide-react";
import { useDropzone } from "react-dropzone";
import { useTranslation } from "react-i18next";

import { DiscardDraftDialog } from "@/components/shared/discard-draft-dialog";
import {
  MinLengthHint,
  isUnderMinLength,
  minLengthReason,
} from "@/components/shared/min-length-hint";
import { UploadProgress } from "@/components/shared/upload-progress";
import { WhyDisabled } from "@/components/shared/why-disabled";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useDiscardGuard } from "@/hooks/use-discard-guard";
import { toastError } from "@/lib/api/error-toast";
import {
  type KnowledgeDropTarget,
  type KnowledgeSource,
  type KnowledgeSourceType,
  useCreateKnowledgeSite,
  useCreateKnowledgeSource,
  useUpdateKnowledgeSource,
  useUploadKnowledgeSource,
} from "@/lib/api/knowledge-sources";
import { cn } from "@/lib/utils";
import { describeRejectedFiles } from "@/lib/utils/file-rejections";
import { formatBytes } from "@/lib/utils/format-bytes";

import { KNOWLEDGE_UPLOAD_RULES } from "./upload-rules";

export type AddMode = "upload" | "paste" | "link";

/** The shortest name a pasted or linked source takes. An upload's is optional. */
const SOURCE_NAME_MIN = 5;

export function AddKnowledgeDialog({
  open,
  onOpenChange,
  target,
  targetLabel,
  initialMode = "upload",
  source,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where it lands. The server turns this into the scope rung. */
  target: KnowledgeDropTarget;
  /** Human name of the destination, shown so the drop is never a guess. */
  targetLabel: string;
  initialMode?: AddMode;
  /** Present when editing an existing source rather than adding one. */
  source?: KnowledgeSource | null;
}) {
  const { t } = useTranslation("context");
  const createMutation = useCreateKnowledgeSource();
  const updateMutation = useUpdateKnowledgeSource();
  const uploadMutation = useUploadKnowledgeSource();
  const siteMutation = useCreateKnowledgeSite();

  const [mode, setMode] = useState<AddMode>(initialMode);
  const [name, setName] = useState("");
  const [content, setContent] = useState("");
  const [url, setUrl] = useState("");
  // "Every page under this address".
  const [wholeSite, setWholeSite] = useState(false);
  const [tagsStr, setTagsStr] = useState("");
  const [file, setFile] = useState<File | null>(null);
  // Whole percent of the file sent; null while nothing is uploading.
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);

  const isEdit = !!source;

  /**
   * Seed the form when the dialog opens.
   *
   * Radix calls `onOpenChange` only for transitions it initiates, and this
   * dialog is driven by the `open` prop, so seeding lives in an effect. It is
   * keyed on the false to true edge, not on `open` being true: `source` is a
   * fresh object on re-render and would otherwise wipe what the user typed.
   */
  const wasOpen = useRef(false);
  useEffect(() => {
    const justOpened = open && !wasOpen.current;
    wasOpen.current = open;
    if (!justOpened) return;

    if (source) {
      // Uploads always create a new source, so editing only exposes the
      // text/link the source already holds.
      setMode(source.sourceType === "URL" ? "link" : "paste");
      setName(source.name);
      setContent(source.content ?? "");
      setUrl(source.url ?? "");
      setTagsStr(source.tags.join(", "));
      setFile(null);
      setWholeSite(false);
      return;
    }

    setMode(initialMode);
    setName("");
    setContent("");
    setUrl("");
    setTagsStr("");
    setFile(null);
    setWholeSite(false);
  }, [open, source, initialMode]);

  const onDrop = useCallback((accepted: File[]) => {
    const dropped = accepted[0];
    if (!dropped) return;
    setFile(dropped);
    setName((prev) => prev || dropped.name.replace(/\.[^.]+$/, ""));
  }, []);

  // `accept` lives HERE now, not only on the `<input>`. As an input
  // attribute it filtered the file picker and nothing else, so a dropped
  // `.sketch` was taken as the file and refused by the server at Upload. The
  // picker is this same dropzone's input, so clicking to browse runs the same
  // checks and the same toast.
  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    // The same title-and-reason shape as the /knowledge page's own drop.
    onDropRejected: (rejections) =>
      toastError(
        rejections.length === 1
          ? "Couldn't add that file"
          : `Couldn't add ${rejections.length} files`,
        describeRejectedFiles(rejections, {
          ...KNOWLEDGE_UPLOAD_RULES,
          maxFiles: 1,
        }),
      ),
    multiple: false,
    ...KNOWLEDGE_UPLOAD_RULES,
  });

  const tags = tagsStr
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);

  const isPending =
    createMutation.isPending ||
    updateMutation.isPending ||
    uploadMutation.isPending ||
    siteMutation.isPending;

  // A site's pages are each named after their own title, so it asks no name.
  const isSite = mode === "link" && wholeSite && !isEdit;

  const nameShort =
    mode !== "upload" && !isSite && isUnderMinLength(name, SOURCE_NAME_MIN);
  // What the dead submit is waiting on, in the order the fields are read.
  const blockedBy =
    mode === "upload"
      ? file
        ? undefined
        : "Pick a file to upload"
      : nameShort
        ? minLengthReason(t("sources.name"), SOURCE_NAME_MIN)
        : mode === "paste"
          ? content.trim()
            ? undefined
            : "Paste the text to add"
          : url.trim()
            ? undefined
            : "Add the link";
  // `maxLength={100}` on the field holds the ceiling the server checks.
  const isValid = blockedBy === undefined;

  const handleSubmit = () => {
    if (!isValid || isPending) return;

    if (mode === "upload") {
      if (!file) return;
      setUploadPercent(0);
      uploadMutation.mutate(
        {
          file,
          name: name.trim() || undefined,
          tags,
          ...target,
          onProgress: setUploadPercent,
        },
        {
          onSuccess: () => onOpenChange(false),
          onSettled: () => setUploadPercent(null),
        },
      );
      return;
    }

    if (isSite) {
      siteMutation.mutate(
        { url: url.trim(), tags, ...target },
        { onSuccess: () => onOpenChange(false) },
      );
      return;
    }

    const payload = {
      name: name.trim(),
      sourceType: (mode === "link" ? "URL" : "FILE") as KnowledgeSourceType,
      content: mode === "paste" ? content.trim() : undefined,
      url: mode === "link" ? url.trim() : undefined,
      tags,
    };

    if (isEdit) {
      updateMutation.mutate(
        { sourceId: source.id, data: payload },
        { onSuccess: () => onOpenChange(false) },
      );
      return;
    }

    createMutation.mutate(
      { ...payload, ...target },
      { onSuccess: () => onOpenChange(false) },
    );
  };

  const submitLabel = isEdit
    ? t("sources.save")
    : mode === "upload"
      ? t("sources.uploadAndExtract")
      : isSite
        ? t("sources.readSiteAndExtract")
        : t("sources.createAndExtract");

  // Measured against what the effect above seeds, so an edit opened and
  // closed untouched never asks. A picked file counts: it is a drop to redo.
  const dirty =
    name !== (source?.name ?? "") ||
    content !== (source?.content ?? "") ||
    url !== (source?.url ?? "") ||
    tagsStr !== (source?.tags.join(", ") ?? "") ||
    file !== null;
  const guard = useDiscardGuard({ dirty, onOpenChange });

  return (
    // The only transition Radix reports here is a CLOSE (Escape, the overlay,
    // the corner ), and the guard holds it while something typed would be
    // lost. Seeding hangs off the effect above; its comment says why it cannot
    // live here.
    <Dialog open={open} onOpenChange={guard.onOpenChange}>
      <DialogContent className="sm:max-w-lg max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {isEdit
              ? t("sources.editSource")
              : t("knowledge.addTo", { target: targetLabel })}
          </DialogTitle>
        </DialogHeader>

        <div className="flex flex-col gap-4 py-2">
          <div className={cn("flex flex-col gap-1.5", isSite && "hidden")}>
            <Label htmlFor="source-name" className="text-xs">
              {t("sources.name")}
            </Label>
            <Input
              id="source-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g., Engineering Handbook"
              maxLength={100}
              aria-describedby={nameShort ? "source-name-min" : undefined}
              className="h-8"
            />
            {mode !== "upload" && (
              <MinLengthHint
                id="source-name-min"
                value={name}
                min={SOURCE_NAME_MIN}
              />
            )}
          </div>

          <Tabs value={mode} onValueChange={(v) => setMode(v as AddMode)}>
            {!isEdit && (
              <TabsList className="w-full">
                <TabsTrigger value="upload" className="flex-1">
                  <Upload className="!size-3" />
                  {t("sources.modeUpload")}
                </TabsTrigger>
                <TabsTrigger value="paste" className="flex-1">
                  <FileText className="!size-3" />
                  {t("sources.modePaste")}
                </TabsTrigger>
                <TabsTrigger value="link" className="flex-1">
                  <LinkIcon className="!size-3" />
                  {t("sources.modeLink")}
                </TabsTrigger>
              </TabsList>
            )}

            <TabsContent value="upload" className="mt-3">
              {file ? (
                <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2.5">
                  <FileText className="size-4 shrink-0 text-text-secondary" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-text-primary">
                      {file.name}
                    </p>
                    <p className="text-xs text-text-tertiary">
                      {formatBytes(file.size)}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7 shrink-0"
                    onClick={() => setFile(null)}
                    // Pulling the file out from under its own upload would
                    // leave the bar below measuring nothing.
                    disabled={uploadPercent !== null}
                    aria-label={t("sources.removeFile")}
                  >
                    <X />
                  </Button>
                </div>
              ) : (
                <div
                  {...getRootProps()}
                  className={cn(
                    "flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border px-4 py-8 text-center transition-colors",
                    "hover:border-primary hover:bg-primary/5",
                    isDragActive && "border-primary bg-primary/10",
                  )}
                >
                  <input {...getInputProps()} />
                  <Upload className="size-5 text-text-tertiary" />
                  <p className="text-sm text-text-secondary">
                    {isDragActive
                      ? t("sources.dropzoneActive")
                      : t("sources.dropzoneTitle")}
                  </p>
                  <p className="text-xs text-text-tertiary">
                    {t("sources.dropzoneHint")}
                  </p>
                </div>
              )}
              {uploadPercent !== null && (
                <UploadProgress
                  value={{ done: 0, total: 1, current: uploadPercent }}
                  className="mt-2"
                />
              )}
            </TabsContent>

            <TabsContent value="paste" className="mt-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="source-content" className="text-xs">
                  {t("sources.content")}
                </Label>
                <Textarea
                  id="source-content"
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  placeholder={t("sources.contentPlaceholder")}
                  className="min-h-[160px] font-mono text-xs"
                />
              </div>
            </TabsContent>

            <TabsContent value="link" className="mt-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="source-url" className="text-xs">
                  {t("sources.url")}
                </Label>
                <Input
                  id="source-url"
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder={t("sources.urlPlaceholder")}
                  className="h-8"
                />
              </div>
              {!isEdit && (
                <div className="mt-3 flex items-start gap-2">
                  <Checkbox
                    id="source-whole-site"
                    checked={wholeSite}
                    onCheckedChange={(checked) =>
                      setWholeSite(checked === true)
                    }
                    className="mt-0.5"
                  />
                  <div className="flex flex-col gap-0.5">
                    <Label htmlFor="source-whole-site" className="text-xs">
                      {t("sources.wholeSite")}
                    </Label>
                    <p className="text-xs text-text-tertiary">
                      {t("sources.wholeSiteHint")}
                    </p>
                  </div>
                </div>
              )}
            </TabsContent>
          </Tabs>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="source-tags" className="text-xs">
              {t("sources.tags")}
            </Label>
            <Input
              id="source-tags"
              value={tagsStr}
              onChange={(e) => setTagsStr(e.target.value)}
              placeholder={t("sources.tagsPlaceholder")}
              className="h-8 text-xs"
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="secondary" onClick={guard.requestClose}>
            Cancel
          </Button>
          <WhyDisabled reason={blockedBy ?? undefined}>
            <Button
              variant="default"
              onClick={handleSubmit}
              disabled={!isValid || isPending}
            >
              {isPending && <Loader2 className="animate-spin" />}
              {submitLabel}
            </Button>
          </WhyDisabled>
        </DialogFooter>
        <DiscardDraftDialog {...guard.confirmProps} />
      </DialogContent>
    </Dialog>
  );
}
