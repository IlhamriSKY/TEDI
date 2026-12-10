import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconTooltip } from "@/components/ui/icon-tooltip";
import { basename, dirname } from "@/lib/path";
import { cn } from "@/lib/utils";
import type { GitChange } from "../types";
import { STATUS_LETTER, STATUS_TONE } from "../statusMeta";
import { CornerUpLeft } from "lucide-react";
import { memo } from "react";

type RowProps = {
  change: GitChange;
  /** Omitted for a read-only listing: the row then renders as plain text with
   *  no diff click target. A click opens the diff as a PREVIEW tab the next
   *  click replaces; a double-click (`pin`) keeps it open, as in VS Code. */
  onClickDiff?: (change: GitChange, pin?: boolean) => void;
  onDiscard?: (change: GitChange) => void;
  /**
   * Checked means staged. The index IS the selection - there is no second
   * client-side set to keep in sync with it, and it survives a refresh, a
   * restart, and changes made from a terminal. Checking a conflicted row runs
   * the same `git add`, which is how a resolved conflict is marked resolved.
   */
  onSetStaged?: (changes: GitChange[], staged: boolean) => void;
  /** Disables the checkbox while an operation on this row is in flight. */
  busy?: boolean;
};

/**
 * Compared by what the row DRAWS, not by object identity: every refresh hands
 * the list fresh `GitChange` objects, so an identity check re-rendered all of
 * them (up to 2,000, each a checkbox, a tooltip and a button) whenever one
 * file's line count moved. The handlers take the change as an argument for the
 * same reason: a closure per row would be new every time.
 */
function sameRow(a: RowProps, b: RowProps): boolean {
  const x = a.change;
  const y = b.change;
  return (
    a.busy === b.busy &&
    a.onClickDiff === b.onClickDiff &&
    a.onDiscard === b.onDiscard &&
    a.onSetStaged === b.onSetStaged &&
    x.path === y.path &&
    x.relative === y.relative &&
    x.status === y.status &&
    x.oldRelative === y.oldRelative &&
    x.staged === y.staged &&
    x.added === y.added &&
    x.removed === y.removed &&
    x.binary === y.binary
  );
}

export const ChangeRow = memo(function ChangeRow({
  change,
  onClickDiff,
  onDiscard,
  onSetStaged,
  busy,
}: RowProps) {
  const name = basename(change.relative);
  const dir = dirname(change.relative);
  // pr-4 keeps the diff-stats / discard indicators clear of the Radix
  // ScrollArea's 10px overlay thumb. pr-3 left only ~2px, which rounds to a
  // visible overlap at some DPIs (matches the GraphRow fix).
  //
  // min-h-7 reserves the height the hover-only discard button needs (size-5
  // plus py-1). A repo-root file has no directory line, so its row is a single
  // ~14px label and the button appearing on hover used to make it taller: every
  // row below jumped, and when that pushed the next row under the cursor the
  // pointer left this one, the row shrank, and it re-entered - a row that
  // visibly oscillates as long as you hover near its edge.
  return (
    <li className="contents">
      <div
        className={cn(
          // `content-visibility`: a row scrolled out of view costs no layout
          // and no paint, which is what keeps a list of hundreds of changes
          // from being laid out in full on every refresh. 28px is `min-h-7`.
          "group hover:bg-accent/40 flex min-h-7 items-center gap-1.5 py-1 pr-4 pl-2 [contain-intrinsic-size:auto_28px] [content-visibility:auto]",
          onClickDiff && "cursor-pointer",
        )}
        role={onClickDiff ? "button" : undefined}
        tabIndex={onClickDiff ? 0 : undefined}
        onClick={() => onClickDiff?.(change)}
        // The checkbox and the discard button are both `<button>`s, and a quick
        // double toggle of the checkbox must not also pin a diff open.
        onDoubleClick={(e) => {
          if (!(e.target as HTMLElement).closest("button")) onClickDiff?.(change, true);
        }}
        onKeyDown={(e) => {
          if (onClickDiff && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            onClickDiff(change);
          }
        }}
      >
        {onSetStaged ? (
          <span
            className="flex shrink-0 items-center"
            // The row opens a diff on click; the checkbox must not.
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <Checkbox
              checked={change.staged}
              disabled={busy}
              onCheckedChange={(v) => onSetStaged([change], v === true)}
              aria-label={`${change.staged ? "Unstage" : "Stage"} ${change.relative}`}
            />
          </span>
        ) : null}
        <span
          className={cn(
            "w-3 shrink-0 text-center font-mono text-[10px] font-semibold tabular-nums",
            STATUS_TONE[change.status],
          )}
        >
          {STATUS_LETTER[change.status]}
        </span>
        <span className="flex min-w-0 flex-1 flex-col leading-tight">
          <span
            className={cn(
              "truncate text-[11.5px]",
              change.status === "deleted" && "line-through opacity-70",
            )}
          >
            {name}
          </span>
          {change.oldRelative ? (
            <span className="text-muted-foreground truncate text-[10px]">
              {change.oldRelative} →
            </span>
          ) : dir ? (
            <span className="text-muted-foreground truncate text-[10px]">{dir}</span>
          ) : null}
        </span>
        <DiffStats change={change} />
        {onDiscard ? (
          <span className="ml-1 hidden shrink-0 items-center group-focus-within:flex group-hover:flex">
            <IconTooltip label="Discard changes" side="bottom">
              <Button
                variant="ghost"
                size="icon"
                className="text-muted-foreground hover:text-destructive size-5"
                onClick={(e) => {
                  e.stopPropagation();
                  onDiscard(change);
                }}
                aria-label={`Discard changes to ${change.relative}`}
              >
                <CornerUpLeft size={11} strokeWidth={2} />
              </Button>
            </IconTooltip>
          </span>
        ) : null}
      </div>
    </li>
  );
}, sameRow);

// Compact `+N -M` chip after the file name. Hidden on hover so the discard
// button has room. Binary entries show "bin"; rows with no stats render nothing.
function DiffStats({ change }: { change: GitChange }) {
  if (change.binary) {
    return (
      <span className="text-muted-foreground ml-1 shrink-0 text-[10px] group-hover:hidden">
        bin
      </span>
    );
  }
  if (change.added === 0 && change.removed === 0) return null;
  return (
    <span className="ml-1 flex shrink-0 items-center gap-1 text-[10px] tabular-nums group-hover:hidden">
      {change.added > 0 ? <span className="text-diff-added">+{change.added}</span> : null}
      {change.removed > 0 ? <span className="text-diff-removed">−{change.removed}</span> : null}
    </span>
  );
}
