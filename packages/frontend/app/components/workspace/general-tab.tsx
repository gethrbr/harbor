import { useEffect } from "react";

import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { z } from "zod";

import { useUpdateWorkspace } from "../../lib/api/workspace";
import type { Workspace } from "../../lib/types/interfaces";
import {
  SettingsBlock,
  SettingsSaveRow,
  SettingsSection,
} from "../../routes/app/settings/_components/settings-primitives";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";

type GeneralFormData = {
  name: string;
  description?: string;
};

/**
 * Settings › General: the local workspace's name and description.
 */
export function GeneralTab({
  workspace,
}: {
  workspace: Workspace;
}): React.ReactElement {
  const { t } = useTranslation("workspace");
  const updateWorkspace = useUpdateWorkspace();

  const generalSchema = z.object({
    name: z
      .string()
      .min(1, t("general.validation.nameRequired"))
      .max(100, t("general.validation.nameTooLong")),
    description: z
      .string()
      .max(500, t("general.validation.descriptionTooLong"))
      .optional(),
  });

  const savedName = workspace.name;
  const savedDescription = workspace.description ?? "";
  const form = useForm<GeneralFormData>({
    resolver: zodResolver(generalSchema),
    // Judged when a field is left, then on each change after.
    mode: "onTouched",
    defaultValues: { name: savedName, description: savedDescription },
  });

  // Follows the server only when the saved values change, so a save that is
  // still in flight never snaps a typed name back.
  useEffect(() => {
    form.reset({ name: savedName, description: savedDescription });
  }, [form, workspace.id, savedName, savedDescription]);

  const onSubmit = (data: GeneralFormData): void => {
    updateWorkspace.mutate(
      {
        workspaceId: workspace.id,
        data: { name: data.name, description: data.description },
      },
      {
        // The hook toasts a failure with the server's reason.
        onSuccess: () => toast.success(t("general.toast.workspaceUpdated")),
      },
    );
  };

  return (
    <SettingsSection title={t("general.basicInfo")}>
      <form
        onSubmit={form.handleSubmit(onSubmit)}
        className="divide-y divide-border"
      >
        <SettingsBlock>
          <div className="space-y-2">
            <Label
              htmlFor="name"
              className="text-xs font-medium text-muted-foreground"
            >
              {t("general.workspaceName")}
            </Label>
            <Input
              id="name"
              {...form.register("name")}
              placeholder={t("general.workspaceNamePlaceholder")}
              className="text-sm"
              autoComplete="organization"
            />
            {form.formState.errors.name && (
              <p className="text-xs text-destructive">
                {form.formState.errors.name.message}
              </p>
            )}
          </div>

          <div className="space-y-2">
            <Label
              htmlFor="description"
              className="text-xs font-medium text-muted-foreground"
            >
              {t("general.descriptionLabel")}
            </Label>
            <Textarea
              id="description"
              {...form.register("description")}
              placeholder={t("general.descriptionPlaceholder")}
              rows={2}
              className="text-sm"
            />
            {form.formState.errors.description && (
              <p className="text-xs text-destructive">
                {form.formState.errors.description.message}
              </p>
            )}
          </div>
        </SettingsBlock>
        <SettingsSaveRow
          type="submit"
          dirty={form.formState.isDirty}
          pending={updateWorkspace.isPending}
        />
      </form>
    </SettingsSection>
  );
}
