import { registerBridge } from "@/modules/automation/bridge";
import { Chat, type UIMessage } from "@ai-sdk/react";
import { lastAssistantMessageIsCompleteWithApprovalResponses } from "ai";
import { create } from "zustand";
import {
  DEFAULT_MODEL_ID,
  providerNeedsKey,
  providersServingModel,
  tryGetModel,
  type DynamicModelId,
  type ProviderId,
} from "../config";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { BUILTIN_AGENTS } from "../lib/agents";
import {
  discardCheckpoint,
  getCheckpoint,
  openCheckpoint,
  restoreCheckpoints,
  turnsSince,
  type RestoreOutcome,
} from "../lib/checkpoint";
import { useAgentsStore } from "./agentsStore";
import { usePlanStore } from "./planStore";
import { useSubagentRunStore } from "./subagentRunStore";
import { useGoalStore } from "./goalStore";
import { disarmGoalRun, isGoalRunArmed, pauseGoalRun } from "../lib/goalRunner";
import { settleInterruptedToolParts } from "../lib/toolHistory";
import { useTodosStore } from "./todoStore";
import { toast } from "@/components/ui/toast";
import { EMPTY_PROVIDER_KEYS, type ProviderKeys } from "../lib/keyring";
import {
  deleteSessionData,
  deriveTitle,
  loadAll,
  loadMessages,
  newSessionId,
  saveActiveId,
  saveMessages,
  saveNow,
  saveSessionsList,
  type SessionMeta,
} from "../lib/sessions";
import type { CompactStages } from "../lib/compact";
import { disposeSessionShell } from "../tools/shell";
import type { AgentRunMetrics } from "../lib/transport";
import { createContextAwareTransport } from "../lib/transport";
import type { ToolContext } from "../tools/tools";

const OVERFLOW_RECOVERY_KEEP_TAIL = 12;

/**
 * Provider that owns `modelId`. `explicit` is the provider the user picked
 * alongside the id and wins over an id lookup, so an id served by two providers
 * (`deepseek-v4-pro` on both DeepSeek and SumoPod) resolves to the chosen one.
 * An unknown id falls back to SumoPod: those are runtime-detected SumoPod models
 * whose registry has not re-hydrated yet.
 */
function resolveProvider(modelId: DynamicModelId, explicit?: ProviderId): ProviderId {
  return explicit ?? tryGetModel(modelId)?.provider ?? "sumopod";
}

/**
 * What App.tsx wires into the store each render: the live workspace, and the
 * pane and terminal controls the agent drives.
 *
 * DERIVED from ToolContext rather than restated. These are the same functions,
 * supplied once by App and handed to the tool layer, so writing the signatures
 * out twice meant two places to change and no way to notice when only one was
 * changed. The `Pick` names WHICH of them cross this boundary: the
 * session-scoped members (keys, abort signal, read cache) belong to a turn,
 * not to the app.
 */
type Live = Pick<
  ToolContext,
  | "getCwd"
  | "getWorkspaceRoot"
  | "injectIntoActivePty"
  | "openTerminal"
  | "openTerminalAdvanced"
  | "consolidateTerminalsIntoGroup"
  | "groupLeavesIntoTab"
  | "rotatePaneSplit"
  | "closeTerminalLeaf"
  | "runInActiveTerminal"
  | "listTerminals"
  | "injectIntoTerminal"
  | "runInTerminal"
  | "isTerminalBusy"
  | "isTerminalAltScreen"
> & {
  /** Path of the file in the active editor, for the per-turn <env> block. Not
   *  a ToolContext member: no tool reads it. */
  getActiveFile: () => string | null;
  /** Activate the tab owning that terminal ordinal and focus its leaf. False
   *  when no live terminal carries it. Drives the clickable #N chips in chat,
   *  which is a UI affordance rather than a tool. */
  focusTerminal: (ordinal: number) => boolean;
};

export type AgentRunStatus = "idle" | "thinking" | "streaming" | "awaiting-approval" | "error";

/** Cumulative token usage for the active session. Reset on switch/clear.
 *  `cached` is the slice of `input` that hit the provider's prompt cache. */
export type SessionUsage = {
  input: number;
  output: number;
  cached: number;
};

/** Most-recent compaction event. Drives the pulse badge and hovercard line
 *  next to the context indicator. Includes Stage 1 so every pass surfaces. */
export type LastCompact = {
  at: number;
  stages: CompactStages;
};

export type AgentMeta = {
  status: AgentRunStatus;
  step: string | null;
  approvalsPending: number;
  error: string | null;
  usage: SessionUsage;
  lastCompact: LastCompact | null;
  /** Latest local request accounting only. Never persisted or sent anywhere. */
  runMetrics: AgentRunMetrics | null;
};

const ZERO_USAGE: SessionUsage = { input: 0, output: 0, cached: 0 };

const IDLE_META: AgentMeta = {
  status: "idle",
  step: null,
  approvalsPending: 0,
  error: null,
  usage: ZERO_USAGE,
  lastCompact: null,
  runMetrics: null,
};

export type PendingSelection = {
  id: string;
  text: string;
  source: "terminal" | "editor" | "web";
  /** The chip's label, when the source's own name is not enough. */
  name?: string;
  /** A picture of what was selected, sent with the text. */
  imageUrl?: string;
};

export type OpenEditorFile = {
  /** Absolute path. Unique key and the arg to attachFileByPath. */
  path: string;
  /** Display name (basename). */
  name: string;
};

export type QueuedPrompt = {
  id: string;
  text: string;
  enqueuedAt: number;
  /** The chat it was queued in. The queue is shared, and without this a prompt
   *  queued (or a `/loop` tick fired) in one chat drained into whichever chat
   *  was open next - a queued `/goal clear` hit the WRONG goal. */
  sessionId: string | null;
};

export type ApprovalResponder = (approvalId: string, approved: boolean) => void;

type StoreState = {
  live: Live;
  setLive: (live: Live) => void;

  /**
   * Set by AgentRunBridge each render. Lets surfaces outside the chat hook
   * tree (e.g. the AI diff tab) resolve approvals via the active session's
   * `addToolApprovalResponse`.
   */
  approvalResponder: ApprovalResponder | null;
  setApprovalResponder: (fn: ApprovalResponder | null) => void;
  respondToApproval: (approvalId: string, approved: boolean) => void;
  /** Also set by AgentRunBridge: opens a file-mutation card's diff tab, on request. */
  approvalDiffOpener: ((part: unknown) => void) | null;
  setApprovalDiffOpener: (fn: ((part: unknown) => void) | null) => void;

  apiKeys: ProviderKeys;
  setApiKeys: (keys: ProviderKeys) => void;
  setApiKey: (provider: ProviderId, key: string | null) => void;

  selectedModelId: DynamicModelId;
  /** Provider picked alongside selectedModelId. Wins when two providers
   *  detect the same model id, regardless of refresh order. */
  selectedProvider: ProviderId;
  setSelectedModelId: (id: DynamicModelId, provider?: ProviderId) => void;

  openMini: () => void;

  panelOpen: boolean;
  openPanel: () => void;
  closePanel: () => void;
  togglePanel: () => void;

  focusSignal: number;
  pendingPrefill: string | null;
  focusInput: (prefill?: string | null) => void;
  consumePrefill: () => string | null;

  pendingSelections: PendingSelection[];
  attachSelection: (
    text: string,
    source: PendingSelection["source"],
    extra?: Pick<PendingSelection, "name" | "imageUrl">,
  ) => void;
  consumeSelections: () => PendingSelection[];

  /** Files open in editor leaves. Surfaced as suggestion chips above the AI
   *  input; clicking promotes to an attachment. */
  openEditorFiles: OpenEditorFile[];
  setOpenEditorFiles: (files: OpenEditorFile[]) => void;

  /** Prompts queued via Ctrl/Cmd+Enter while the agent is busy. Fired
   *  one-by-one on idle. Text-only; attachments bind at send time. */
  promptQueue: QueuedPrompt[];
  /** Queue for `sessionId` (default: the active chat). */
  enqueuePrompt: (text: string, sessionId?: string | null) => void;
  removeQueuedPrompt: (id: string) => void;
  /** Take the next prompt queued for `sessionId`, leaving other chats' alone. */
  consumeNextQueuedPrompt: (sessionId: string) => QueuedPrompt | null;
  clearPromptQueue: () => void;

  agentMeta: AgentMeta;
  patchAgentMeta: (patch: Partial<AgentMeta>) => void;
  resetAgentMeta: () => void;

  // Sessions
  sessionsHydrated: boolean;
  sessions: SessionMeta[];
  activeSessionId: string | null;
  hydrateSessions: () => Promise<void>;
  newSession: () => string;
  switchSession: (id: string) => void;
  deleteSession: (id: string) => void;
  renameSession: (id: string, title: string) => void;
  /** Persist messages of a session and bump its updatedAt + auto-title. */
  persistMessages: (id: string, messages: UIMessage[]) => void;

  showHistoryPicker: boolean;
  setShowHistoryPicker: (open: boolean) => void;
};

const NOOP_LIVE: Live = {
  getCwd: () => null,
  injectIntoActivePty: () => false,
  getWorkspaceRoot: () => null,
  getActiveFile: () => null,
  openTerminal: () => false,
  openTerminalAdvanced: () => ({ ok: false, error: "live bridge not ready" }),
  consolidateTerminalsIntoGroup: () => ({ ok: false, error: "live bridge not ready" }),
  groupLeavesIntoTab: () => ({ ok: false, error: "live bridge not ready" }),
  rotatePaneSplit: () => ({ ok: false, error: "live bridge not ready" }),
  closeTerminalLeaf: () => ({ ok: false, error: "live bridge not ready" }),
  runInActiveTerminal: () => false,
  listTerminals: () => [],
  focusTerminal: () => false,
  injectIntoTerminal: () => false,
  runInTerminal: () => false,
  isTerminalBusy: () => true,
  isTerminalAltScreen: () => false,
};

// Per-session Chat instances. The transport reads keys lazily, so key changes
// don't require rebuilds. Bounded by CHAT_LRU_CAP: LRU chats hibernate
// (messages flush, Chat dropped); re-open rebuilds from disk.
const chats = new Map<string, Chat<UIMessage>>();
/** ToolContext per live chat, mirroring `chats`. See `getToolContext`. */
const toolContexts = new Map<string, ToolContext>();
const CHAT_LRU_CAP = 10;

/**
 * Sessions that exist in memory but have never been written to disk. An empty
 * chat is not history: `newSession` leaves it here, and the first persisted
 * message is what commits it to the sessions list. Nothing is lost if the app
 * quits first - there was nothing in it.
 */
const unsavedSessions = new Set<string>();

/**
 * The sessions list as it should exist ON DISK. Every write goes through this:
 * the in-memory list carries the empty chats too, and a save triggered by some
 * OTHER session would otherwise smuggle them onto disk.
 */
function savedList(sessions: SessionMeta[]): SessionMeta[] {
  return unsavedSessions.size === 0 ? sessions : sessions.filter((x) => !unsavedSessions.has(x.id));
}

/** The active (or named) session's ToolContext, or undefined before the first
 *  chat exists. Only for read-only UI such as the tool picker; a turn always
 *  uses the context the transport was built with. */
export function getToolContext(sessionId?: string): ToolContext | undefined {
  if (sessionId) return toolContexts.get(sessionId);
  const id = useChatStore.getState().activeSessionId;
  return id ? toolContexts.get(id) : undefined;
}

function touchChatLRU(sessionId: string): void {
  const existing = chats.get(sessionId);
  if (!existing) return;
  chats.delete(sessionId);
  chats.set(sessionId, existing);
}

function hibernateOldestChat(): void {
  let guard = chats.size + 1;
  while (chats.size > CHAT_LRU_CAP && guard-- > 0) {
    const oldest = chats.keys().next().value;
    if (oldest === undefined) return;
    const activeId = useChatStore.getState().activeSessionId;
    // Never evict the active session. Move to tail and try next.
    if (oldest === activeId) {
      touchChatLRU(oldest);
      continue;
    }
    const victim = chats.get(oldest);
    if (victim) {
      try {
        void victim.stop();
      } catch {
        // already stopped
      }
      // Snapshot the in-memory messages back to `seedMessages` so the next
      // getOrCreateChat re-hydrates correctly. Disk could be stale if the
      // debounced persist hasn't fired.
      seedMessages.set(oldest, victim.messages);
      // Durably persist before eviction. Drop any pending debounced write FIRST
      // (without flushing) so its older snapshot can't land last and clobber the
      // fresh tail; then write the live snapshot.
      const pend = pendingPersist.get(oldest);
      if (pend) {
        clearTimeout(pend.timer);
        pendingPersist.delete(oldest);
      }
      void saveMessages(oldest, victim.messages).then(() => saveNow());
    } else {
      flushPersistEntry(oldest);
    }
    chats.delete(oldest);
    toolContexts.delete(oldest);
    // Retain readCaches: tiny, and still valid after rehydration.
  }
}
// Initial messages for a session, populated at hydration and consumed when
// the matching Chat is constructed.
const seedMessages = new Map<string, UIMessage[]>();

// Monotonic token so a slow loadMessages from an earlier switchSession can't
// flip the active session after a newer switch already won. EVERY change of
// the active session bumps it, the instant ones included: a pending load must
// lose to a cached switch or a new chat as much as to another load.
let switchSeq = 0;

// Trailing debounce for per-token persistence. Without it we'd serialize the
// full message array and round-trip to the store on every token. Flush on
// idle via `flushPersist`.
//
// 2s, not 300ms, because ONE `set()` here rewrites the WHOLE store file: every
// session lives in one `tedi-sessions.json` under `messages:<id>` (see
// sessions.ts), so the plugin's autoSave serializes all of them on any change.
// Measured at 1.6 MB / 9 sessions, 300ms meant ~3 full-file writes a second for
// the entire length of every reply, and it grows with history.
//
// Safe because the tail never depends on this timer: AgentRunBridge flushes the
// moment status leaves streaming, on session switch, and on unmount, and
// hibernateOldestChat writes through before evicting. The only exposure is a
// hard crash mid-reply, which now costs ~2s of streamed text instead of ~300ms.
// The real fix is one file per session; this is the cheap 7x until then.
const PERSIST_DEBOUNCE_MS = 2000;
const pendingPersist = new Map<
  string,
  { latest: UIMessage[]; timer: ReturnType<typeof setTimeout> }
>();

function flushPersistEntry(id: string) {
  const entry = pendingPersist.get(id);
  if (!entry) return;
  clearTimeout(entry.timer);
  pendingPersist.delete(id);
  // Force a durable write: flush points (idle, switch, unmount) must guarantee
  // the tail survives an abrupt quit, not just re-arm the autoSave debounce.
  void saveMessages(id, entry.latest).then(() => saveNow());
}

export function flushPersist(id?: string): void {
  if (id) {
    flushPersistEntry(id);
    return;
  }
  for (const key of Array.from(pendingPersist.keys())) flushPersistEntry(key);
}

// Periodic safety flush (every 5s) alongside the debounce. Ensures tail
// messages survive a crash even if the debounced timer hasn't fired yet.
let periodicFlushTimer: ReturnType<typeof setInterval> | undefined;
function ensurePeriodicFlush(): void {
  if (periodicFlushTimer !== undefined) return;
  periodicFlushTimer = setInterval(() => flushPersist(), 5000);
}
ensurePeriodicFlush();

// Per-session throttle so a chain of high-context turns doesn't fire a toast
// per turn. Auto-compact surfaces at most once per 12 seconds.
const AUTO_COMPACT_TOAST_THROTTLE_MS = 12_000;
const lastAutoCompactToastAt = new Map<string, number>();

// Per-session read cache. `edit`/`multi_edit` enforce read-before-edit via
// membership. Module-scoped so restore-checkpoint can clear it: after a
// restore, the model's read history is gone, the cache must follow.
const readCaches = new Map<string, Set<string>>();

function getReadCache(sessionId: string): Set<string> {
  let cache = readCaches.get(sessionId);
  if (!cache) {
    cache = new Set<string>();
    readCaches.set(sessionId, cache);
  }
  return cache;
}

function makeChat(sessionId: string): Chat<UIMessage> {
  const readCache = getReadCache(sessionId);
  // Per-turn working-directory pin. Set once at turn start by the transport;
  // while pinned, tools resolve paths against the snapshot instead of the live
  // active terminal, so switching tabs mid-turn can't relocate the agent. Held
  // in the closure (not a clone) so the ctx identity stays stable and
  // buildTools' per-ctx cache keeps hitting across turns.
  let turnPinned = false;
  let pinnedCwd: string | null = null;
  let pinnedWorkspaceRoot: string | null = null;
  // Session-lifetime pin for the system prompt's workspace root. Separate from
  // the per-turn pin above and never reset: see `pinSessionWorkspaceRoot`.
  let promptWorkspaceRoot: string | null = null;
  const toolContext: ToolContext = {
    getCwd: () => (turnPinned ? pinnedCwd : useChatStore.getState().live.getCwd()),
    getWorkspaceRoot: () =>
      turnPinned ? pinnedWorkspaceRoot : useChatStore.getState().live.getWorkspaceRoot(),
    pinTurnCwd: (cwd, workspaceRoot) => {
      turnPinned = true;
      pinnedCwd = cwd;
      pinnedWorkspaceRoot = workspaceRoot;
    },
    // Only a REAL root pins. A session opened before any workspace is loaded
    // would otherwise pin `null` and never see project memory at all.
    pinSessionWorkspaceRoot: (liveWorkspaceRoot) => {
      if (promptWorkspaceRoot === null) promptWorkspaceRoot = liveWorkspaceRoot;
      return promptWorkspaceRoot;
    },
    injectIntoActivePty: (text) => useChatStore.getState().live.injectIntoActivePty(text),
    openTerminal: (cwd) => useChatStore.getState().live.openTerminal(cwd),
    openTerminalAdvanced: (opts) => useChatStore.getState().live.openTerminalAdvanced(opts),
    consolidateTerminalsIntoGroup: (targetTabId) =>
      useChatStore.getState().live.consolidateTerminalsIntoGroup(targetTabId),
    groupLeavesIntoTab: (leafIds, targetTabId) =>
      useChatStore.getState().live.groupLeavesIntoTab(leafIds, targetTabId),
    rotatePaneSplit: (leafId, direction) =>
      useChatStore.getState().live.rotatePaneSplit(leafId, direction),
    closeTerminalLeaf: (leafId) => useChatStore.getState().live.closeTerminalLeaf(leafId),
    runInActiveTerminal: (command) => useChatStore.getState().live.runInActiveTerminal(command),
    listTerminals: () => useChatStore.getState().live.listTerminals(),
    injectIntoTerminal: (target, text) =>
      useChatStore.getState().live.injectIntoTerminal(target, text),
    runInTerminal: (target, command) => useChatStore.getState().live.runInTerminal(target, command),
    isTerminalBusy: (target) => useChatStore.getState().live.isTerminalBusy(target),
    isTerminalAltScreen: (target) => useChatStore.getState().live.isTerminalAltScreen(target),
    readCache,
    getSessionId: () => sessionId,
    getApiKeys: () => useChatStore.getState().apiKeys,
    getSelectedModelId: () => useChatStore.getState().selectedModelId,
    getSelectedProvider: () => useChatStore.getState().selectedProvider,
  };
  // Published so UI outside the turn (the tool picker) can enumerate the exact
  // tool set this session would send, MCP included, without inventing a second
  // stub context that would resolve a different cwd and open a second MCP
  // connection. Keyed like `chats` and dropped alongside it.
  toolContexts.set(sessionId, toolContext);

  // `agentMeta` is ONE global field, rendered for the active session only, but
  // these callbacks keep firing for background sessions. Every write must be
  // gated by the producing session id or switching away mid-turn corrupts the
  // now-active session's step label, counters and badges. A background error is
  // not lost: AgentRunBridge re-derives it when the user switches back.
  const isActiveSession = () => useChatStore.getState().activeSessionId === sessionId;

  const transport = createContextAwareTransport({
    getKeys: () => useChatStore.getState().apiKeys,
    toolContext,
    getPersistedMessages: () => chats.get(sessionId)?.messages ?? [],
    persistCompactedMessages: (messages, info) => {
      const chat = chats.get(sessionId);
      if (chat) chat.messages = messages;
      flushPersist(sessionId);
      void saveMessages(sessionId, messages);
      if (!isActiveSession()) return;
      useChatStore.getState().patchAgentMeta({
        lastCompact: {
          at: Date.now(),
          stages: { lossless: 0, reasoning: 0, elided: 0, dropped: info.dropped },
        },
      });
      toast(
        `Context full: compacted chat and kept the last ${Math.min(info.kept, OVERFLOW_RECOVERY_KEEP_TAIL)} messages before retrying.`,
        { variant: "warning" },
      );
    },
    getModelId: () => useChatStore.getState().selectedModelId,
    getSelectedProvider: () => useChatStore.getState().selectedProvider,
    getCustomInstructions: () => usePreferencesStore.getState().customInstructions,
    getLmstudioBaseURL: () => usePreferencesStore.getState().lmstudioBaseURL,
    getOpenaiCompatibleBaseURL: () => usePreferencesStore.getState().openaiCompatibleBaseURL,
    getAgentPersona: () => {
      const s = useAgentsStore.getState();
      const all = s.all();
      const a = all.find((x) => x.id === s.activeId) ?? BUILTIN_AGENTS[0];
      return { name: a.name, instructions: a.instructions };
    },
    getLive: () => {
      const live = useChatStore.getState().live;
      return {
        cwd: live.getCwd(),
        workspaceRoot: live.getWorkspaceRoot(),
        activeFile: live.getActiveFile(),
        terminals: live.listTerminals(),
      };
    },
    getPlanMode: () => usePlanStore.getState().active,
    onStep: (step) => {
      if (!isActiveSession()) return;
      useChatStore.getState().patchAgentMeta({ step });
    },
    onUsage: (delta) => {
      if (!isActiveSession()) return;
      // Accumulate per-step usage so the UI can show cache hit ratio.
      useChatStore.setState((state) => ({
        agentMeta: {
          ...state.agentMeta,
          usage: {
            input: state.agentMeta.usage.input + delta.inputTokens,
            output: state.agentMeta.usage.output + delta.outputTokens,
            cached: state.agentMeta.usage.cached + delta.cachedInputTokens,
          },
        },
      }));
    },
    onRunMetrics: (runMetrics) => {
      if (!isActiveSession()) return;
      useChatStore.getState().patchAgentMeta({ runMetrics });
    },
    onCompact: ({ stages }) => {
      if (!isActiveSession()) return;
      const now = Date.now();
      // Reflect every pass in agentMeta so the pulse badge fires each time.
      useChatStore.getState().patchAgentMeta({ lastCompact: { at: now, stages } });
      // Toast is heavier: only on Stage 2 elision or Stage 3 drop, throttled.
      if (stages.elided === 0 && stages.dropped === 0) return;
      const last = lastAutoCompactToastAt.get(sessionId) ?? 0;
      if (now - last < AUTO_COMPACT_TOAST_THROTTLE_MS) return;
      lastAutoCompactToastAt.set(sessionId, now);
      if (stages.dropped > 0) {
        const msg =
          stages.elided > 0
            ? `Auto-compacted: dropped ${stages.dropped} old message${stages.dropped === 1 ? "" : "s"}, elided ${stages.elided} tool result${stages.elided === 1 ? "" : "s"} (context near limit).`
            : `Auto-compacted: dropped ${stages.dropped} old message${stages.dropped === 1 ? "" : "s"} to fit context.`;
        toast(msg, { variant: "warning" });
      } else {
        toast(
          `Auto-compacted: elided ${stages.elided} old tool result${stages.elided === 1 ? "" : "s"} to reclaim context.`,
          { variant: "info" },
        );
      }
    },
    onFinishMeta: (info) => {
      // A repetition stop means the model is stuck. Continuing an armed goal
      // from there only buys it more turns of the same call.
      if (info.stopReason === "tool-repetition" && isGoalRunArmed(sessionId)) {
        pauseGoalRun(sessionId, "the model kept repeating the same tool call");
      }
      if (!isActiveSession()) return;
      // Surface non-normal stop reasons so the user sees why the agent paused.
      if (info.stopReason === "step-cap") {
        toast("Stopped after reaching the per-turn step limit. Reply to continue.", {
          variant: "warning",
        });
      } else if (info.stopReason === "tool-repetition") {
        toast("Stopped: model was repeating the same tool call. Tell it what you actually need.", {
          variant: "warning",
        });
      } else if (info.stopReason === "no-progress") {
        toast("Stopped: model went idle without making progress. Reply to continue.", {
          variant: "info",
        });
      }
    },
  });

  const initialMessages = seedMessages.get(sessionId);
  seedMessages.delete(sessionId);

  const chat: Chat<UIMessage> = new Chat<UIMessage>({
    id: sessionId,
    transport,
    messages: initialMessages,
    sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses,
    onFinish: ({ messages, isAbort }) => {
      // Runs in `makeRequest`'s finally, BEFORE its auto-send check: settling
      // the stopped tool parts here is what keeps Stop from re-running the
      // command it just stopped (see `settleInterruptedToolParts`).
      let final = messages;
      if (isAbort) {
        const settled = settleInterruptedToolParts(messages);
        if (settled !== messages) {
          chat.messages = settled;
          final = settled;
        }
      }
      // Persist regardless of which session is active: AgentRunBridge mirrors
      // only the active one, so a background turn would be lost on restart.
      // persistMessages is debounced, so the active path shares this entry.
      useChatStore.getState().persistMessages(sessionId, final);
    },
    onError: (e) => {
      // Only reflect the error on the global meta if this is the active
      // session; a background session's error surfaces via AgentRunBridge when
      // the user switches to it (it re-derives status from the chat).
      if (!isActiveSession()) return;
      useChatStore.getState().patchAgentMeta({
        status: "error",
        error: e instanceof Error ? e.message : String(e),
      });
    },
  });
  return chat;
}

export const useChatStore = create<StoreState>((set, get) => ({
  live: NOOP_LIVE,
  setLive: (live) => set({ live }),

  approvalResponder: null,
  setApprovalResponder: (fn) => set({ approvalResponder: fn }),
  respondToApproval: (approvalId, approved) => {
    const fn = get().approvalResponder;
    if (fn) fn(approvalId, approved);
  },
  approvalDiffOpener: null,
  setApprovalDiffOpener: (fn) => set({ approvalDiffOpener: fn }),

  apiKeys: { ...EMPTY_PROVIDER_KEYS },
  setApiKeys: (keys) => set({ apiKeys: keys }),
  setApiKey: (provider, key) => {
    set({ apiKeys: { ...get().apiKeys, [provider]: key } });
  },

  selectedModelId: DEFAULT_MODEL_ID,
  selectedProvider: tryGetModel(DEFAULT_MODEL_ID)?.provider ?? "openai",
  setSelectedModelId: (id, provider) => {
    const resolved =
      provider ??
      tryGetModel(id)?.provider ??
      // Fallback: keep current provider rather than guess.
      get().selectedProvider;
    // The transport snapshots `selectedModelId` once per `sendMessages` call,
    // so an in-flight agent run stays bound to whatever it started with. A
    // mid-turn swap only takes effect on the next user prompt. This is
    // intentional: restarting the stream mid-flight would lose partial work
    // and surprise the user.
    set({ selectedModelId: id, selectedProvider: resolved });
  },

  // `openMini` kept under its old name for callers; aliases the sidebar open.
  openMini: () => set({ panelOpen: true }),

  panelOpen: false,
  openPanel: () => set({ panelOpen: true }),
  closePanel: () => set({ panelOpen: false }),
  togglePanel: () => set((s) => ({ panelOpen: !s.panelOpen })),

  focusSignal: 0,
  pendingPrefill: null,
  focusInput: (prefill = null) =>
    set((s) => ({
      panelOpen: true,
      focusSignal: s.focusSignal + 1,
      pendingPrefill: prefill ?? null,
    })),
  consumePrefill: () => {
    const v = get().pendingPrefill;
    if (v != null) set({ pendingPrefill: null });
    return v;
  },

  pendingSelections: [],
  attachSelection: (text, source, extra) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const id = `sel-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    set((s) => ({
      panelOpen: true,
      focusSignal: s.focusSignal + 1,
      pendingSelections: [...s.pendingSelections, { id, text: trimmed, source, ...extra }],
    }));
  },
  consumeSelections: () => {
    const v = get().pendingSelections;
    if (v.length > 0) set({ pendingSelections: [] });
    return v;
  },

  promptQueue: [],
  enqueuePrompt: (text, sessionId) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const item: QueuedPrompt = {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      text: trimmed,
      enqueuedAt: Date.now(),
      sessionId: sessionId === undefined ? get().activeSessionId : sessionId,
    };
    set((s) => ({ promptQueue: [...s.promptQueue, item] }));
  },
  removeQueuedPrompt: (id) =>
    set((s) => ({ promptQueue: s.promptQueue.filter((p) => p.id !== id) })),
  consumeNextQueuedPrompt: (sessionId) => {
    const queue = get().promptQueue;
    const i = queue.findIndex((q) => q.sessionId === sessionId);
    if (i === -1) return null;
    const next = queue[i];
    set({ promptQueue: queue.filter((_, j) => j !== i) });
    return next;
  },
  clearPromptQueue: () => set({ promptQueue: [] }),

  openEditorFiles: [],
  setOpenEditorFiles: (files) => {
    // Only write when (path, name) actually changed; the sync effect fires
    // on every tabs array re-reference.
    const prev = get().openEditorFiles;
    if (prev.length === files.length) {
      let same = true;
      for (let i = 0; i < prev.length; i++) {
        if (prev[i].path !== files[i].path || prev[i].name !== files[i].name) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    set({ openEditorFiles: files });
  },

  agentMeta: IDLE_META,
  patchAgentMeta: (patch) => set((s) => ({ agentMeta: { ...s.agentMeta, ...patch } })),
  resetAgentMeta: () => set({ agentMeta: IDLE_META }),

  sessionsHydrated: false,
  sessions: [],
  activeSessionId: null,

  hydrateSessions: async () => {
    if (get().sessionsHydrated) return;
    const { sessions, activeId } = await loadAll();

    // Resume the last active conversation exactly as it was. Creating a fresh
    // chat on every launch made history look persisted while hiding the user's
    // latest turn behind a new session.
    let nextSessions = sessions;
    let resumeId = activeId && sessions.some((s) => s.id === activeId) ? activeId : sessions[0]?.id;
    if (!resumeId) {
      resumeId = newSessionId();
      const fresh: SessionMeta = {
        id: resumeId,
        title: "New chat",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      nextSessions = [fresh];
      unsavedSessions.add(resumeId);
    }
    const persisted = await loadMessages(resumeId);
    if (persisted && persisted.length > 0) seedMessages.set(resumeId, persisted);
    await saveActiveId(resumeId);

    set({
      sessions: nextSessions,
      activeSessionId: resumeId,
      sessionsHydrated: true,
    });
  },

  newSession: () => {
    const id = newSessionId();
    const meta: SessionMeta = {
      id,
      title: "New chat",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const next = [meta, ...get().sessions];
    unsavedSessions.add(id);
    switchSeq++;
    set({ sessions: next, activeSessionId: id, agentMeta: IDLE_META });
    // No `saveSessionsList` here: see `unsavedSessions`. `saveActiveId` still
    // runs so a first message resumes on the right chat; hydrate already drops
    // an active id that names no saved session.
    void saveActiveId(id);
    return id;
  },

  switchSession: (id) => {
    if (get().activeSessionId === id) return;
    if (!get().sessions.some((s) => s.id === id)) return;

    // Lazy-seed the chat with persisted messages on first open; subsequent
    // switches reuse the cached Chat.
    const flip = () => {
      set({ activeSessionId: id, agentMeta: IDLE_META });
      void saveActiveId(id);
    };
    const myTurn = ++switchSeq;
    if (chats.has(id) || seedMessages.has(id)) {
      flip();
      return;
    }
    void loadMessages(id).then((m) => {
      if (myTurn !== switchSeq) return; // a newer switch superseded this one
      if (m && m.length > 0 && !chats.has(id)) seedMessages.set(id, m);
      flip();
    });
  },

  deleteSession: (id) => {
    const remaining = get().sessions.filter((s) => s.id !== id);
    chats.get(id)?.stop();
    chats.delete(id);
    toolContexts.delete(id);
    seedMessages.delete(id);
    const pend = pendingPersist.get(id);
    if (pend) {
      clearTimeout(pend.timer);
      pendingPersist.delete(id);
    }
    discardCheckpoint(id);
    unsavedSessions.delete(id);
    readCaches.delete(id);
    lastAutoCompactToastAt.delete(id);
    // Tear down the persistent Rust shell (one per chat) so the child process
    // and IO pipes are released. Without this, deletes leak zombie shells.
    disposeSessionShell(id);
    void deleteSessionData(id);
    void useTodosStore.getState().clearSession(id);
    useSubagentRunStore.getState().clearSession(id);
    useGoalStore.getState().clearGoal(id);
    disarmGoalRun(id);

    if (remaining.length === 0) {
      const fresh: SessionMeta = {
        id: newSessionId(),
        title: "New chat",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      unsavedSessions.add(fresh.id);
      set({ sessions: [fresh], activeSessionId: fresh.id, agentMeta: IDLE_META });
      // Empty, NOT `[fresh]`: the stand-in has nothing in it, and the list has
      // to be written anyway or the chat just deleted returns on restart.
      void saveSessionsList([]);
      void saveActiveId(fresh.id);
      return;
    }

    const wasActive = get().activeSessionId === id;
    const nextActive = wasActive ? remaining[0].id : get().activeSessionId;
    // Reset agent meta when the active session changes, else the deleted
    // session's token usage / compaction badge lingers on the new one.
    set({
      sessions: remaining,
      activeSessionId: nextActive,
      ...(wasActive ? { agentMeta: IDLE_META } : {}),
    });
    void saveSessionsList(savedList(remaining));
    if (wasActive) void saveActiveId(nextActive);
  },

  renameSession: (id, title) => {
    const next = get().sessions.map((s) =>
      s.id === id ? { ...s, title, updatedAt: Date.now() } : s,
    );
    set({ sessions: next });
    // A rename is the user naming the chat, so it counts as content: an empty
    // one stops being a throwaway and is written like any other.
    unsavedSessions.delete(id);
    void saveSessionsList(savedList(next));
  },

  persistMessages: (id, messages) => {
    // Debounce the message-blob write so streaming doesn't hammer the store.
    const existing = pendingPersist.get(id);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      const entry = pendingPersist.get(id);
      if (!entry) return;
      pendingPersist.delete(id);
      void saveMessages(id, entry.latest);
    }, PERSIST_DEBOUNCE_MS);
    pendingPersist.set(id, { latest: messages, timer });

    const sessions = get().sessions;
    const meta = sessions.find((s) => s.id === id);
    if (!meta) return;

    // The chat has content now, so it earns its place in the list. Keyed off
    // the message rather than the title because an attachments-only opener
    // derives "New chat" and would otherwise never be saved at all.
    const commit = messages.length > 0 && unsavedSessions.delete(id);

    // Retitle only while untitled, and only when the derived title differs.
    const isUntitled = !meta.title || meta.title === "New chat";
    const nextTitle = isUntitled ? deriveTitle(messages) : meta.title;
    const retitled = nextTitle !== meta.title;
    if (!commit && !retitled) return;

    const next = retitled
      ? sessions.map((s) => (s.id === id ? { ...s, title: nextTitle, updatedAt: Date.now() } : s))
      : sessions;
    if (retitled) set({ sessions: next });
    void saveSessionsList(savedList(next));
  },

  showHistoryPicker: false,
  setShowHistoryPicker: (open: boolean) => set({ showHistoryPicker: open }),
}));

export function getActiveProviderKey(): string | null {
  const { selectedModelId, selectedProvider, apiKeys } = useChatStore.getState();
  return apiKeys[resolveProvider(selectedModelId, selectedProvider)] ?? null;
}

export function hasKeyForModel(modelId: DynamicModelId): boolean {
  const { apiKeys } = useChatStore.getState();
  // A model id can be served by more than one provider (e.g. claude-sonnet-4-6 on
  // both Anthropic and SumoPod). Usable if ANY serving provider is keyless or has
  // a key - so a legacy pick with no saved provider isn't dropped just because the
  // static-table provider (Anthropic) has no key while the real one (SumoPod) does.
  const serving = providersServingModel(modelId);
  const candidates = serving.length > 0 ? serving : [resolveProvider(modelId)];
  return candidates.some((p) => (providerNeedsKey(p) ? !!apiKeys[p] : true));
}

export function getOrCreateChat(sessionId: string): Chat<UIMessage> {
  const existing = chats.get(sessionId);
  if (existing) {
    touchChatLRU(sessionId);
    return existing;
  }
  const c = makeChat(sessionId);
  chats.set(sessionId, c);
  hibernateOldestChat();
  return c;
}

export function getChat(sessionId?: string): Chat<UIMessage> | undefined {
  if (sessionId) return chats.get(sessionId);
  const id = useChatStore.getState().activeSessionId;
  return id ? chats.get(id) : undefined;
}

export async function sendMessage(text: string): Promise<boolean> {
  const state = useChatStore.getState();
  const sessionId = state.activeSessionId;
  if (!sessionId) return false;
  if (
    providerNeedsKey(resolveProvider(state.selectedModelId, state.selectedProvider)) &&
    !getActiveProviderKey()
  )
    return false;
  // Restore-race guard: a new user message during `c.messages = trimmed`
  // would either be lost or land in an inconsistent state.
  if (restoringSessions.has(sessionId)) return false;
  const c = getOrCreateChat(sessionId);
  // Open a restore checkpoint just before appending the user message. Tools
  // called by the agent capture pre-mutation file state into it.
  openCheckpoint(sessionId, c.messages.length);
  await c.sendMessage({ text });
  return true;
}

export function stop(): void {
  const id = useChatStore.getState().activeSessionId;
  if (!id) return;
  // Also pauses an armed `/goal` run; see the composer's own stop for why.
  if (isGoalRunArmed(id)) pauseGoalRun(id, "stopped by you");
  void chats.get(id)?.stop();
}

/**
 * Synchronously open a restore checkpoint. For callers that dispatch
 * `chat.sendMessage` directly (composer submit, queue drain). Returns false
 * if a restore is in progress; the caller must then skip the send.
 */
export function openSendCheckpoint(sessionId: string | null): boolean {
  if (!sessionId) return false;
  if (restoringSessions.has(sessionId)) return false;
  const c = chats.get(sessionId);
  if (!c) return false;
  openCheckpoint(sessionId, c.messages.length);
  return true;
}

/**
 * Sessions mid-restore. Consulted by `openSendCheckpoint` and `sendMessage`
 * so a fast "Restore then Send" can't append during `c.messages = trimmed`.
 */
const restoringSessions = new Set<string>();

/**
 * Roll back to just before the user prompt at `messageIndex` (default: the
 * latest prompt). Reverts what every turn from there on did to files, newest
 * turn first, trims history to before that prompt, stops a running agent and
 * clears the read cache so the next turn re-reads. Returns null if there's
 * nothing to restore. The caller decides whether to put the prompt back in the
 * composer; `baselineMessageCount === messageIndex` says it was reached.
 */
export async function rewindToPrompt(messageIndex?: number): Promise<RestoreOutcome | null> {
  const sessionId = useChatStore.getState().activeSessionId;
  if (!sessionId) return null;
  const c = chats.get(sessionId);
  if (!c) return null;
  if (restoringSessions.has(sessionId)) return null;
  const index = messageIndex ?? getCheckpoint(sessionId)?.baselineMessageCount;
  if (index === undefined) return null;
  const turns = turnsSince(sessionId, index);
  if (turns === 0) return null;

  restoringSessions.add(sessionId);
  // An undo hands control back to the user. Trimming history leaves an older
  // assistant message at the tail, which an armed `/goal` would read as "a turn
  // just finished" and continue from, immediately re-doing what was undone.
  if (isGoalRunArmed(sessionId)) pauseGoalRun(sessionId, "restored to a checkpoint");
  try {
    // Stop any in-flight stream before mutating its message list.
    try {
      await c.stop();
    } catch {
      // already stopped
    }

    const outcome = await restoreCheckpoints(sessionId, turns);
    if (!outcome) return null;
    if (outcome.failures.length > 0) {
      // The turns that did come back are trimmed below; the one that failed
      // keeps its checkpoint and its prompt, so Restore can be retried.
      toast(
        `Restore incomplete: ${outcome.failures.map((f) => `${f.path}: ${f.error}`).join("; ")}`,
        { variant: "error" },
      );
    }
    if (outcome.baselineMessageCount === null) return null;

    // Trim history to before the oldest turn that was undone.
    const trimmed = c.messages.slice(0, outcome.baselineMessageCount);
    c.messages = trimmed;
    // Persist now so a session switch before the debounced write doesn't
    // lose the truncation.
    flushPersist(sessionId);
    await saveMessages(sessionId, trimmed);
    await saveNow();

    // Clear read-before-edit knowledge. Trimmed history no longer contains
    // the read_file results, so the next turn must re-read.
    readCaches.get(sessionId)?.clear();

    // Reset transient agent state. Any pending approvals refer to removed messages.
    useChatStore.setState({ agentMeta: IDLE_META });

    return outcome;
  } finally {
    restoringSessions.delete(sessionId);
  }
}

/**
 * Branch the active chat: a NEW chat holding every message before the one at
 * `messageIndex`, which becomes the active chat. Files are not touched, and the
 * original chat is left exactly as it was, so an alternative can be tried
 * without losing the first attempt. Returns the new session id.
 */
export function forkChatBefore(messageIndex: number): string | null {
  const state = useChatStore.getState();
  const fromId = state.activeSessionId;
  const c = fromId ? chats.get(fromId) : undefined;
  if (!fromId || !c || messageIndex < 0) return null;
  const messages = structuredClone(c.messages.slice(0, messageIndex));
  const title = state.sessions.find((x) => x.id === fromId)?.title ?? "Chat";
  const now = Date.now();
  const meta: SessionMeta = {
    id: newSessionId(),
    title: `${title} (fork)`,
    createdAt: now,
    updatedAt: now,
  };
  const next = [meta, ...state.sessions];
  seedMessages.set(meta.id, messages);
  // A fork with no history yet (from the first prompt) is as throwaway as any
  // empty chat until something is sent in it.
  if (messages.length === 0) unsavedSessions.add(meta.id);
  useChatStore.setState({ sessions: next, activeSessionId: meta.id, agentMeta: IDLE_META });
  if (messages.length > 0) void saveMessages(meta.id, messages);
  void saveSessionsList(savedList(next));
  void saveActiveId(meta.id);
  return meta.id;
}

/**
 * Automation surface for TEDI's own AI agent - ONE definition, two transports,
 * the same rule the settings and extension accessors follow.
 *
 * This is the category that had nothing in it. An outside CLI could read every
 * pane, terminal and editor but was blind to the agent living in the app beside
 * it: whether it was thinking, what it was working on, what it had been asked.
 * Two agents sharing a window and unable to see each other is the gap.
 *
 * `chats` is module-scoped and holds the LIVE `Chat` per session, so the
 * conversation is read from there rather than from the persisted file - the file
 * lags a turn behind, and lagging state read as current is the kind of silent
 * wrong answer this whole surface is built to avoid.
 *
 * Sending goes through `enqueuePrompt`, the same queue the composer drains, so a
 * prompt from outside is indistinguishable from one the user typed. It does NOT
 * bypass approval: whatever the agent then tries still raises its usual cards.
 */
const live = () => useChatStore.getState().live;

registerBridge({
  ai: () => {
    const s = useChatStore.getState();
    return {
      status: s.agentMeta.status,
      step: s.agentMeta.step,
      approvalsPending: s.agentMeta.approvalsPending,
      error: s.agentMeta.error,
      usage: s.agentMeta.usage,
      activeSessionId: s.activeSessionId,
      queued: s.promptQueue.length,
      sessions: s.sessions.map((x) => ({
        id: x.id,
        title: x.title,
        updatedAt: x.updatedAt,
        active: x.id === s.activeSessionId,
      })),
    };
  },
  /** The live conversation, newest last. `maxChars` because a long session
   *  is megabytes and no caller wants it in a tool result. */
  aiMessages: (sessionId?: string, maxChars = 8000) => {
    const id = sessionId ?? useChatStore.getState().activeSessionId;
    if (!id) return { error: "no active AI session" };
    const chat = chats.get(id);
    if (!chat) return { error: `session ${id} is not loaded in this window` };
    const rows = chat.messages.map((m) => ({
      role: m.role,
      // Only the text parts: a tool call's arguments and results are the
      // bulk of a message and almost never what the reader is after.
      text: (m.parts ?? [])
        .flatMap((p) => (p.type === "text" ? [p.text ?? ""] : []))
        .join("")
        .slice(0, 2000),
      tools: (m.parts ?? []).flatMap((p) => (p.type.startsWith("tool-") ? [p.type.slice(5)] : [])),
    }));
    let used = 0;
    const kept = [];
    for (let i = rows.length - 1; i >= 0; i--) {
      used += rows[i].text.length;
      kept.unshift(rows[i]);
      if (used > maxChars) break;
    }
    return { sessionId: id, total: rows.length, messages: kept };
  },
  // NEVER return a bare `null` from any of these. The driver's `#tedi`
  // helper reads `null` as "this function does not exist on this build" and
  // reports it as a missing automation surface. A sentence is the answer; null is
  // a different question.
  /**
   * Pane and terminal control, for the `pane` and `sh` MCP tools.
   *
   * Through `live`, NOT a chat's ToolContext. A context only exists once a chat
   * does, and a chat needs an API key, so without a key `pane` answered "no live
   * context" and `close all` reported closing 0 of 0. Moving panes has nothing to
   * do with AI. `live` is what every ToolContext delegates these to anyway, and
   * App sets it at boot.
   *
   * DELIBERATELY DUMB. No shell denylist, no transformer chain: `termRun` is the
   * bridge, and the guard belongs to the caller that has a policy. An outside agent
   * has its own approval model; TEDI's own runs `checkedShellCommand` first
   * (`ai/tools/tedi.ts`). Putting the check here would change the first as a side
   * effect of the second.
   */
  paneOpen: (opts: {
    cwd?: string | null;
    mode?: "tab" | "split";
    splitDir?: "row" | "col";
    targetTabId?: number | null;
  }) => live().openTerminalAdvanced(opts ?? {}),
  paneClose: (leafId: number) => live().closeTerminalLeaf(Number(leafId)),
  paneGroup: (leafIds: number[], tabId?: number) =>
    live().groupLeavesIntoTab(leafIds.map(Number), tabId),
  paneRotate: (leafId: number, dir?: "row" | "col") => live().rotatePaneSplit(Number(leafId), dir),
  paneConsolidate: (tabId: number) => live().consolidateTerminalsIntoGroup(Number(tabId)),
  termList: () => live().listTerminals(),
  termBusy: (leafId?: number) =>
    live().isTerminalBusy(leafId === undefined ? undefined : { leafId }),
  /** The half of `termBusy` that a write is ALLOWED to land in: a full-screen
   *  program reading its own input. */
  termAltScreen: (leafId?: number) =>
    live().isTerminalAltScreen(leafId === undefined ? undefined : { leafId }),
  termRun: (leafId: number | undefined, command: string) => {
    const ok =
      leafId === undefined
        ? live().runInActiveTerminal(String(command))
        : live().runInTerminal({ leafId: Number(leafId) }, String(command));
    return ok || "target terminal not found";
  },
  termInject: (leafId: number | undefined, text: string) => {
    const ok =
      leafId === undefined
        ? live().injectIntoActivePty(String(text))
        : live().injectIntoTerminal({ leafId: Number(leafId) }, String(text));
    return ok || "target terminal not found";
  },

  /** Queue a prompt for the agent, exactly as the composer would. */
  aiSend: (text: string) => {
    const t = String(text ?? "").trim();
    if (!t) return "empty prompt";
    useChatStore.getState().enqueuePrompt(t);
    return true;
  },
  aiNew: () => useChatStore.getState().newSession(),
  aiSwitch: (id: string) => {
    const s = useChatStore.getState();
    if (!s.sessions.some((x) => x.id === id)) return `No AI session "${id}".`;
    s.switchSession(id);
    return true;
  },
  aiStop: () => {
    stop();
    return true;
  },
});
