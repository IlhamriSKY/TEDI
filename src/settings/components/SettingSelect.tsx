import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { ChevronDown } from "lucide-react";
import type { CSSProperties } from "react";

type Option<T> = { value: T; label: string; style?: CSSProperties };

type Props<T> = {
  value: T;
  options: readonly Option<T>[];
  onChange: (value: T) => void;
  /** What the control sets, for a screen reader: the row title beside it is
   *  not associated with the button. */
  label: string;
  /** Shown when `value` is not one of `options`. */
  fallback?: string;
};

/**
 * The pick-one-of-a-list control of a settings row. One component so every row
 * that has one gets the same trigger: it used to be written out per row, with
 * the width left to the text, so a column of rows ended in buttons of five
 * different widths and menus of four.
 */
export function SettingSelect<T extends string | number>({
  value,
  options,
  onChange,
  label,
  fallback,
}: Props<T>) {
  const current = options.find((o) => o.value === value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          aria-label={label}
          className="h-9 w-44 justify-between gap-2 px-2.5 text-[12px]"
        >
          <span className="truncate">{current?.label ?? fallback ?? String(value)}</span>
          <ChevronDown size={12} strokeWidth={2} className="shrink-0 opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-80 min-w-44">
        {options.map((o) => (
          <DropdownMenuItem
            key={o.value}
            onSelect={() => onChange(o.value)}
            className={cn("text-[12px]", o.value === value && "bg-accent/50")}
            style={o.style}
          >
            {o.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
