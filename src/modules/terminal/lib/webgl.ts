import { WebglAddon } from "@xterm/addon-webgl";

import { wallpaperActive } from "./session-helpers";
import type { Session } from "./sessionState";

/**
 * WebGL renderer management for a terminal session. Centralizes the
 * load/dispose dance (with context-loss recovery) that otherwise gets
 * copy-pasted at every site that toggles the renderer: first attach, the
 * wallpaper sync, the font-size effect, and the WebGL-pref effect.
 *
 * The WebGL renderer in `@xterm/addon-webgl` has a known issue (xterm.js
 * #4054) where an rgba `theme.background` alpha-multiplies the foreground
 * glyphs too, so callers dispose it while a wallpaper is active and the DOM
 * renderer takes over (independent per-cell bg/fg). See
 * `syncRendererForWallpaper`.
 */

/**
 * Auto-reload attempts after a GPU context loss, per session. Locking Windows
 * (and driver resets, and blowing past Chromium's ~16-live-context ceiling with
 * enough panes) fires `webglcontextlost`; the addon waits 3s for a restore and
 * then gives up. Disposing without re-loading drops the pane to the DOM
 * renderer — an order of magnitude slower — silently, for the rest of the
 * session, which reads as "TEDI got sluggish after I unlocked". Capped so a
 * genuine context storm settles on the DOM renderer instead of ping-ponging.
 */
const MAX_CONTEXT_LOSS_RELOADS = 3;
const CONTEXT_LOSS_RELOAD_DELAY_MS = 1_000;

/**
 * Losses further apart than this belong to separate events rather than to one
 * storm, so the budget starts over.
 *
 * Without it the budget is per SESSION, not per storm, and every lock of the
 * machine spends one: the third lock of a window that has been open all day
 * exhausts it, and every pane then sits on the DOM renderer - an order of
 * magnitude slower - until TEDI is restarted. That is the same "sluggish after
 * I unlocked" the budget exists to prevent, reached by a different road. A
 * genuine storm fires its losses seconds apart, well inside this.
 */
const CONTEXT_LOSS_BURST_MS = 60_000;

/**
 * What a context loss arriving at `now` does to a session's loss counters, and
 * whether it still has budget to auto-reload.
 *
 * Split out as a pure function because the rule it encodes - three reloads per
 * STORM, not three per session - is the difference between "sluggish for a
 * second after unlocking" and "sluggish until TEDI is restarted", and the real
 * one only runs behind a GPU driver resetting.
 */
export function nextContextLossState(
  reloads: number,
  lastLossAt: number,
  now: number,
): { reloads: number; lastLossAt: number; mayReload: boolean } {
  // Nothing lost for a while, so whatever storm those reloads belonged to is
  // over and this loss opens a new one.
  const priors = now - lastLossAt > CONTEXT_LOSS_BURST_MS ? 0 : reloads;
  const mayReload = priors < MAX_CONTEXT_LOSS_RELOADS;
  return { reloads: mayReload ? priors + 1 : priors, lastLossAt: now, mayReload };
}

/** The one private field of the addon's renderer this module reaches into. */
type BlinkOwner = { _renderer?: { _cursorBlinkStateManager?: { dispose(): void } } };

/**
 * Dispose a WebGL addon, and the cursor blink timer its renderer leaves behind.
 *
 * `@xterm/addon-webgl` 0.19 registers every disposable of `WebglRenderer` for
 * disposal except `_cursorBlinkStateManager`. Dispose the addon of a FOCUSED
 * terminal and that manager's 600 ms `setInterval` keeps running, and its
 * callback closes over the renderer: the GL canvas and its context, the
 * link-layer canvas, the whole glyph atlas and, through it, the terminal itself
 * can never be collected.
 *
 * TEDI disposes and re-creates the addon every time a pane is hidden and shown,
 * so that was one leaked renderer per tab switch. Measured on a window open for
 * a day with 7 terminals: 1,599 live canvas elements of which 11 were in the
 * document, 385 of them orphaned link layers and 382 orphaned 512x512 atlas
 * pages, 631 MB of canvas memory in a 1.17 GB renderer. Those 385 dead
 * renderers also each held a GL context, which is what pushed live panes past
 * Chromium's ~16-context ceiling and into the context-loss storms below.
 *
 * The timer is stopped AFTER the addon is disposed: by then the terminal has
 * switched renderers, so nothing can start a new one on the dead renderer.
 */
function disposeAddon(webgl: WebglAddon): void {
  try {
    webgl.dispose();
  } catch {
    /* ignore */
  }
  try {
    // shortcut: reads a private field of addon-webgl 0.19; drop this once the
    // addon registers `_cursorBlinkStateManager` for disposal itself.
    (webgl as unknown as BlinkOwner)._renderer?._cursorBlinkStateManager?.dispose();
  } catch {
    /* ignore */
  }
}

/**
 * Whether this session should be holding a GL context at all. Every condition
 * lives here rather than being re-checked at each of the five call sites (first
 * attach, wallpaper sync, font-size, font-family, the WebGL pref), because
 * missing one at any single site silently strands a context.
 *
 * `visible` is the load-bearing one: an inactive tab keeps its pane mounted
 * under `display: none` (see `TerminalPane`), so without it the atlas and the GL
 * context stay charged to the GPU process for a pane nobody can see, and
 * Chromium's ~16-live-context ceiling then starts evicting the contexts of panes
 * that ARE visible - which is the context-loss storm `MAX_CONTEXT_LOSS_RELOADS`
 * exists to absorb.
 */
export function shouldUseWebgl(s: Session): boolean {
  const el = s.term.element;
  // Not while the terminal's element is out of the document: a pane coming back
  // from a detach (a workspace switch, a split) is marked visible a moment
  // before `attachSession` puts its element into the new container, and that
  // attach is what loads the renderer, against a container with a real size.
  return (
    s.webglEnabled && s.visible && el != null && el.isConnected !== false && !wallpaperActive()
  );
}

/**
 * Load the WebGL renderer onto the session's terminal and wire context-loss
 * recovery: a lost GL context disposes the addon (xterm falls back to the DOM
 * renderer) and schedules one re-load, up to `MAX_CONTEXT_LOSS_RELOADS`.
 * Swallows construction failures — some environments have no WebGL — leaving
 * the session on the DOM renderer. No-ops unless `shouldUseWebgl` agrees, so a
 * caller cannot light up a pane that should stay on the DOM renderer.
 */
export function loadWebglRenderer(s: Session): void {
  if (!shouldUseWebgl(s)) return;
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => {
      disposeAddon(webgl);
      if (s.webglAddon !== webgl) return;
      s.webglAddon = null;
      const next = nextContextLossState(s.webglLossReloads, s.webglLossAt, Date.now());
      s.webglLossReloads = next.reloads;
      s.webglLossAt = next.lastLossAt;
      if (!next.mayReload) {
        console.warn("WebGL context lost repeatedly; staying on the DOM renderer");
        return;
      }
      // Delay so the GPU process has settled before we ask for a new context;
      // re-entering through the wallpaper sync keeps the "should it be on at
      // all" decision in one place.
      setTimeout(() => {
        if (s.disposed || s.webglAddon || !s.term.element) return;
        syncRendererForWallpaper(s);
      }, CONTEXT_LOSS_RELOAD_DELAY_MS);
    });
    s.term.loadAddon(webgl);
    s.webglAddon = webgl;
  } catch (e) {
    console.warn("WebGL renderer unavailable:", e);
  }
}

/**
 * Dispose any active WebGL renderer on the session and clear the slot. Also the
 * way to let go of it before `term.dispose()`: xterm disposes a loaded addon on
 * its own, but through the path that leaves the blink timer running (see
 * `disposeAddon`), and a closed terminal is usually the focused one.
 */
export function disposeWebglRenderer(s: Session): void {
  if (!s.webglAddon) return;
  disposeAddon(s.webglAddon);
  s.webglAddon = null;
}

/**
 * Toggle the WebGL renderer in/out depending on whether the pane is on screen,
 * a wallpaper is active, and the user pref allows it. WebGL is disposed when
 * the wallpaper turns on (so semi-transparent cell backgrounds render correctly
 * via the DOM renderer) and re-loaded when it turns off, and likewise dropped
 * while the pane sits in an inactive tab. This is the single "should it be on at
 * all" decision, so it is also what hands a hidden pane's context back.
 */
export function syncRendererForWallpaper(s: Session): void {
  const wantWebgl = shouldUseWebgl(s);
  if (wantWebgl && !s.webglAddon) {
    loadWebglRenderer(s);
  } else if (!wantWebgl && s.webglAddon) {
    disposeWebglRenderer(s);
  }
}
