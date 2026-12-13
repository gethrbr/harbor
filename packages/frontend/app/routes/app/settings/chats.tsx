/**
 * `/settings/chats`: how a New chat starts, the editor a chat opens in, what
 * tells you about a run, and what the box keeps (`chats-settings.tsx`).
 */
import { ChatsSettings } from "@/routes/app/settings/_components/chats-settings";
import { SettingsPage } from "@/routes/app/settings/_components/settings-primitives";

export function meta() {
  return [{ title: "Chats | Harbor" }];
}

export default function ChatsSettingsPage(): React.ReactElement {
  return (
    <SettingsPage
      title="Chats"
      description="How a new chat starts and what tells you about a run. Kept on this computer."
    >
      <ChatsSettings />
    </SettingsPage>
  );
}
