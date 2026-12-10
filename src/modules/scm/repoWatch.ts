import { useEffect, useRef, useState } from "react";
import { createHostWatch } from "@/lib/hostWatch";
import { useVisibilityPoll } from "@/lib/windowResume";
import { forgetGitReads } from "./api";

/** The cadence every git view polled at before the watcher, and still the
 *  fastest any of them refreshes: a burst of changes costs at most what the
 *  poll did, never more. */
const POLL_MS = 2500;
/** With a watcher running the poll is only a safety net, for the one change a
 *  watcher can miss: a tracked file that also matches an ignore pattern,
 *  edited outside TEDI. Coming back to the window refreshes regardless. */
const SAFETY_MS = 30_000;

/**
 * How many times its own duration a refresh waits before the next one, when a
 * change asked for it or the fast poll did. The cadences above assume a status
 * costs a tenth of a second. A checkout of 52,000 files with 787 modified LFS
 * files measured 4.6 s, and at one refresh per 2.5 s that is git running
 * without a break. Four times the cost keeps it under a quarter of the time;
 * an ordinary repository never reaches the threshold and is paced as before.
 */
const CHANGE_COST_FACTOR = 4;
/** The same for the safety poll, which finds nothing new almost every time. */
const SAFETY_COST_FACTOR = 20;
/** A refresh that returned faster than this ran no git: it joined a call
 *  already in flight, and says nothing about what a status costs. */
const MIN_MEASURED_MS = 30;

/** The least time between the starts of two change-driven refreshes, for a
 *  repository whose last status took `cost` ms. */
export function changeGapMs(cost: number): number {
  return Math.max(POLL_MS, cost * CHANGE_COST_FACTOR);
}

/** Whether a timer tick should refresh: `sinceLast` ms after the previous
 *  refresh started, for a status that took `cost` ms. */
export function pollDue(sinceLast: number, cost: number, watching: boolean): boolean {
  return sinceLast >= cost * (watching ? SAFETY_COST_FACTOR : CHANGE_COST_FACTOR);
}

/** What a change can have moved; mirrors Rust `git::watch::RepoChange`. A
 *  refresh called WITHOUT one (the poll, a return to the window, arming) must
 *  assume everything moved. */
export type RepoChange = {
  /** `git status` may read differently. */
  tracked: boolean;
  /** The ignored list may read differently: an ignored path came or went. */
  ignored: boolean;
};

/**
 * Hear about changes to the repository at `root` (its toplevel, as `git_status`
 * reports it). One host watcher per root, shared by the Explorer, a second
 * Explorer, an extension's folder tree and Source Control. Each change first
 * forgets in-flight git reads: one that started before the change must not be
 * handed to the refresh the change is about to trigger.
 */
export const watchRepo = createHostWatch<RepoChange>("git_watch", "git_unwatch", forgetGitReads);

/**
 * Keep a local repository's git state fresh: on a change when the host can
 * watch `watchRoot`, on the old 2.5 s poll when it cannot or when there is no
 * repository to watch yet (so a `git init` is still noticed).
 *
 * The rules are the poll's rules, so nothing a user sees gets worse: nothing
 * runs while TEDI is not the window in use, and changes are throttled to one
 * refresh per 2.5 s. What changes is the idle case - an untouched working tree
 * now costs no git process at all - and the first change after a quiet spell,
 * which refreshes ~250 ms after it lands instead of whenever the next tick
 * happened to fall.
 *
 * Coming back to the window refreshes only what the watcher saw move while
 * TEDI was away, and nothing when it saw nothing. Every return used to run a
 * whole status and ignored listing per view, three to five git processes at
 * the exact moment the window has to respond, almost always to learn that
 * nothing had changed. Without a watcher a return still refreshes everything.
 *
 * `refresh` receives what moved when a watcher says so, merged across every
 * change the throttle held back, and nothing when it runs for any other reason.
 * It returns its promise so the refresh can be timed: see `CHANGE_COST_FACTOR`.
 */
export function useRepoRefresh(
  refresh: (change?: RepoChange) => void | Promise<unknown>,
  watchRoot: string | null,
  enabled: boolean,
): void {
  const [watching, setWatching] = useState(false);
  const latest = useRef(refresh);
  latest.current = refresh;
  /** What the watcher reported while TEDI was not the window in use. */
  const missed = useRef<RepoChange | null>(null);
  /** When the last refresh started and how long a real one last took. */
  const pace = useRef({ last: 0, cost: 0 });
  // Reads through refs only, so the one made on the first render serves all.
  const run = useRef((change?: RepoChange) => {
    const started = Date.now();
    pace.current.last = started;
    void Promise.resolve(latest.current(change))
      .catch(() => {})
      .finally(() => {
        const took = Date.now() - started;
        if (took >= MIN_MEASURED_MS) pace.current.cost = took;
      });
  }).current;

  useVisibilityPoll(
    () => {
      if (pollDue(Date.now() - pace.current.last, pace.current.cost, watching)) run();
    },
    watching ? SAFETY_MS : POLL_MS,
    enabled,
    () => {
      if (!watching) return run();
      const change = missed.current;
      missed.current = null;
      if (change) run(change);
    },
  );

  useEffect(() => {
    if (!enabled || !watchRoot) return;
    let cancelled = false;
    let timer: number | null = null;
    let held: RepoChange | null = null;
    const flush = () => {
      timer = null;
      const change = held;
      held = null;
      run(change ?? undefined);
    };
    const merge = (a: RepoChange | null, b: RepoChange): RepoChange =>
      a ? { tracked: a.tracked || b.tracked, ignored: a.ignored || b.ignored } : b;
    const watch = watchRepo(watchRoot, (change) => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) {
        missed.current = merge(missed.current, change);
        return;
      }
      held = merge(held, change);
      if (timer !== null) return;
      const due = pace.current.last + changeGapMs(pace.current.cost);
      timer = window.setTimeout(flush, Math.max(0, due - Date.now()));
    });
    void watch.active.then((ok) => {
      if (cancelled) return;
      setWatching(ok);
      if (!ok) return;
      // A change between the fetch that revealed this root and the watcher
      // arming would otherwise wait out the safety poll. Refresh EVERYTHING:
      // whatever a message managed to hold before the arm resolved is a subset.
      if (timer !== null) window.clearTimeout(timer);
      held = null;
      missed.current = null;
      flush();
    });
    return () => {
      cancelled = true;
      watch.dispose();
      if (timer !== null) window.clearTimeout(timer);
      missed.current = null;
      setWatching(false);
    };
  }, [watchRoot, enabled]);
}
