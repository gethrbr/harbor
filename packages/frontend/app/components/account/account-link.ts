/**
 * `?account=profile|agents`: the Account dialog's address, on
 * top of whatever page you are on.
 *
 * Close has two paths, as with Knowledge's `?edit=` drawer
 * (`_knowledge/edit-deeplink.ts`): after our own push, close steps Back to the
 * page underneath; after arriving on a link, close replaces the param away so
 * Back still reaches the page the link was on. The history state below tells
 * the two apart.
 */
import { useLocation, useNavigate, useSearchParams } from "react-router";

export const ACCOUNT_SECTIONS = ["profile", "agents"] as const;
export type AccountSection = (typeof ACCOUNT_SECTIONS)[number];

export const ACCOUNT_PARAM = "account";

const PUSHED_KEY = "accountDialogPushed";

export function parseAccountSection(
  value: string | null,
): AccountSection | null {
  return ACCOUNT_SECTIONS.find((section) => section === value) ?? null;
}

function wasPushed(state: unknown): boolean {
  return (
    typeof state === "object" &&
    state !== null &&
    PUSHED_KEY in state &&
    state[PUSHED_KEY] === true
  );
}

export interface AccountDialogControls {
  /** The open section, or `null` while the dialog is closed. */
  section: AccountSection | null;
  /** Opens the dialog on `section` as a new history entry, so Back closes it. */
  open: (section: AccountSection) => void;
  /** Moves between sections in place: Back from any of them closes the dialog. */
  switchTo: (section: AccountSection) => void;
  close: () => void;
}

export function useAccountDialog(): AccountDialogControls {
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();

  const withSection = (section: AccountSection | null) => {
    const next = new URLSearchParams(searchParams);
    if (section) next.set(ACCOUNT_PARAM, section);
    else next.delete(ACCOUNT_PARAM);
    return next;
  };

  return {
    section: parseAccountSection(searchParams.get(ACCOUNT_PARAM)),
    open: (section) =>
      setSearchParams(withSection(section), {
        state: { [PUSHED_KEY]: true },
      }),
    switchTo: (section) =>
      setSearchParams(withSection(section), {
        replace: true,
        state: location.state,
      }),
    close: () => {
      if (wasPushed(location.state)) {
        navigate(-1);
        return;
      }
      setSearchParams(withSection(null), { replace: true });
    },
  };
}
