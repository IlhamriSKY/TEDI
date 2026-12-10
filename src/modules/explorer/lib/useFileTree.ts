import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FS_REFRESH_EVENT } from "./fsRefresh";
import { watchTree, type FsChange } from "./treeWatch";
import { joinPath } from "@/lib/path";
import { useVisibilityPoll } from "@/lib/windowResume";

export type DirEntry = {
  name: string;
  kind: "file" | "dir" | "symlink";
  size: number;
  mtime: number;
  /** Unix `"drwxr-xr-x"` (`ls -l` form) mode summary. Only set for remote
   *  (SFTP) entries; the local explorer leaves it undefined. Shown by the
   *  shared FileTreeNode. */
  permissions?: string;
  /** Remote only. True when the entry is a symlink - `kind` then describes
   *  what it RESOLVES to, so a linked directory still expands. */
  symlink?: boolean;
};

export type SortMode = "default" | "name-asc" | "name-desc" | "modified-desc" | "modified-asc";

type ChildrenState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "loaded"; entries: DirEntry[] }
  | { status: "error"; message: string };

type TreeState = Record<string, ChildrenState>;

function dirRank(k: DirEntry["kind"]): number {
  // Same ranks as the Rust default in fs/tree.rs.
  return k === "dir" ? 0 : k === "symlink" ? 1 : 2;
}

// Natural order: "file2" before "file10", case-insensitive. Built once, a
// Collator is far cheaper than `localeCompare` with options per comparison.
const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function nameCmp(a: DirEntry, b: DirEntry): number {
  return NAME_COLLATOR.compare(a.name, b.name);
}

function sortEntries(entries: DirEntry[], mode: SortMode): DirEntry[] {
  const out = entries.slice();
  switch (mode) {
    // Rust returns dirs-first by byte order; re-sort so names read naturally.
    case "default":
    case "name-asc":
      // Folders first, then by name. Same shape as Rust default - kept
      // separate from "default" so the radio reads as an explicit pick.
      out.sort((a, b) => dirRank(a.kind) - dirRank(b.kind) || nameCmp(a, b));
      break;
    case "name-desc":
      out.sort((a, b) => dirRank(a.kind) - dirRank(b.kind) || -nameCmp(a, b));
      break;
    case "modified-desc":
      // Pure mtime - folders and files mixed. Matches Finder's "Date Modified".
      out.sort((a, b) => b.mtime - a.mtime || nameCmp(a, b));
      break;
    case "modified-asc":
      out.sort((a, b) => a.mtime - b.mtime || nameCmp(a, b));
      break;
  }
  return out;
}

/** Polling interval (ms) for silent re-reads while the window is focused.
 *  The fallback when the host will not watch the root. */
const AUTO_REFRESH_MS = 4000;

/** With a watcher running the poll is only a safety net, for the change a watch
 *  can miss: a root replaced under the same path, a handle the OS dropped. */
const SAFETY_REFRESH_MS = 30_000;

/** Changes landing within this window are merged into one refresh. The Rust
 *  watcher already batches; this keeps a burst that straddles two batches from
 *  re-reading the same directory twice. */
const WATCH_COALESCE_MS = 120;

/** Re-exported for existing importers (e.g. gitDecorations). Owned by
 *  fsRefresh.ts, which also dispatches it. */
export { FS_REFRESH_EVENT };

/** Shallow listing equality, used to skip a repaint when a silent re-read
 *  returns the same directory. Exported for the SFTP tree, whose entry shape
 *  is identical. */
export function sameEntries(a: DirEntry[], b: DirEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.name !== y.name || x.kind !== y.kind || x.mtime !== y.mtime || x.size !== y.size)
      return false;
  }
  return true;
}

export type PendingCreate = {
  parentPath: string;
  kind: "file" | "dir";
};

/**
 * Parent directory, falling back to the ROOT rather than the `""` that
 * `lib/path`'s `dirname` returns: both callers below feed the result straight
 * to `fetchChildren`, which needs a directory to list. Accepts `\` as well so
 * the tree doesn't collapse to root after a rename or delete on Windows, where
 * Rust may hand back backslash paths.
 */
function parentDirOrRoot(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (i <= 0) return "/";
  return path.slice(0, i);
}

type Options = {
  onPathRenamed?: (from: string, to: string) => void;
  onPathDeleted?: (path: string) => void;
  /** When true, dot-prefixed entries are returned. */
  includeHidden?: boolean;
  /** Client-side sort applied on top of the Rust listing. Default: keep the
   *  Rust order (folders first + name-asc). */
  sortMode?: SortMode;
  /** Stop the auto-refresh poll while the tree body isn't rendered (the panel
   *  collapsed to its header). The git-decoration poll beside it already takes
   *  the same gate via `useGitStatusPoll(collapsed ? null : rootPath)`; without
   *  this one, collapsing the Explorer silenced the git subprocesses but left a
   *  `fs_read_dir` round-trip per expanded directory running every 4s for a
   *  tree nobody can see. Un-pausing refreshes once immediately, so expanding
   *  the panel never shows the pre-collapse listing. */
  paused?: boolean;
};

export function useFileTree(rootPath: string | null, options?: Options) {
  const sortMode = options?.sortMode ?? "default";
  const [rawNodes, setRawNodes] = useState<TreeState>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [pendingCreate, setPendingCreate] = useState<PendingCreate | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const includeHidden = options?.includeHidden ?? false;

  // Per-path generation counter so only the latest in-flight fetch commits.
  const fetchGen = useRef<Map<string, number>>(new Map());

  const fetchChildren = useCallback(
    async (path: string, opts: { silent?: boolean } = {}) => {
      const gen = (fetchGen.current.get(path) ?? 0) + 1;
      fetchGen.current.set(path, gen);
      // Silent refresh keeps previous entries visible until new ones land.
      if (!opts.silent) {
        setRawNodes((s) => ({ ...s, [path]: { status: "loading" } }));
      }
      try {
        const entries = await invoke<DirEntry[]>("fs_read_dir", {
          path,
          includeHidden,
        });
        if (fetchGen.current.get(path) !== gen) return;
        setRawNodes((s) => {
          // Skip the state update when the listing is unchanged.
          if (opts.silent) {
            const prev = s[path];
            if (prev?.status === "loaded" && sameEntries(prev.entries, entries)) {
              return s;
            }
          }
          return { ...s, [path]: { status: "loaded", entries } };
        });
      } catch (e) {
        if (fetchGen.current.get(path) !== gen) return;
        // Silent failures keep cached entries; foreground fetches still error.
        if (!opts.silent) {
          setRawNodes((s) => ({
            ...s,
            [path]: { status: "error", message: String(e) },
          }));
        }
      }
    },
    [includeHidden],
  );

  // Ref so the polling effect doesn't re-subscribe when `includeHidden` flips.
  const fetchChildrenRef = useRef(fetchChildren);
  fetchChildrenRef.current = fetchChildren;

  /** Silently re-reads only the currently-visible directories (root plus every
   *  expanded path). Collapsed dirs stay cached but aren't re-fetched, so the
   *  background IO doesn't grow with every directory ever opened this session.
   *  Only changed rows repaint. */
  const refreshAllLoaded = useCallback(() => {
    if (!rootPath) return;
    const dirs = new Set<string>([rootPath, ...expanded]);
    for (const p of dirs) {
      void fetchChildrenRef.current(p, { silent: true });
    }
  }, [rootPath, expanded]);

  const refreshAllLoadedRef = useRef(refreshAllLoaded);
  refreshAllLoadedRef.current = refreshAllLoaded;

  // Latest `nodes` ref for event handlers that shouldn't re-subscribe.
  const nodesRef = useRef(rawNodes);
  nodesRef.current = rawNodes;

  // Root change: reset state.
  useEffect(() => {
    fetchGen.current = new Map();
    if (!rootPath) {
      setRawNodes({});
      setExpanded(new Set());
      setPendingCreate(null);
      setRenaming(null);
      return;
    }
    setPendingCreate(null);
    setRenaming(null);
    setExpanded(new Set());
    setRawNodes({});
    void fetchChildren(rootPath);
    // Exclude `fetchChildren` from deps: `includeHidden` toggles are handled
    // by the dedicated effect below so the user's expanded state survives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootPath]);

  // Tracks the last `rootPath` this effect saw, so an includeHidden flip can be
  // told apart from a root change.
  const prevRootForHiddenRef = useRef(rootPath);

  // `includeHidden` flip: re-fetch every loaded directory in place; expansion
  // state stays.
  useEffect(() => {
    const rootChanged = prevRootForHiddenRef.current !== rootPath;
    prevRootForHiddenRef.current = rootPath;
    if (!rootPath) return;
    // Skip on a root change: the root-change effect already reset and fetched
    // the new root, and the stale `rawNodes` closure here still holds the
    // previous root's directories. Only refetch when includeHidden flipped.
    if (rootChanged) return;
    const loaded = Object.keys(rawNodes);
    for (const p of loaded) {
      void fetchChildren(p);
    }
    // Only run on flag change; depending on `rawNodes` would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [includeHidden, rootPath]);

  // Live updates. `fs_watch` reports the DIRECTORY LISTINGS that can have
  // changed, so a write TEDI did not make - a checkout, a build, another
  // editor - repaints within a fraction of a second. Only directories this tree
  // has actually loaded are re-read, and only changed rows repaint.
  const [watching, setWatching] = useState(false);
  const pausedRef = useRef(Boolean(options?.paused));
  pausedRef.current = Boolean(options?.paused);
  /** What the watcher reported while TEDI was not the window in use. */
  const missedRef = useRef<FsChange | null>(null);
  // Reaches the tree through refs only, so any render's copy does the same.
  const applyChange = (change: FsChange) => {
    if (change.rescan || change.dirs.length === 0) {
      refreshAllLoadedRef.current();
      return;
    }
    for (const dir of change.dirs) {
      if (fetchGen.current.has(dir) || nodesRef.current[dir]) {
        void fetchChildrenRef.current(dir, { silent: true });
      }
    }
  };
  useEffect(() => {
    if (!rootPath) {
      setWatching(false);
      return;
    }
    let cancelled = false;
    let timer: number | null = null;
    let pending: FsChange | null = null;
    const merge = (a: FsChange | null, b: FsChange): FsChange =>
      a ? { dirs: [...new Set([...a.dirs, ...b.dirs])], rescan: a.rescan || b.rescan } : b;
    const flush = () => {
      timer = null;
      const change = pending;
      pending = null;
      if (change) applyChange(change);
    };
    const watch = watchTree(rootPath, (change) => {
      // A backgrounded window takes the refresh when it returns, via the poll's
      // resume path; doing it now would only race the cold disk cache. What
      // moved is kept, so the return re-reads those listings and no others.
      if (document.visibilityState !== "visible" || !document.hasFocus()) {
        missedRef.current = merge(missedRef.current, change);
        return;
      }
      // A collapsed tree catches up on expand (the resume effect below).
      if (pausedRef.current) return;
      pending = merge(pending, change);
      if (timer === null) timer = window.setTimeout(flush, WATCH_COALESCE_MS);
    });
    void watch.active.then((ok) => {
      if (!cancelled) setWatching(ok);
    });
    return () => {
      cancelled = true;
      watch.dispose();
      if (timer !== null) window.clearTimeout(timer);
      missedRef.current = null;
      setWatching(false);
    };
    // `rootPath` only: the handler reaches the tree through refs, so depending
    // on it would tear the watch down and rebuild it on every listing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootPath]);

  // Auto-refresh to track external mutations. Triggers: window
  // focus/visibility (immediate), interval while focused, FS_REFRESH_EVENT
  // (targeted or full). Polling pauses on blur/hidden, and slows to the safety
  // cadence once the watcher above is live.
  //
  // With a watcher, a return to the window re-reads only the listings it saw
  // change while TEDI was away, and nothing when it saw nothing. It used to
  // re-read every loaded directory on every return, one `fs_read_dir` per
  // expanded folder, to learn almost every time that none had moved.
  const paused = Boolean(options?.paused);
  useVisibilityPoll(
    () => refreshAllLoadedRef.current(),
    watching ? SAFETY_REFRESH_MS : AUTO_REFRESH_MS,
    Boolean(rootPath) && !paused,
    () => {
      if (!watching) return refreshAllLoadedRef.current();
      const change = missedRef.current;
      missedRef.current = null;
      if (change) applyChange(change);
    },
  );

  // Catch up on whatever changed while the tree was paused.
  //
  // `useVisibilityPoll` re-arms its interval when it is re-enabled but does not
  // fire immediately (its own docstring says an on-enable refresh belongs to the
  // caller), so without this an Explorer expanded after a collapse would show
  // the pre-collapse listing until the next tick. The refresh is silent, and
  // `sameEntries` skips the repaint when nothing moved.
  const wasPausedRef = useRef(paused);
  useEffect(() => {
    const resumed = wasPausedRef.current && !paused;
    wasPausedRef.current = paused;
    if (resumed && rootPath) refreshAllLoadedRef.current();
  }, [paused, rootPath]);

  // A targeted refresh, deliberately NOT coalesced: it answers a mutation the
  // app just made, so it must never be dropped for landing near a focus change.
  useEffect(() => {
    if (!rootPath) return;
    const onRefreshEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ path?: string } | undefined>).detail;
      if (detail?.path) {
        // Refresh only the named directory.
        const p = detail.path;
        if (fetchGen.current.has(p) || nodesRef.current[p]) {
          void fetchChildrenRef.current(p, { silent: true });
        }
      } else {
        refreshAllLoadedRef.current();
      }
    };
    window.addEventListener(FS_REFRESH_EVENT, onRefreshEvent as EventListener);
    return () => window.removeEventListener(FS_REFRESH_EVENT, onRefreshEvent as EventListener);
    // Skip `nodes` from deps: `onRefreshEvent` reads it via ref, so
    // depending on it would re-subscribe listeners on every tree change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootPath]);

  const toggle = useCallback(
    (path: string) => {
      setExpanded((curr) => {
        const next = new Set(curr);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return next;
      });
      setRawNodes((curr) => {
        if (!curr[path] || curr[path].status === "error") {
          void fetchChildren(path);
        }
        return curr;
      });
    },
    [fetchChildren],
  );

  const expand = useCallback(
    (path: string) => {
      setExpanded((curr) => {
        if (curr.has(path)) return curr;
        const next = new Set(curr);
        next.add(path);
        return next;
      });
      setRawNodes((curr) => {
        if (!curr[path]) void fetchChildren(path);
        return curr;
      });
    },
    [fetchChildren],
  );

  const refresh = useCallback(
    (path: string) => {
      void fetchChildren(path);
    },
    [fetchChildren],
  );

  const collapseAll = useCallback(() => {
    setExpanded((curr) => (curr.size === 0 ? curr : new Set()));
  }, []);

  // --- mutations ---

  const beginCreate = useCallback(
    (parentPath: string, kind: "file" | "dir") => {
      setRenaming(null);
      setPendingCreate({ parentPath, kind });
      // Expand the parent so the input row is visible.
      if (rootPath && parentPath !== rootPath) {
        setExpanded((curr) => {
          if (curr.has(parentPath)) return curr;
          const next = new Set(curr);
          next.add(parentPath);
          return next;
        });
      }
      setRawNodes((curr) => {
        if (!curr[parentPath]) void fetchChildren(parentPath);
        return curr;
      });
    },
    [rootPath, fetchChildren],
  );

  const cancelCreate = useCallback(() => setPendingCreate(null), []);

  const commitCreate = useCallback(
    async (name: string) => {
      if (!pendingCreate) return;
      const trimmed = name.trim();
      if (!trimmed) {
        setPendingCreate(null);
        return;
      }
      const path = joinPath(pendingCreate.parentPath, trimmed);
      const cmd = pendingCreate.kind === "dir" ? "fs_create_dir" : "fs_create_file";
      try {
        await invoke(cmd, { path });
        await fetchChildren(pendingCreate.parentPath);
      } catch (e) {
        console.error(`${cmd} failed:`, e);
      } finally {
        setPendingCreate(null);
      }
    },
    [pendingCreate, fetchChildren],
  );

  const beginRename = useCallback((path: string) => {
    setPendingCreate(null);
    setRenaming(path);
  }, []);

  const cancelRename = useCallback(() => setRenaming(null), []);

  const commitRename = useCallback(
    async (newName: string) => {
      if (!renaming) return;
      const trimmed = newName.trim();
      const parent = parentDirOrRoot(renaming);
      const oldName = renaming.slice(parent === "/" ? 1 : parent.length + 1);
      if (!trimmed || trimmed === oldName) {
        setRenaming(null);
        return;
      }
      const to = joinPath(parent, trimmed);
      try {
        await invoke("fs_rename", { from: renaming, to });
        options?.onPathRenamed?.(renaming, to);
        await fetchChildren(parent);
      } catch (e) {
        console.error("fs_rename failed:", e);
      } finally {
        setRenaming(null);
      }
    },
    [renaming, fetchChildren, options],
  );

  const deletePath = useCallback(
    async (path: string) => {
      try {
        await invoke("fs_delete", { path });
        options?.onPathDeleted?.(path);
        await fetchChildren(parentDirOrRoot(path));
      } catch (e) {
        console.error("fs_delete failed:", e);
      }
    },
    [fetchChildren, options],
  );

  // Apply the user's sort preference on top of the raw listing. Re-sorts
  // every loaded directory whenever the mode flips, without refetching.
  const nodes = useMemo<TreeState>(() => {
    if (sortMode === "default") return rawNodes;
    const out: TreeState = {};
    for (const [path, state] of Object.entries(rawNodes)) {
      out[path] =
        state.status === "loaded"
          ? { status: "loaded", entries: sortEntries(state.entries, sortMode) }
          : state;
    }
    return out;
  }, [rawNodes, sortMode]);

  // Memoize the return so memo()'d children don't invalidate on every parent
  // render. Only changed slices bump identity.
  return useMemo(
    () => ({
      nodes,
      expanded,
      pendingCreate,
      renaming,
      toggle,
      expand,
      refresh,
      collapseAll,
      beginCreate,
      cancelCreate,
      commitCreate,
      beginRename,
      cancelRename,
      commitRename,
      deletePath,
      joinPath,
    }),
    [
      nodes,
      expanded,
      pendingCreate,
      renaming,
      toggle,
      expand,
      refresh,
      collapseAll,
      beginCreate,
      cancelCreate,
      commitCreate,
      beginRename,
      cancelRename,
      commitRename,
      deletePath,
    ],
  );
}
