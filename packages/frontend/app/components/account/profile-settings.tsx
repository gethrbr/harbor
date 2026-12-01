/**
 * Profile: your name and theme. The cloud adds your picture, sign-in, devices,
 * the workspace you can leave and the account itself (`app/cloud/account.tsx`,
 * through the web plug). A section of the Account dialog.
 */
import { useEffect } from "react";

import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import * as z from "zod";

import { SegmentedGroup } from "@/components/shared/segmented-group";
import { useTheme, type Theme } from "@/components/shared/theme-provider";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { useUpdateUser } from "@/lib/api/user";
import { pageRhythm } from "@/lib/page-layout";
import { cn } from "@/lib/utils";
import {
  SettingsBlock,
  SettingsRow,
  SettingsSaveRow,
  SettingsSection,
} from "@/routes/app/settings/_components/settings-primitives";
import { useUserStore } from "@/stores/user";

const formSchema = z.object({
  name: z.string().min(3, "Name must be at least 3 characters long"),
});

type FormValues = z.infer<typeof formSchema>;

export function ProfileSettings(): React.ReactElement {
  const { t } = useTranslation("common");
  const user = useUserStore((s) => s.user);
  const setUser = useUserStore((s) => s.setUser);
  const { mutate: updateUser, isPending: isSavingName } = useUpdateUser();
  const queryClient = useQueryClient();

  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    // Judged when a field is left, then on each change after: never red
    // under a word still being typed.
    mode: "onTouched",
    defaultValues: { name: user?.name || "" },
  });

  useEffect(() => {
    if (user?.name && form.getValues("name") !== user.name) {
      form.reset({ name: user.name });
    }
  }, [user?.name, form]);

  /** The card's one Save commits the name; a half-typed name is not a decision. */
  const saveName = ({ name }: FormValues): void => {
    const trimmed = name.trim();
    updateUser(
      { name: trimmed },
      {
        onSuccess: (updatedUser) => {
          setUser(updatedUser);
          queryClient.invalidateQueries({ queryKey: ["user"] });
          form.reset({ name: trimmed });
          toast.success("Name saved.");
        },
        // The error sits under the field and the typing stays.
        onError: (error: unknown) => {
          const message =
            (error as { response?: { data?: { message?: string } } })?.response
              ?.data?.message || t("userSettings.account.failedToUpdateName");
          form.setError("name", { type: "server", message });
        },
      },
    );
  };

  return (
    <div className={cn("flex flex-col", pageRhythm.sections)}>
      <SettingsSection title="My profile">
        <Form {...form}>
          <form
            className="divide-y divide-border"
            onSubmit={form.handleSubmit(saveName)}
          >
            <SettingsBlock>
              {/* `FormLabel` and `FormMessage` wire the label to the input and
                  render the validation error. */}
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem className="max-w-sm space-y-1.5">
                    <FormLabel className="text-xs font-medium text-muted-foreground">
                      Preferred name
                    </FormLabel>
                    <FormControl>
                      <Input autoComplete="name" {...field} />
                    </FormControl>
                    <FormMessage className="text-xs font-normal" />
                  </FormItem>
                )}
              />
            </SettingsBlock>
            <SettingsSaveRow
              type="submit"
              dirty={form.formState.isDirty}
              pending={isSavingName}
            />
          </form>
        </Form>
      </SettingsSection>
      <AppearanceSection />
    </div>
  );
}

const THEME_OPTIONS = [
  { key: "light", label: "Light" },
  { key: "dark", label: "Dark" },
  { key: "system", label: "System" },
] as const satisfies readonly { key: Theme; label: string }[];

/**
 * The theme lives on Profile because it is account scope: it is stored per
 * browser (`localStorage`, see `theme-provider.tsx`) and does not change when
 * you switch workspaces.
 */
function AppearanceSection() {
  const { theme, setTheme } = useTheme();

  return (
    <SettingsSection title="Appearance">
      <SettingsRow
        label="Theme"
        description="Applies on this device. System follows your OS setting."
        control={
          <SegmentedGroup
            options={THEME_OPTIONS}
            active={theme}
            onSelect={(key) => setTheme(key as Theme)}
          />
        }
      />
    </SettingsSection>
  );
}
