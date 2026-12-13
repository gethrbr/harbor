/**
 * Dictation's parts of the reply box: the language chip and the mic by Send,
 * and the lines in the box (the one-time consent, the words so far in grey,
 * why it stopped).
 *
 * The chip reads the language it listens in (`EN`, `עב`). A click switches
 * between the person's two main languages; the arrow beside it lists the rest.
 *
 * Motion: while listening a soft disc behind the mic follows the voice's
 * level, on transform and opacity only. Under reduced motion it stays still.
 */
import { useEffect, useState } from "react";

import { ChevronDown, Mic, Square } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { useCalm } from "@/components/km/threads/composer-motion";
import {
  consentWords,
  DICTATION_KEYS,
  LANGUAGE_KEYS,
  languageLabel,
  otherLanguage,
} from "@/components/km/threads/dictation-model";
import type { Dictation } from "@/components/km/threads/use-dictation";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

const KEYS = DICTATION_KEYS.join("+");
const SWITCH_KEYS = LANGUAGE_KEYS.join("+");

/** The language chip: a click switches between the two main languages, the arrow lists the rest. */
function LanguageChip({
  dictation,
}: {
  dictation: Dictation;
}): React.ReactElement | null {
  const { language, languages } = dictation;
  if (!language || languages.length < 2) return null;
  const other = otherLanguage(languages, language);
  const idle = dictation.state.phase === "idle";
  const quiet = cn(
    "h-6 flex-none rounded-md text-text-tertiary outline-none",
    "transition-colors duration-press ease-out hover:bg-text-primary/[0.06] hover:text-text-primary",
    "disabled:pointer-events-none disabled:opacity-50",
    KM_FOCUS,
  );
  return (
    <span className="flex flex-none items-center">
      <TooltipProvider delayDuration={300}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              lang={language.locale}
              aria-label={`Dictation language: ${language.name}${other ? `. Switch to ${other.name}` : ""}`}
              aria-keyshortcuts="Meta+Shift+L"
              disabled={!idle}
              onClick={dictation.switchLanguage}
              onPointerDown={(event) => event.preventDefault()}
              className={cn(quiet, "min-w-6 px-1 text-xs font-medium")}
            >
              {languageLabel(language)}
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" className="text-xs">
            {`Dictating in ${language.name}${language.onDevice ? "" : " (Apple's speech service)"}.${
              other ? ` Click or ${SWITCH_KEYS} for ${other.name}.` : ""
            }`}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="More dictation languages"
            disabled={!idle}
            className={cn(quiet, "w-4 [&>svg]:mx-auto [&>svg]:size-3")}
          >
            <ChevronDown aria-hidden />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          side="top"
          className="max-h-72 w-56 overflow-y-auto"
        >
          <DropdownMenuRadioGroup
            value={language.locale}
            onValueChange={dictation.setLanguage}
          >
            {languages.map((choice) => (
              <DropdownMenuRadioItem
                key={choice.locale}
                value={choice.locale}
                className="text-[13px]"
              >
                <span lang={choice.locale} className="min-w-0 flex-1 truncate">
                  {choice.native}
                </span>
                {choice.native !== choice.name && (
                  <span className="ml-2 flex-none text-xs text-text-tertiary">
                    {choice.name}
                  </span>
                )}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}

/** Three bars that rise with the voice: the sign that it hears you. */
function LevelBars({ level }: { level: number }): React.ReactElement {
  const shape = [0.6, 1, 0.75];
  return (
    <span aria-hidden className="flex h-3 items-center gap-[2px]">
      {shape.map((weight, index) => (
        <span
          key={index}
          className="w-[2px] rounded-full bg-destructive transition-[height] duration-fast ease-out"
          style={{
            height: `${Math.round(3 + 9 * Math.min(1, level * weight * 1.4))}px`,
          }}
        />
      ))}
    </span>
  );
}

/** How long it has listened, as 0:07. */
function Elapsed({ running }: { running: boolean }): React.ReactElement {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!running) return;
    const started = Date.now();
    setSeconds(0);
    const timer = window.setInterval(
      () => setSeconds(Math.floor((Date.now() - started) / 1000)),
      500,
    );
    return () => window.clearInterval(timer);
  }, [running]);
  return (
    <span>{`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`}</span>
  );
}

/** The mic: start, or stop and keep the words. Not drawn when this Mac cannot dictate. */
export function DictationButton({
  dictation,
}: {
  dictation: Dictation;
}): React.ReactElement | null {
  const calm = useCalm();
  if (!dictation.available) return null;
  const { phase, level } = dictation.state;
  const listening = phase === "listening";
  const on = listening || phase === "starting" || phase === "finishing";
  const label = on ? "Stop dictating" : "Dictate";
  const tip = on
    ? `Stop dictating (${KEYS} or Esc). The words stay in the box.`
    : `Dictate (${KEYS}, or hold it to talk)`;
  return (
    <>
      {!on && <LanguageChip dictation={dictation} />}
      <TooltipProvider delayDuration={300}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={label}
              aria-pressed={on}
              aria-keyshortcuts="Meta+Shift+D"
              disabled={phase === "finishing"}
              onClick={dictation.toggle}
              // A click on the mic keeps the cursor in the words.
              onPointerDown={(event) => event.preventDefault()}
              className={cn(
                // OpenBot's round mic (2026-12-13): a 28px circle of white at 6%.
                "relative isolate flex h-7 flex-none items-center justify-center rounded-full bg-text-primary/[0.06] text-text-tertiary outline-none",
                "transition-transform duration-press ease-out motion-safe:active:scale-[0.97]",
                "hover:bg-text-primary/[0.035] hover:text-text-primary disabled:cursor-default",
                // On, it shows that it hears you (bars that follow the voice
                // and the time) and is the way to stop (the square). No word
                // on it, so it never reads as the agent's own Stop beside it.
                on
                  ? "gap-2 bg-text-primary/[0.06] px-2.5 text-xs tabular-nums text-text-secondary hover:text-text-primary"
                  : "w-7",
                KM_FOCUS,
              )}
            >
              {on ? (
                <>
                  <LevelBars level={listening && !calm ? level : 0.35} />
                  <Elapsed running={on} />
                  <Square aria-hidden className="size-2 fill-current" />
                </>
              ) : (
                <Mic aria-hidden className="size-4" />
              )}
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" className="text-xs">
            {tip}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </>
  );
}

/** The lines dictation shows inside the box, under the words. */
export function DictationLines({
  dictation,
}: {
  dictation: Dictation;
}): React.ReactElement | null {
  const { phase, error } = dictation.state;
  if (phase === "consent") {
    return (
      <div
        role="group"
        aria-label="Turn on dictation"
        className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3.5 pb-1.5 text-xs text-text-secondary"
      >
        <p className="min-w-0 flex-1">{consentWords(dictation.language)}</p>
        <span className="flex flex-none items-center gap-1">
          <button
            type="button"
            onClick={() => dictation.consent(false)}
            className={cn(
              "h-6 rounded-md px-2 text-xs text-text-secondary hover:bg-text-primary/[0.06] hover:text-text-primary",
              KM_FOCUS,
            )}
          >
            Not now
          </button>
          <button
            type="button"
            onClick={() => dictation.consent(true)}
            className={cn(
              "h-6 rounded-md bg-text-primary px-2 text-xs font-medium text-background hover:bg-text-primary/90",
              KM_FOCUS,
            )}
          >
            Turn on
          </button>
        </span>
      </div>
    );
  }
  // While it listens the words go into the box and the mic shows it hears
  // you: no line of its own.
  if (error) {
    return (
      <p role="alert" className="px-3.5 pb-1 text-xs text-text-secondary">
        {error}
      </p>
    );
  }
  return null;
}
