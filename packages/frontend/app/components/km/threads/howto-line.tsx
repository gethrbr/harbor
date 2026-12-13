/**
 * "Harbor saved how-to: <title>", said in the chat under the ask the agent
 * saved it in, as "Harbor learned" is. The title opens the how-to's page, or
 * the How-tos list while Harbor's list does not have it yet.
 */
import { Link } from "react-router";

import { KM_FOCUS } from "@/components/km/parts";
import { useHowTos } from "@/lib/api/how-tos";
import { HOW_TOS_LIST_PATH, howToPath } from "@/lib/constants/routes";
import { cn } from "@/lib/utils";

import { Appear, CARD, Mark } from "./memory-lines";
import type { ThreadHowTo } from "./model";
import { savedHowToId } from "./work-here";

/** Where a saved how-to stands, in the words the line shows. */
export const HOW_TO_STATE: Record<ThreadHowTo["state"], string> = {
  live: "Every agent can open it now",
  waiting: "Waiting for your review",
};

export function ChatHowToSaved({
  howTo,
}: {
  howTo: ThreadHowTo;
}): React.ReactElement {
  const howTos = useHowTos();
  const id = howTos.data ? savedHowToId(howTos.data, howTo.title) : null;
  return (
    <Appear>
      <div className={CARD}>
        <Mark />
        <div className="min-w-0 flex-1">
          <p className="text-xs leading-5 text-text-tertiary">
            <span className="font-medium text-text-primary">
              Harbor saved how-to
            </span>
            {" · "}
            {HOW_TO_STATE[howTo.state]}
          </p>
          <Link
            to={id ? howToPath(id) : HOW_TOS_LIST_PATH}
            dir="auto"
            className={cn(
              "block truncate rounded-sm text-sm leading-5 text-text-primary underline-offset-2 hover:underline",
              KM_FOCUS,
            )}
          >
            {howTo.title}
          </Link>
        </div>
      </div>
    </Appear>
  );
}
