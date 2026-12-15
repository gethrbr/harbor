/**
 * Settings, Chats, "Accounts and limits": the one Limits view with every
 * installed agent and account, where a second Claude Code or Codex account is
 * added and removed. Outside a chat there is no terminal, so a new account's
 * sign-in is shown as a command; inside a chat the account menu signs in.
 */
import { LimitsView } from "@/components/km/threads/limits-view";
import { isWritableAgent } from "@/components/km/threads/model";
import { useAgentCatalog } from "@/components/km/threads/model-picker";
import { SettingsSection } from "@/routes/app/settings/_components/settings-primitives";

export function AccountsSettings(): React.ReactElement {
  const catalog = useAgentCatalog();
  const installed = catalog
    .filter((entry) => entry.installed && isWritableAgent(entry.vendor))
    .map((entry) => entry.vendor);
  return (
    <SettingsSection
      id="accounts"
      title="Accounts and limits"
      description="What each agent has left, as its last run on this computer said. Add a second Claude Code or Codex account, such as Work and Personal: when one runs out mid-chat, Harbor moves the chat to the other account first, then to the next agent."
    >
      <div className="px-4 py-3">
        {installed.length > 0 ? (
          <LimitsView vendors={installed} manage />
        ) : (
          <p className="text-xs text-text-tertiary">
            No agent Harbor can run is installed on this computer.
          </p>
        )}
      </div>
    </SettingsSection>
  );
}
