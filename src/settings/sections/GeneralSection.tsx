import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { usePreferencesStore } from "@/modules/settings/preferences";
import {
  CONTENT_ZOOM_DEFAULT,
  CONTENT_ZOOM_MAX,
  CONTENT_ZOOM_MIN,
  CONTENT_ZOOM_STEP,
  UI_ZOOM_DEFAULT,
  UI_ZOOM_MAX,
  UI_ZOOM_MIN,
  UI_ZOOM_STEP,
  TERMINAL_FONT_SIZES,
  TERMINAL_SCROLLBACK_OPTIONS,
  MAX_SOUND_BYTES,
  setAiNotificationsEnabled,
  setTerminalCommandNotifications,
  setAiBlockingSound,
  setAiCompletionSound,
  setAutoOpenProjectUrl,
  setAutostart,
  setContentZoom,
  setUiZoom,
  setShowHiddenFiles,
  setShowSourceControl,
  setSnapshotPreview,
  setFontFamily,
  setTerminalFontSize,
  setTerminalScrollback,
  setTerminalWebglEnabled,
} from "@/modules/settings/store";
import { CONTENT_FONT_OPTIONS } from "@/lib/fonts";
import { previewNotificationSound } from "@/lib/blockingBeep";
import { IS_WINDOWS } from "@/lib/platform";
import { invoke } from "@tauri-apps/api/core";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import { useEffect, useRef, useState } from "react";
import { Label } from "../components/Label";
import { SectionHeader } from "../components/SectionHeader";
import { SettingRow } from "../components/SettingRow";
import { SettingSelect } from "../components/SettingSelect";
import { SettingsAccordion } from "../components/SettingsAccordion";
import { AdditionalPathEditor } from "./components/AdditionalPathEditor";
import { CliAgentsCard } from "./components/CliAgentsCard";
import { UploadButton } from "../components/UploadButton";
import { Download } from "lucide-react";

type ShimInstallResult =
  | { status: "installed"; path: string; target: string; on_path: boolean }
  | { status: "not_applicable"; message: string };

/**
 * A zoom slider row. The value is mirrored locally while dragging and written
 * on release, so a drag does not hit the prefs store and its cross-window
 * broadcast on every pointer move.
 */
function ZoomRow({
  title,
  description,
  value,
  min,
  max,
  step,
  reset,
  onCommit,
}: {
  title: string;
  description: string;
  value: number;
  min: number;
  max: number;
  step: number;
  reset: number;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(value);
  const dragging = useRef(false);
  useEffect(() => {
    if (!dragging.current) setDraft(value);
  }, [value]);
  return (
    <SettingRow title={title} description={description}>
      <div className="flex w-64 items-center gap-2.5">
        <Slider
          min={min}
          max={max}
          step={step}
          value={[draft]}
          onValueChange={(values) => {
            const next = values[0];
            if (typeof next !== "number") return;
            dragging.current = true;
            setDraft(next);
          }}
          onValueCommit={(values) => {
            const next = values[0];
            dragging.current = false;
            if (typeof next === "number") onCommit(next);
          }}
          aria-label={title}
        />
        <span className="text-muted-foreground w-10 shrink-0 text-right font-mono text-[11px] tabular-nums">
          {Math.round(draft * 100)}%
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 shrink-0 px-2 text-[11px]"
          disabled={draft === reset}
          onClick={() => {
            setDraft(reset);
            onCommit(reset);
          }}
          aria-label={`Reset ${title.toLowerCase()}`}
        >
          Reset
        </Button>
      </div>
    </SettingRow>
  );
}

export function GeneralSection() {
  const autostart = usePreferencesStore((s) => s.autostart);
  const terminalWebglEnabled = usePreferencesStore((s) => s.terminalWebglEnabled);
  const terminalFontSize = usePreferencesStore((s) => s.terminalFontSize);
  const terminalScrollback = usePreferencesStore((s) => s.terminalScrollback);
  const showHiddenFiles = usePreferencesStore((s) => s.showHiddenFiles);
  const showSourceControl = usePreferencesStore((s) => s.showSourceControl);
  const aiNotificationsEnabled = usePreferencesStore((s) => s.aiNotificationsEnabled);
  const terminalCommandNotifications = usePreferencesStore((s) => s.terminalCommandNotifications);
  const aiBlockingSound = usePreferencesStore((s) => s.aiBlockingSound);
  const aiCompletionSound = usePreferencesStore((s) => s.aiCompletionSound);
  const customSoundCount = [aiBlockingSound, aiCompletionSound].filter(Boolean).length;
  const autoOpenProjectUrl = usePreferencesStore((s) => s.autoOpenProjectUrl);
  const snapshotPreview = usePreferencesStore((s) => s.snapshotPreview);
  const uiZoom = usePreferencesStore((s) => s.uiZoom);
  const contentZoom = usePreferencesStore((s) => s.contentZoom);
  const fontFamily = usePreferencesStore((s) => s.fontFamily);

  // Reconcile autostart pref with actual OS state on mount; the user may have
  // toggled it from System Settings.
  useEffect(() => {
    let alive = true;
    void isEnabled()
      .then((on) => {
        if (!alive) return;
        if (on !== usePreferencesStore.getState().autostart) {
          void setAutostart(on);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const onToggleAutostart = async (next: boolean) => {
    try {
      if (next) await enable();
      else await disable();
      await setAutostart(next);
    } catch (e) {
      console.error("autostart toggle failed", e);
    }
  };

  const onToggleTerminalWebgl = (next: boolean) => {
    void setTerminalWebglEnabled(next).catch((e) =>
      console.error("terminal WebGL preference update failed", e),
    );
  };

  const onPickTerminalFontSize = (size: number) => void setTerminalFontSize(size);

  const [shimStatus, setShimStatus] = useState<ShimInstallResult | null>(null);
  const [shimError, setShimError] = useState<string | null>(null);
  const [shimBusy, setShimBusy] = useState(false);
  const onInstallShim = async () => {
    setShimBusy(true);
    setShimError(null);
    try {
      const res = await invoke<ShimInstallResult>("cli_install_path_shim");
      setShimStatus(res);
    } catch (e) {
      setShimError(typeof e === "string" ? e : String(e));
    } finally {
      setShimBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <SectionHeader
        title="General"
        description="Zoom, fonts, the terminal, panels, notifications and startup."
      />

      <div className="flex flex-col gap-2">
        <Label>Zoom</Label>
        <ZoomRow
          title="UI zoom level"
          description="Scales the app interface only: header, tabs, sidebar, panels and status bar. Range 50% to 200%."
          value={uiZoom}
          min={UI_ZOOM_MIN}
          max={UI_ZOOM_MAX}
          step={UI_ZOOM_STEP}
          reset={UI_ZOOM_DEFAULT}
          onCommit={(v) => void setUiZoom(v)}
        />
        <ZoomRow
          title="Content zoom level"
          description="Scales the terminal and the code editor on top of their font sizes. The same zoom as Ctrl + and Ctrl -. Range 50% to 300%."
          value={contentZoom}
          min={CONTENT_ZOOM_MIN}
          max={CONTENT_ZOOM_MAX}
          step={CONTENT_ZOOM_STEP}
          reset={CONTENT_ZOOM_DEFAULT}
          onCommit={(v) => void setContentZoom(v)}
        />
      </div>

      <div className="flex flex-col gap-2">
        <Label>Font</Label>
        <SettingRow
          title="Font family"
          description="Monospace font for the terminal and code editor. Falls back to a bundled Nerd Font when the chosen font isn't installed, so the choice is always safe."
        >
          <SettingSelect
            label="Font family"
            value={fontFamily}
            fallback="System default"
            options={CONTENT_FONT_OPTIONS.map((o) => ({
              value: o.id,
              label: o.label,
              style: o.family ? { fontFamily: `"${o.family}", monospace` } : undefined,
            }))}
            onChange={(id) => void setFontFamily(id)}
          />
        </SettingRow>
      </div>

      <div className="flex flex-col gap-2">
        <Label>Terminal</Label>
        <SettingRow
          title={
            <span className="inline-flex items-center gap-1.5">
              Use WebGL renderer
              <Tooltip>
                <TooltipTrigger asChild>
                  <span
                    className="text-muted-foreground/70 cursor-help text-[11px] leading-none"
                    aria-label="More info about WebGL renderer"
                  >
                    ⓘ
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top">
                  xterm's WebGL renderer caches glyphs in a GPU texture atlas. On some macOS setups
                  (especially with Nerd Fonts), the atlas corrupts and terminal text becomes
                  unreadable. Turn this off as a fallback - performance dips slightly, but text
                  renders correctly via the DOM renderer.
                </TooltipContent>
              </Tooltip>
            </span>
          }
          description="Hardware-accelerated rendering. Turn off if text shows corruption or blank tiles."
        >
          <Switch checked={terminalWebglEnabled} onCheckedChange={onToggleTerminalWebgl} />
        </SettingRow>
        <SettingRow title="Font size" description="Terminal text size.">
          <SettingSelect
            label="Terminal font size"
            value={terminalFontSize}
            fallback={`${terminalFontSize} px`}
            options={TERMINAL_FONT_SIZES.map((size) => ({ value: size, label: `${size} px` }))}
            onChange={onPickTerminalFontSize}
          />
        </SettingRow>
        <SettingRow
          title="Scrollback limit"
          description="Max lines you can scroll back per terminal. Lower uses less memory, like a CMD screen-buffer cap. Applies to open terminals instantly."
        >
          <SettingSelect
            label="Scrollback limit"
            value={terminalScrollback}
            fallback={`${terminalScrollback.toLocaleString()} lines`}
            options={TERMINAL_SCROLLBACK_OPTIONS.map((n) => ({
              value: n,
              label: `${n.toLocaleString()} lines`,
            }))}
            onChange={(n) => void setTerminalScrollback(n)}
          />
        </SettingRow>
        <AdditionalPathEditor />
        <CliAgentsCard />
      </div>

      <div className="flex flex-col gap-2">
        <Label>Explorer</Label>
        <SettingRow
          title="Show hidden files & folders"
          description="Reveal dot-prefixed entries (.git, .env, .vscode) in the file tree and search."
        >
          <Switch checked={showHiddenFiles} onCheckedChange={(v) => void setShowHiddenFiles(v)} />
        </SettingRow>
      </div>

      <div className="flex flex-col gap-2">
        <Label>Browser</Label>
        <SettingRow
          title="Open a dev server's URL automatically"
          description="Open it in the browser as soon as it is detected, either from the project's own config (.env APP_URL, a vite port, a package.json dev script) when the port already answers, or printed by a terminal running npm run dev / php artisan serve. Off, the same URL just lights the globe button in the toolbar. Only this machine's addresses are ever opened, and both need the Browser extension installed."
        >
          <Switch
            checked={autoOpenProjectUrl}
            onCheckedChange={(v) => void setAutoOpenProjectUrl(v)}
          />
        </SettingRow>
      </div>

      <div className="flex flex-col gap-2">
        <Label>Screenshots</Label>
        <SettingRow
          title="Preview new screenshots"
          description="When you take a screenshot (Print Screen, Win+Shift+S, Cmd+Shift+3/4, the GNOME or KDE screenshot tool), show it bottom-right. Drag it anywhere a file goes: onto a terminal it types the path, onto the AI chat it attaches, or into another app. Or just copy the path. Works with any tool that saves the file into the system screenshot folder; a clipboard-only capture has no file to offer."
        >
          <Switch checked={snapshotPreview} onCheckedChange={(v) => void setSnapshotPreview(v)} />
        </SettingRow>
      </div>

      <div className="flex flex-col gap-2">
        <Label>Sidebar panels</Label>
        {/* Core sections only. An extension's sidebar panel is shown or hidden
            by enabling or disabling the extension, in Settings -> Extensions,
            so it needs no second switch here that only some extensions get. */}
        <SettingRow
          title="Show Source Control"
          description="Display the Source Control panel in the sidebar."
        >
          <Switch
            checked={showSourceControl}
            onCheckedChange={(v) => void setShowSourceControl(v)}
          />
        </SettingRow>
      </div>

      <SettingsAccordion
        title="Command line"
        description={
          <>
            Run <code className="text-foreground">tedi .</code> from any terminal to open a folder
            in TEDI.
          </>
        }
        summary={
          IS_WINDOWS
            ? "via installer"
            : shimStatus?.status === "installed"
              ? "Installed"
              : "Optional"
        }
      >
        <div className="flex flex-col gap-2">
          {IS_WINDOWS ? (
            <SettingRow
              title="tedi command"
              description={
                <>
                  The Windows installer adds a <code className="text-foreground">tedi.cmd</code>{" "}
                  shim and appends the install folder to your user PATH. Reinstall TEDI if{" "}
                  <code className="text-foreground">tedi .</code> is not found.
                </>
              }
            >
              <span className="text-muted-foreground text-[11px]">Installed</span>
            </SettingRow>
          ) : (
            <SettingRow
              title="Install the tedi command"
              description={
                <>
                  Puts a wrapper at <code className="text-foreground">~/.local/bin/tedi</code> so a
                  terminal can run <code className="text-foreground">tedi .</code> to open the
                  current folder. Run it again after upgrading TEDI.
                </>
              }
            >
              <Button
                variant="outline"
                size="sm"
                className="h-8 px-2 text-[11px]"
                disabled={shimBusy}
                onClick={() => void onInstallShim()}
              >
                <Download size={12} strokeWidth={1.75} />
                {shimBusy ? "Installing" : "Install"}
              </Button>
            </SettingRow>
          )}
          {shimError ? <span className="text-destructive text-[10.5px]">{shimError}</span> : null}
          {shimStatus?.status === "installed" ? (
            <span className="text-muted-foreground text-[10.5px]">
              Installed at <code className="text-foreground">{shimStatus.path}</code> →{" "}
              <code className="text-foreground">{shimStatus.target}</code>.{" "}
              {shimStatus.on_path ? (
                <>
                  Open a new terminal and try <code className="text-foreground">tedi .</code>.
                </>
              ) : (
                <>
                  <code className="text-foreground">~/.local/bin</code> is not on your PATH yet. Add{" "}
                  <code className="text-foreground">{'export PATH="$HOME/.local/bin:$PATH"'}</code>{" "}
                  to your shell rc.
                </>
              )}
            </span>
          ) : null}
          {shimStatus?.status === "not_applicable" ? (
            <span className="text-muted-foreground text-[10.5px]">{shimStatus.message}</span>
          ) : null}
        </div>
      </SettingsAccordion>

      <div className="flex flex-col gap-2">
        <Label>Notifications</Label>
        <SettingRow
          title="AI CLI notifications"
          description="Show a toast and play a sound when an AI CLI (Claude, Codex, opencode) needs your approval or finishes a task. The status badge on the tab is unaffected."
        >
          <Switch
            checked={aiNotificationsEnabled}
            onCheckedChange={(v) => void setAiNotificationsEnabled(v)}
          />
        </SettingRow>
        <SettingRow
          title="Long-running commands"
          description="When a terminal command that took 20 seconds or more finishes in a pane you are not looking at, show a toast, play the completion sound and flash the taskbar button."
        >
          <Switch
            checked={terminalCommandNotifications}
            onCheckedChange={(v) => void setTerminalCommandNotifications(v)}
          />
        </SettingRow>
        <SettingsAccordion
          title="Notification sounds"
          description="Customize the approval and completion sounds, or revert to the built-in beep."
          summary={customSoundCount > 0 ? `${customSoundCount} custom` : "Default"}
        >
          <div className="flex flex-col gap-2">
            <SoundSetting
              title="Approval sound"
              kind="blocking"
              value={aiBlockingSound}
              onChange={setAiBlockingSound}
            />
            <SoundSetting
              title="Completion sound"
              kind="completion"
              value={aiCompletionSound}
              onChange={setAiCompletionSound}
            />
          </div>
        </SettingsAccordion>
      </div>

      <div className="flex flex-col gap-2">
        <Label>Startup</Label>
        <SettingRow title="Launch at login" description="Open TEDI automatically when you sign in.">
          <Switch checked={autostart} onCheckedChange={(v) => void onToggleAutostart(v)} />
        </SettingRow>
      </div>
    </div>
  );
}

const AUDIO_EXT_RE = /\.(mp3|wav|ogg|oga|m4a|mp4|aac|flac|opus|weba)$/i;

/**
 * Coerce a FileReader `readAsDataURL` result into an audio data URL, or null if
 * the file is not audio. FileReader stamps the data URL with the browser's
 * detected MIME (`file.type`); when that comes back empty/generic for a clearly
 * audio file (rare, format-dependent), rebuild the URL with a sensible audio
 * MIME so it still passes `normalizeSoundData` and plays.
 */
function toAudioDataUrl(file: File, result: string): string | null {
  if (!result.startsWith("data:")) return null;
  const comma = result.indexOf(",");
  if (comma < 0) return null;
  const mime = result.slice(5, comma).split(";")[0];
  if (/^audio\//i.test(mime)) return result;
  if (file.type.startsWith("audio/") || AUDIO_EXT_RE.test(file.name)) {
    const forced = file.type.startsWith("audio/") ? file.type : "audio/mpeg";
    return `data:${forced};base64,${result.slice(comma + 1)}`;
  }
  return null;
}

/**
 * One custom-notification-sound row: Play (preview), Upload (.mp3/.wav/.ogg/.m4a
 * via a hidden file input, read inline as a data URL), and Default (revert to the
 * built-in beep). `onChange("")` clears the custom sound. No Tauri dialog/fs
 * permission needed - the HTML file input yields the bytes directly in the webview.
 */
function SoundSetting({
  title,
  kind,
  value,
  onChange,
}: {
  title: string;
  kind: "blocking" | "completion";
  value: string;
  onChange: (value: string) => void | Promise<void>;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const isCustom = value.length > 0;

  const onPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-picking the same file
    if (!file) return;
    if (file.size > MAX_SOUND_BYTES) {
      setError(`File too large (max ${(MAX_SOUND_BYTES / (1024 * 1024)).toFixed(0)} MB).`);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const audio = typeof reader.result === "string" ? toAudioDataUrl(file, reader.result) : null;
      if (audio) {
        setError(null);
        void onChange(audio);
      } else {
        setError("Unsupported file. Try an .mp3, .wav, .ogg, or .m4a.");
      }
    };
    reader.onerror = () => setError("Could not read that file.");
    reader.readAsDataURL(file);
  };

  return (
    <div className="flex flex-col gap-1">
      <SettingRow
        title={title}
        description={
          isCustom
            ? "Custom sound. Press play to preview, or revert to the built-in beep."
            : "Built-in beep. Upload an .mp3, .wav, .ogg, or .m4a (max 1 MB) to customize."
        }
      >
        <div className="flex shrink-0 items-center gap-1.5">
          <input
            ref={inputRef}
            type="file"
            accept="audio/*"
            aria-label={`Upload custom ${title.toLowerCase()}`}
            className="hidden"
            onChange={onPick}
          />
          <Button
            size="sm"
            variant="outline"
            className="h-8 px-2 text-[11px]"
            onClick={() => previewNotificationSound(kind, value)}
            title="Preview"
          >
            Play
          </Button>
          <UploadButton onClick={() => inputRef.current?.click()}>Upload</UploadButton>
          <Button
            size="sm"
            variant="outline"
            className="h-8 px-2 text-[11px]"
            disabled={!isCustom}
            onClick={() => {
              setError(null);
              void onChange("");
            }}
          >
            Default
          </Button>
        </div>
      </SettingRow>
      {error ? <span className="text-destructive px-1 text-[10.5px]">{error}</span> : null}
    </div>
  );
}
