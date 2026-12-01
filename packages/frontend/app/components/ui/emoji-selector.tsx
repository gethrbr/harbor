import { useState } from "react";

import { Button } from "./button";
import {
  EmojiPicker,
  EmojiPickerContent,
  EmojiPickerFooter,
  EmojiPickerSearch,
} from "./emoji-picker";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { cn } from "../../lib/utils";

interface EmojiSelectorProps {
  value: string;
  onChange: (value: string) => void;
  className?: string;
}

export function EmojiSelector({
  value,
  onChange,
  className,
}: EmojiSelectorProps) {
  const [open, setOpen] = useState(false);

  const handleEmojiSelect = (emoji: string) => {
    onChange(emoji);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen} modal={true}>
      <PopoverTrigger asChild>
        <Button
          variant="secondary"
          size="icon"
          className={cn("!mt-0", className)}
          aria-label="Select emoji"
        >
          <span className="text-lg leading-none">{value}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-auto p-2 z-[100]"
        side="bottom"
      >
        <EmojiPicker
          className="!h-[342px]"
          onEmojiSelect={({ emoji }: { emoji: string }) => {
            handleEmojiSelect(emoji);
          }}
        >
          <EmojiPickerSearch />
          <EmojiPickerContent />
          <EmojiPickerFooter />
        </EmojiPicker>
      </PopoverContent>
    </Popover>
  );
}
