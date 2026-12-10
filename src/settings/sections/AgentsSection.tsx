import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  WIDE_DIALOG_WIDTH,
} from "@/components/ui/dialog";
import { IconTooltip } from "@/components/ui/icon-tooltip";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { DESTRUCTIVE_ACTION } from "@/lib/toolbarButton";
import { AGENT_ICONS } from "@/modules/ai/components/AgentSwitcher";
import { BUILTIN_AGENTS, type Agent, type AgentIconId } from "@/modules/ai/lib/agents";
import { isValidHandle, normalizeHandle, type Snippet } from "@/modules/ai/lib/snippets";
import { newAgentId, useAgentsStore } from "@/modules/ai/store/agentsStore";
import { newSnippetId, useSnippetsStore } from "@/modules/ai/store/snippetsStore";
import { Switch } from "@/components/ui/switch";
import { usePreferencesStore } from "@/modules/settings/preferences";
import {
  APPROVAL_MODE_META,
  setApprovalMode,
  setCustomInstructions,
  setDebugEnabled,
  type ApprovalMode,
} from "@/modules/settings/store";
import { useEffect, useMemo, useRef, useState } from "react";
import { Label } from "../components/Label";
import { SectionHeader } from "../components/SectionHeader";
import { SettingRow } from "../components/SettingRow";
import { SettingSelect } from "../components/SettingSelect";
import { SystemPromptsCard } from "./components/SystemPromptsCard";
import { SubagentsCard } from "./components/SubagentsCard";
import { McpServersCard } from "./components/McpServersCard";
import { ApprovalRulesCard } from "./components/ApprovalRulesCard";
import { HooksCard } from "./components/HooksCard";
import { SettingsAccordion } from "../components/SettingsAccordion";
import { CircleCheck, Pencil, Plus, RefreshCw, Sparkles, Trash2 } from "lucide-react";

const ICON_OPTIONS: AgentIconId[] = [
  "coder",
  "architect",
  "reviewer",
  "security",
  "designer",
  "spark",
];

const APPROVAL_MODE_OPTIONS = (Object.keys(APPROVAL_MODE_META) as ApprovalMode[]).map((mode) => ({
  value: mode,
  label: APPROVAL_MODE_META[mode].label,
}));

export function AgentsSection() {
  const approvalMode = usePreferencesStore((s) => s.approvalMode);
  const customInstructions = usePreferencesStore((s) => s.customInstructions);
  const debugEnabled = usePreferencesStore((s) => s.debugEnabled);
  const customAgents = useAgentsStore((s) => s.customAgents);
  const builtinOverrides = useAgentsStore((s) => s.builtinOverrides);
  const activeAgentId = useAgentsStore((s) => s.activeId);
  const setActiveAgentId = useAgentsStore((s) => s.setActiveId);
  const upsertAgent = useAgentsStore((s) => s.upsert);
  const removeAgent = useAgentsStore((s) => s.remove);
  const resetBuiltin = useAgentsStore((s) => s.resetBuiltin);
  const hydrateAgents = useAgentsStore((s) => s.hydrate);
  // Merge from subscribed slices so re-renders fire on overrides or custom changes.
  const allAgents = useMemo(
    () => [
      ...BUILTIN_AGENTS.map((a) =>
        builtinOverrides[a.id] ? { ...builtinOverrides[a.id], builtIn: true } : a,
      ),
      ...customAgents,
    ],
    [builtinOverrides, customAgents],
  );

  const snippets = useSnippetsStore((s) => s.snippets);
  const upsertSnippet = useSnippetsStore((s) => s.upsert);
  const removeSnippet = useSnippetsStore((s) => s.remove);
  const hydrateSnippets = useSnippetsStore((s) => s.hydrate);

  useEffect(() => {
    void hydrateAgents();
    void hydrateSnippets();
  }, [hydrateAgents, hydrateSnippets]);

  const [editingAgent, setEditingAgent] = useState<Agent | null>(null);
  const [editingSnippet, setEditingSnippet] = useState<Snippet | null>(null);
  const [pendingAction, setPendingAction] = useState<{
    kind: "deleteAgent" | "resetAgent" | "deleteSnippet";
    id: string;
    name: string;
  } | null>(null);

  return (
    <div className="flex flex-col gap-6">
      <SectionHeader
        title="Agents"
        description="Pick a persona and define sub-agents. Switch agents from the input bar; switch tools, including sub-agents, from the tool picker there. Every built-in prompt stays editable under System prompts."
      />

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <Label>Agents</Label>
          <Button
            size="sm"
            variant="outline"
            className="h-8 gap-1.5 px-2 text-[11px]"
            onClick={() =>
              setEditingAgent({
                id: newAgentId(),
                name: "New agent",
                description: "",
                instructions: "",
                icon: "spark",
                builtIn: false,
              })
            }
          >
            <Plus size={12} strokeWidth={1.75} />
            New agent
          </Button>
        </div>
        {/* auto-fill: as many columns as the width holds, so the boxes reflow
            with the Settings window instead of a fixed two. */}
        <div className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-1.5">
          {allAgents.map((a) => {
            const overridden = a.builtIn && !!builtinOverrides[a.id];
            return (
              <AgentCard
                key={a.id}
                agent={a}
                active={a.id === activeAgentId}
                overridden={overridden}
                onActivate={() => setActiveAgentId(a.id)}
                onEdit={() => setEditingAgent(a)}
                onDelete={
                  a.builtIn
                    ? null
                    : () => setPendingAction({ kind: "deleteAgent", id: a.id, name: a.name })
                }
                onReset={
                  a.builtIn && overridden
                    ? () => setPendingAction({ kind: "resetAgent", id: a.id, name: a.name })
                    : null
                }
              />
            );
          })}
        </div>
      </section>

      <SubagentsCard />

      <McpServersCard />

      {/* The mode the "Always allowed" list below is read against. It was only
          on the agent switcher in the chat, so this page explained Ask and Semi
          without showing which one was on. */}
      <SettingRow
        title="Approval mode"
        description={`${APPROVAL_MODE_META[approvalMode].description}. Applies to every chat, and is the same choice as on the agent switcher.`}
      >
        <SettingSelect
          label="Approval mode"
          value={approvalMode}
          options={APPROVAL_MODE_OPTIONS}
          onChange={(v) => void setApprovalMode(v)}
        />
      </SettingRow>

      <ApprovalRulesCard />

      <HooksCard />

      <SettingsAccordion
        title="Snippets"
        description={
          <>
            Reusable instructions you can drop into any prompt with{" "}
            <code className="bg-muted/50 rounded px-1 font-mono">&gt;handle</code>.
          </>
        }
        summary={
          snippets.length > 0
            ? `${snippets.length} snippet${snippets.length === 1 ? "" : "s"}`
            : "None yet"
        }
      >
        <div className="flex flex-col gap-2">
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 px-2 text-[11px]"
              onClick={() =>
                setEditingSnippet({
                  id: newSnippetId(),
                  handle: "",
                  name: "",
                  description: "",
                  content: "",
                })
              }
            >
              <Plus size={12} strokeWidth={1.75} />
              New snippet
            </Button>
          </div>

          {snippets.length === 0 ? (
            <div className="border-border/60 bg-card/30 text-muted-foreground rounded-lg border border-dashed px-4 py-6 text-center text-[11px]">
              No snippets yet. Create one and insert it with{" "}
              <code className="font-mono">&gt;handle</code> in the AI input.
            </div>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {snippets.map((s) => (
                <li
                  key={s.id}
                  className="border-border/60 bg-card flex items-center gap-2 rounded-lg border px-3 py-2"
                >
                  <code className="bg-muted/50 text-muted-foreground rounded px-1.5 py-0.5 font-mono text-[11px]">
                    &gt;{s.handle}
                  </code>
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-[12px] font-medium">{s.name}</span>
                    {s.description ? (
                      <span className="text-muted-foreground truncate text-[10.5px]">
                        {s.description}
                      </span>
                    ) : null}
                  </div>
                  <IconTooltip label="Edit" side="left">
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-7"
                      onClick={() => setEditingSnippet(s)}
                      aria-label="Edit"
                    >
                      <Pencil size={12} strokeWidth={1.75} />
                    </Button>
                  </IconTooltip>
                  <IconTooltip label="Delete" side="left">
                    <Button
                      size="icon"
                      variant="ghost"
                      className={cn(DESTRUCTIVE_ACTION, "size-7")}
                      onClick={() =>
                        setPendingAction({
                          kind: "deleteSnippet",
                          id: s.id,
                          name: s.name || `>${s.handle}`,
                        })
                      }
                      aria-label="Delete"
                    >
                      <Trash2 size={12} strokeWidth={1.75} />
                    </Button>
                  </IconTooltip>
                </li>
              ))}
            </ul>
          )}
        </div>
      </SettingsAccordion>

      {/* Three siblings, not one accordion wrapping another. "Advanced &
          debugging" used to hold the debug switch, custom instructions AND
          SystemPromptsCard - which renders its own accordion, so prompts sat two
          levels deep and the section summary had to describe three unrelated
          things at once. Each of these names exactly what it holds. */}
      <SettingsAccordion
        title="Custom instructions"
        description="Your own standing instructions, appended to every prompt. Applies to the main agent and every sub-agent."
        summary={customInstructions.trim() ? "Set" : "None"}
      >
        <CustomInstructionsBlock value={customInstructions} />
      </SettingsAccordion>

      <SystemPromptsCard />

      <SettingsAccordion
        title="Debugging"
        description="Inspect exactly what TEDI sends to the provider. For diagnosing a bad reply or a rejected request; off is right for everyone else."
        summary={debugEnabled ? "On" : "Off"}
      >
        <SettingRow
          title="Capture requests"
          description="Record every request (system prompt, messages, model, params, tool list) and view or download it as JSON from the Debug button in the chat input bar. Kept in memory only, last 30 requests. API keys and auth headers are never captured."
        >
          <Switch checked={debugEnabled} onCheckedChange={(v) => void setDebugEnabled(v)} />
        </SettingRow>
      </SettingsAccordion>

      <AgentEditorDialog
        agent={editingAgent}
        existing={customAgents}
        onClose={() => setEditingAgent(null)}
        onSave={(a) => {
          upsertAgent(a);
          setEditingAgent(null);
        }}
      />
      <SnippetEditorDialog
        snippet={editingSnippet}
        existing={snippets}
        onClose={() => setEditingSnippet(null)}
        onSave={(s) => {
          upsertSnippet(s);
          setEditingSnippet(null);
        }}
      />

      <AlertDialog open={pendingAction !== null} onOpenChange={(o) => !o && setPendingAction(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingAction?.kind === "resetAgent"
                ? "Reset agent to default?"
                : pendingAction?.kind === "deleteSnippet"
                  ? "Delete snippet?"
                  : "Delete agent?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingAction
                ? pendingAction.kind === "resetAgent"
                  ? `"${pendingAction.name}" will be restored to its built-in defaults; your edits will be discarded.`
                  : `"${pendingAction.name}" will be permanently removed. This cannot be undone.`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (!pendingAction) return;
                if (pendingAction.kind === "deleteAgent") removeAgent(pendingAction.id);
                else if (pendingAction.kind === "resetAgent") resetBuiltin(pendingAction.id);
                else removeSnippet(pendingAction.id);
                setPendingAction(null);
              }}
            >
              {pendingAction?.kind === "resetAgent" ? "Reset" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function AgentCard({
  agent,
  active,
  overridden,
  onActivate,
  onEdit,
  onDelete,
  onReset,
}: {
  agent: Agent;
  active: boolean;
  overridden: boolean;
  onActivate: () => void;
  onEdit: (() => void) | null;
  onDelete: (() => void) | null;
  onReset: (() => void) | null;
}) {
  const Icon = AGENT_ICONS[agent.icon] ?? Sparkles;
  return (
    <div
      className={cn(
        "group bg-card flex min-w-0 items-center gap-2 rounded-lg border px-2.5 py-2 transition-colors",
        active
          ? "border-foreground/30 ring-foreground/10 ring-1"
          : "border-border/60 hover:border-border",
      )}
    >
      <div className="bg-muted/40 flex size-6 shrink-0 items-center justify-center rounded-md">
        <Icon size={13} strokeWidth={1.5} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium">
          <span className="truncate">{agent.name}</span>
          {agent.builtIn ? (
            <span className="bg-muted/50 text-muted-foreground shrink-0 rounded px-1 text-[9px] tracking-wide uppercase">
              Built-in
            </span>
          ) : null}
          {overridden ? (
            <span className="bg-icon-working/15 text-icon-working shrink-0 rounded px-1 text-[9px] tracking-wide uppercase">
              Edited
            </span>
          ) : null}
        </span>
        {agent.description ? (
          <span className="text-muted-foreground truncate text-[10.5px]" title={agent.description}>
            {agent.description}
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <div className="flex gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 has-focus-visible:opacity-100">
          {onEdit ? (
            <IconTooltip label="Edit" side="top">
              <Button
                size="icon"
                variant="ghost"
                className="size-6"
                onClick={onEdit}
                aria-label="Edit"
              >
                <Pencil size={11} strokeWidth={1.75} />
              </Button>
            </IconTooltip>
          ) : null}
          {onReset ? (
            <IconTooltip label="Reset to default" side="top">
              <Button
                size="icon"
                variant="ghost"
                className="text-muted-foreground hover:text-foreground size-6"
                onClick={onReset}
                aria-label="Reset"
              >
                <RefreshCw size={11} strokeWidth={1.75} />
              </Button>
            </IconTooltip>
          ) : null}
          {onDelete ? (
            <IconTooltip label="Delete" side="top">
              <Button
                size="icon"
                variant="ghost"
                className={cn(DESTRUCTIVE_ACTION, "size-6")}
                onClick={onDelete}
                aria-label="Delete"
              >
                <Trash2 size={11} strokeWidth={1.75} />
              </Button>
            </IconTooltip>
          ) : null}
        </div>
        <Button
          size="sm"
          variant={active ? "default" : "outline"}
          onClick={onActivate}
          className="h-6 gap-1 px-2 text-[10.5px]"
        >
          {active ? (
            <>
              <CircleCheck size={10} strokeWidth={2} />
              Active
            </>
          ) : (
            "Use"
          )}
        </Button>
      </div>
    </div>
  );
}

function AgentEditorDialog({
  agent,
  existing,
  onClose,
  onSave,
}: {
  agent: Agent | null;
  existing: Agent[];
  onClose: () => void;
  onSave: (a: Agent) => void;
}) {
  const [draft, setDraft] = useState<Agent | null>(agent);
  useEffect(() => setDraft(agent), [agent]);
  if (!draft) return null;

  const isExisting = draft.builtIn || existing.some((a) => a.id === draft.id);
  const isNew = !isExisting;
  const canSave = draft.name.trim().length > 0 && draft.instructions.trim().length > 0;
  const dialogTitle = isNew ? "New agent" : draft.builtIn ? "Edit built-in agent" : "Edit agent";

  return (
    <Dialog open={!!agent} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className={cn("flex max-h-[90vh] flex-col gap-4 overflow-visible", WIDE_DIALOG_WIDTH)}
      >
        <DialogHeader>
          <DialogTitle className="text-[14px]">{dialogTitle}</DialogTitle>
        </DialogHeader>
        <div className="-mx-6 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-6">
          <div className="flex gap-2">
            <div className="flex flex-col gap-1">
              <Label>Icon</Label>
              <div className="flex flex-wrap gap-1">
                {ICON_OPTIONS.map((id) => {
                  const Icon = AGENT_ICONS[id] ?? Sparkles;
                  const active = draft.icon === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setDraft({ ...draft, icon: id })}
                      className={cn(
                        "flex size-7 cursor-pointer items-center justify-center rounded-md border transition-colors",
                        active ? "border-accent bg-accent" : "border-border/60 hover:bg-accent/40",
                      )}
                    >
                      <Icon size={13} strokeWidth={1.75} />
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="flex flex-1 flex-col gap-1">
              <Label>Name</Label>
              <Input
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                className="h-8 text-[12px]"
                placeholder="e.g. Test Engineer"
              />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <Label>Description</Label>
            <Input
              value={draft.description}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              placeholder="One line - shown in the agent picker"
              className="h-8 text-[12px]"
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label>Instructions</Label>
            <Textarea
              value={draft.instructions}
              onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
              placeholder="Persona & rules. Appended to TEDI's core system prompt."
              className="min-h-72 resize-y text-[12px] leading-relaxed"
            />
          </div>
        </div>
        <DialogFooter className="border-border/50 grid grid-cols-1 gap-2 border-t pt-4 sm:grid-cols-2">
          <Button variant="outline" className="h-9 w-full" onClick={onClose}>
            Cancel
          </Button>
          <Button className="h-9 w-full" disabled={!canSave} onClick={() => onSave(draft)}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SnippetEditorDialog({
  snippet,
  existing,
  onClose,
  onSave,
}: {
  snippet: Snippet | null;
  existing: Snippet[];
  onClose: () => void;
  onSave: (s: Snippet) => void;
}) {
  const [draft, setDraft] = useState<Snippet | null>(snippet);
  useEffect(() => setDraft(snippet), [snippet]);
  if (!draft) return null;

  const handleErr = !draft.handle
    ? "Required."
    : !isValidHandle(draft.handle)
      ? "Lowercase letters, digits, and dashes only."
      : existing.some((s) => s.id !== draft.id && s.handle === draft.handle)
        ? "Already in use."
        : null;
  const canSave = !handleErr && draft.name.trim().length > 0 && draft.content.trim().length > 0;

  return (
    <Dialog open={!!snippet} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className={cn("flex max-h-[90vh] flex-col gap-4 overflow-visible", WIDE_DIALOG_WIDTH)}
      >
        <DialogHeader>
          <DialogTitle className="text-[14px]">
            {existing.some((s) => s.id === draft.id) ? "Edit snippet" : "New snippet"}
          </DialogTitle>
        </DialogHeader>
        <div className="-mx-6 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-6">
          <div className="flex gap-2">
            <div className="flex w-32 flex-col gap-1">
              <Label>Handle</Label>
              <div className="relative">
                <span className="text-muted-foreground absolute top-1/2 left-2 -translate-y-1/2 font-mono text-[11.5px]">
                  &gt;
                </span>
                <Input
                  value={draft.handle}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      handle: normalizeHandle(e.target.value),
                    })
                  }
                  placeholder="review"
                  className="h-8 pl-5 font-mono text-[11.5px]"
                />
              </div>
              {handleErr ? <span className="text-destructive text-[10px]">{handleErr}</span> : null}
            </div>
            <div className="flex flex-1 flex-col gap-1">
              <Label>Name</Label>
              <Input
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder="e.g. Pre-merge review checklist"
                className="h-8 text-[12px]"
              />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <Label>Description</Label>
            <Input
              value={draft.description}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              placeholder="One line - shown in the > picker"
              className="h-8 text-[12px]"
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label>Content</Label>
            <Textarea
              value={draft.content}
              onChange={(e) => setDraft({ ...draft, content: e.target.value })}
              placeholder="Inserted into the prompt as a <snippet> block when you use >handle."
              className="min-h-72 resize-y font-mono text-[11.5px] leading-relaxed"
            />
          </div>
        </div>
        <DialogFooter className="border-border/50 grid grid-cols-1 gap-2 border-t pt-4 sm:grid-cols-2">
          <Button variant="outline" className="h-9 w-full" onClick={onClose}>
            Cancel
          </Button>
          <Button className="h-9 w-full" disabled={!canSave} onClick={() => onSave(draft)}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CustomInstructionsBlock({ value }: { value: string }) {
  const [draft, setDraft] = useState(value);
  const hadFirstSync = useRef(false);

  useEffect(() => {
    if (!hadFirstSync.current) {
      hadFirstSync.current = true;
      setDraft(value);
    }
  }, [value]);

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <Label>Custom instructions</Label>
          <p className="text-muted-foreground text-[10.5px] leading-relaxed">
            Use this only for personal defaults that should apply across all agents and chats.
          </p>
        </div>
        {draft !== value && (
          <Button
            size="sm"
            className="h-8 shrink-0 px-2 text-[11px]"
            onClick={() => void setCustomInstructions(draft)}
          >
            {draft.trim() ? "Save" : "Clear"}
          </Button>
        )}
      </div>
      <Textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder="e.g. Always reply in concise bullet points. Prefer pnpm over npm. My machine is an M-series Mac."
        className="min-h-[112px] resize-y font-sans text-[12px] leading-relaxed"
      />
    </div>
  );
}
