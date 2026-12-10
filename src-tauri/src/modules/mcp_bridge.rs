//! The local-socket bridge an outside AI CLI reaches TEDI through.
//!
//! WHY THIS EXISTS. Until now the only way into a running TEDI was the WebView2
//! DevTools Protocol: `scripts/mcp/server.mjs` opened a WebSocket to a debug
//! port and evaluated JavaScript against `window.__tedi`. That worked, and it
//! cost five separate things:
//!
//!   * **Windows only.** `--remote-debugging-port` is appended in
//!     `preview::apply_webview2_browser_args_env`, which is `#[cfg(windows)]`.
//!     The `__TEDI_AUTOMATION__` flag was not, so on macOS and Linux the button
//!     worked, the indicator lit, and no port ever opened.
//!   * **One client.** A CDP page target accepts exactly one debugger. A second
//!     CLI did not queue - it wedged the first.
//!   * **No authentication.** CDP has none. Any process on the machine that
//!     could reach the port got `Runtime.evaluate`, and through it
//!     `__TAURI_INTERNALS__.invoke` - including `secrets_get_all`.
//!   * **A restart to turn on.** WebView2 fixes its browser arguments before the
//!     first webview exists, so the port could only ever change at launch.
//!   * **A third protocol implementation**, because nothing in-process could
//!     answer, so the whole surface had to be re-expressed as injected JS.
//!
//! A local socket fixes all five. It is a named pipe on Windows and a unix
//! socket elsewhere - the same primitive the PTY daemon already uses, with the
//! same per-user isolation - so there is no port, no firewall prompt, and the OS
//! enforces who may connect before a single byte is read.
//!
//! THE DEVTOOLS TOOLS COME THROUGH HERE TOO. Real keyboard and mouse input, and
//! window capture, still need CDP: `Input.dispatchKeyEvent` produces a TRUSTED
//! event and a synthetic DOM event is not the same thing. Those five tools
//! (`keys`, `type_text`, `click`, `drag`, `screenshot`) and the `eval_js` escape
//! hatch are the `misc` pack. They used to need the automation port; they now
//! reach the main window's DevTools in-process, answered in Rust by
//! `mcp_devtools` before a call would otherwise go to the webview, so no MCP
//! tool needs the port - or the restart and the renderer flags that came with
//! it. Everything else - state, reads, shell, settings, extensions, ssh, browser,
//! the built-in agent - goes to the webview as described below.
//!
//! HOW A CALL FLOWS. The handlers live in the webview, because that is where the
//! capabilities are (`src/modules/automation/bridge.ts`). Rust owns the socket
//! and the correlation:
//!
//!   client --(json line)--> [socket] --(tedi://bridge-call)--> webview
//!   client <--(json line)-- [socket] <--(mcp_bridge_reply)---- webview
//!
//! One `oneshot` per in-flight call, keyed by id in `PENDING`. A reply for an
//! unknown id is dropped rather than trusted, and a call the webview never
//! answers times out instead of parking the connection forever.

use std::collections::HashMap;
use std::io::Write as _;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{oneshot, Semaphore};
use uuid::Uuid;

use crate::modules::ids::app_data_dir;
use crate::modules::mcp_devtools;

/// Event the webview listens on. One per call.
const CALL_EVENT: &str = "tedi://bridge-call";

/// How long a single capability call may take before the socket answers with an
/// error. Generous, because `sh` legitimately waits on a command - but finite,
/// because a wedged webview must not hold a client's request open forever, which
/// is exactly what the CDP path did (it had no timeout at all).
const CALL_TIMEOUT: Duration = Duration::from_secs(120);

/// What a client may do before it has shown the token. Anyone who can reach the socket gets
/// this far, so a silent connection must not park a task forever and an endless line must not
/// grow a buffer without limit.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const HANDSHAKE_MAX_BYTES: u64 = 1024;
const REQUEST_MAX_BYTES: usize = 1024 * 1024;
const MAX_CONNECTIONS: usize = 16;
const MAX_PENDING_CALLS: usize = 64;

static CONNECTIONS: OnceLock<Semaphore> = OnceLock::new();
static WEBVIEW_CALLS: OnceLock<Semaphore> = OnceLock::new();

fn connections() -> &'static Semaphore {
    CONNECTIONS.get_or_init(|| Semaphore::new(MAX_CONNECTIONS))
}

fn webview_calls() -> &'static Semaphore {
    WEBVIEW_CALLS.get_or_init(|| Semaphore::new(MAX_PENDING_CALLS))
}

/// A request from a connected client.
#[derive(Deserialize)]
struct BridgeRequest {
    id: u64,
    /// Capability name, as registered in `modules/automation/bridge.ts`.
    name: String,
    #[serde(default)]
    args: Vec<serde_json::Value>,
}

/// What the webview sends back through `mcp_bridge_reply`.
#[derive(Deserialize, Serialize, Clone)]
pub struct BridgeReply {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// In-flight calls, keyed by the id the webview echoes back.
static PENDING: OnceLock<Mutex<HashMap<String, oneshot::Sender<BridgeReply>>>> = OnceLock::new();

fn pending() -> &'static Mutex<HashMap<String, oneshot::Sender<BridgeReply>>> {
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The shared secret a client must present. Generated once per app run: a
/// restart invalidates every old handle, and nothing is ever persisted across
/// runs that could be replayed.
static TOKEN: OnceLock<String> = OnceLock::new();

fn token() -> &'static str {
    TOKEN.get_or_init(|| Uuid::new_v4().simple().to_string())
}

/// Where `server.mjs` looks to find the socket and the token.
///
/// Beside `tedi-settings.json`, which the server already reads for the pack
/// switches, so it needs no new way to locate anything.
///
/// `app_data_dir()` ALREADY ENDS IN `BUNDLE_ID` (see `ids.rs`). Joining it again
/// wrote the handshake one directory too deep - `<data>/<id>/<id>/` - where the
/// client never looks, so `connectBridge` answered "TEDI is not running" on a
/// running app and every call fell back to CDP. Silently: `transport.mjs` only
/// surfaces the bridge's reason when CDP ALSO fails, so on Windows with the
/// debug port open it looked like it worked, and on macOS and Linux, where no
/// port is ever opened, the whole surface was simply dead. The test below is
/// what stops that coming back.
fn handshake_path() -> Option<PathBuf> {
    app_data_dir().map(|d| d.join("mcp-bridge.json"))
}

/// This bridge's socket. Naming and binding live in `local_socket`, shared with
/// the PTY daemon; only this stem differs.
const STEM: &str = "tedi-mcp";

/// Address string written into the handshake file for the client to use.
fn socket_address() -> String {
    crate::modules::local_socket::address(STEM)
}

/// Unlike the daemon there is no liveness probe: a leftover socket here can
/// only be a crashed run, because a live TEDI means this process is a second
/// instance and single-instance forwarding has already handed off.
fn bind() -> std::io::Result<interprocess::local_socket::tokio::Listener> {
    crate::modules::local_socket::bind(STEM)
}

/// Publish the socket address + token so a client can find them.
///
/// 0600 on unix FROM THE FIRST BYTE: created with the default mode and chmod'd
/// after the write, the token sat world-readable in between. `mode` only applies
/// on creation, so a file left by a crashed run goes first. On Windows the file
/// inherits the user profile's ACL, which is the same protection
/// `tedi-settings.json` beside it already relies on.
fn write_handshake() {
    let Some(path) = handshake_path() else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let body = serde_json::json!({ "socket": socket_address(), "token": token() });
    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::OpenOptionsExt;
        let _ = std::fs::remove_file(&path);
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
    };
    #[cfg(not(unix))]
    let file = std::fs::File::create(&path);
    let Ok(mut f) = file else {
        return;
    };
    let _ = f.write_all(body.to_string().as_bytes());
}

/// Capability -> the MCP tool that owns it, for every tool a pack switch can turn
/// off that does not go through DevTools (`mcp_devtools` gates those itself).
///
/// `server.mjs` checks the switches too, but that is the CLIENT checking itself.
/// Anything holding the token could skip it and call `setSetting` directly, which
/// is the hand-back-your-own-access case the switches exist for. `cli-verify`
/// fails when a tool in a switchable pack reaches a capability not listed here.
const GATED_CAPABILITIES: &[(&str, &str)] = &[
    ("setSetting", "set_setting"),
    ("extControl", "extension"),
    ("ai", "ai"),
    ("aiMessages", "ai"),
    ("aiSend", "ai"),
    ("aiNew", "ai"),
    ("aiSwitch", "ai"),
    ("aiStop", "ai"),
];

/// Capabilities that act on one extension, named by their first argument.
const EXTENSION_CAPABILITIES: &[&str] = &["runExtensionCommand", "panelOpen"];

/// Every frontend capability reachable from the shipped MCP verbs. Dynamic extension
/// commands still flow through `runExtensionCommand`, so extension ids never become
/// capabilities and cannot punch holes in this boundary.
const WEBVIEW_CAPABILITIES: &[&str] = &[
    "agentSession",
    "agentSessions",
    "ai",
    "aiMessages",
    "aiNew",
    "aiSend",
    "aiStop",
    "aiSwitch",
    "editorSave",
    "editors",
    "extControl",
    "extensions",
    "focusPaneVerified",
    "focusedLeaf",
    "lsp",
    "listCommands",
    "notes",
    "openFile",
    "paneClose",
    "paneConsolidate",
    "paneGroup",
    "paneOpen",
    "panePin",
    "panePlace",
    "paneRename",
    "paneRotate",
    "panes",
    "panelOpen",
    "runCommandStrict",
    "runExtensionCommand",
    "scheduleCancel",
    "scheduleCreate",
    "schedules",
    "setSetting",
    "settings",
    "sftp",
    "skills",
    "sshConnect",
    "sshConnections",
    "sshExec",
    "sshForward",
    "state",
    "statusItems",
    "termAltScreen",
    "termInject",
    "termList",
    "termProbe",
    "termRun",
    "termTails",
    "text",
    "workspaces",
    "workspaceCreate",
    "workspaceRemove",
    "workspaceRename",
    "workspaceSwitch",
    "workspaceView",
    "worktree",
];

fn is_known_capability(capability: &str) -> bool {
    capability == mcp_devtools::CAPABILITY
        || capability == mcp_devtools::LOGS_CAPABILITY
        || WEBVIEW_CAPABILITIES.contains(&capability)
}

fn is_gated(capability: &str) -> bool {
    EXTENSION_CAPABILITIES.contains(&capability)
        || GATED_CAPABILITIES.iter().any(|(c, _)| *c == capability)
}

fn listed(settings: &serde_json::Value, key: &str, value: &str) -> bool {
    settings
        .get(key)
        .and_then(serde_json::Value::as_array)
        .is_some_and(|list| list.iter().any(|d| d.as_str() == Some(value)))
}

/// Why `capability` is refused under these settings, or `None` when it may run.
fn switched_off(
    capability: &str,
    args: &[serde_json::Value],
    settings: &serde_json::Value,
) -> Option<String> {
    if EXTENSION_CAPABILITIES.contains(&capability) {
        let id = args.first()?.as_str()?;
        return listed(settings, "mcpDisabledExtensions", id)
            .then(|| format!("{id} is switched off in TEDI's MCP settings"));
    }
    let (_, tool) = GATED_CAPABILITIES.iter().find(|(c, _)| *c == capability)?;
    listed(settings, "mcpDisabledTools", tool)
        .then(|| format!("\"{tool}\" is switched off in TEDI's MCP settings"))
}

/// Remove the handshake file. Called on exit so a stale token cannot outlive the
/// run that issued it and mislead the next client into a connect that hangs.
pub fn cleanup() {
    if let Some(p) = handshake_path() {
        let _ = std::fs::remove_file(p);
    }
    #[cfg(unix)]
    {
        let _ = std::fs::remove_file(crate::modules::local_socket::path(STEM));
    }
}

/// Start listening. Idempotent; failures are logged, never fatal - an app that
/// cannot open the bridge must still run.
pub fn start(app: AppHandle) {
    static STARTED: OnceLock<()> = OnceLock::new();
    if STARTED.set(()).is_err() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let listener = match bind() {
            Ok(l) => l,
            Err(e) => {
                log::warn!("mcp bridge: cannot bind ({e}); external MCP clients cannot connect");
                return;
            }
        };
        write_handshake();
        log::info!("mcp bridge listening on {}", socket_address());
        use interprocess::local_socket::traits::tokio::Listener as _;
        loop {
            match listener.accept().await {
                Ok(stream) => {
                    let Ok(permit) = connections().try_acquire() else {
                        log::warn!("mcp bridge: connection limit reached");
                        drop(stream);
                        continue;
                    };
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _permit = permit;
                        if let Err(e) = serve(app, stream).await {
                            log::debug!("mcp bridge client ended: {e}");
                        }
                    });
                }
                Err(e) => {
                    log::warn!("mcp bridge accept failed: {e}");
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            }
        }
    });
}

/// The token in the first frame, or nothing: silence, a line too long, or not the handshake.
async fn read_presented_token<R>(reader: &mut R) -> Option<String>
where
    R: tokio::io::AsyncBufRead + Unpin,
{
    use tokio::io::AsyncBufReadExt;
    let mut first = String::new();
    tokio::time::timeout(HANDSHAKE_TIMEOUT, reader.read_line(&mut first))
        .await
        .ok()?
        .ok()?;
    serde_json::from_str::<serde_json::Value>(&first)
        .ok()?
        .get("token")?
        .as_str()
        .map(str::to_owned)
}

/// One client connection: authenticate, then serve newline-delimited JSON.
async fn serve(
    app: AppHandle,
    stream: interprocess::local_socket::tokio::Stream,
) -> std::io::Result<()> {
    use interprocess::local_socket::traits::tokio::Stream as _;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    let (rx, mut tx) = stream.split();
    let mut reader = BufReader::new(rx.take(HANDSHAKE_MAX_BYTES));

    // First frame is the handshake. Anything else - including a well-formed
    // request - is refused, so a client that never read the token cannot get a
    // single capability call in before being disconnected.
    let presented = read_presented_token(&mut reader).await.unwrap_or_default();
    // Constant-time-ish: compare full length, not a short-circuit prefix. The
    // token is a v4 UUID over a local socket, so this is belt-and-braces.
    let ok = presented.len() == token().len()
        && presented
            .bytes()
            .zip(token().bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0;
    if !ok {
        let _ = tx
            .write_all(b"{\"ok\":false,\"error\":\"bad token\"}\n")
            .await;
        return Ok(());
    }
    tx.write_all(b"{\"ok\":true}\n").await?;
    // Bound every post-auth frame too. A valid token does not make an accidental
    // megabyte stream harmless, and one tool result still fits comfortably here.
    reader.get_mut().set_limit(u64::MAX);

    // Releases this connection's share of the DevTools console capture on EVERY
    // way out of this function, including the `?` on a write to a client that
    // has gone - which is the usual way a session ends.
    let mut devtools = DevtoolsLease {
        app: app.clone(),
        armed: false,
    };

    loop {
        let mut line = String::new();
        reader.get_mut().set_limit((REQUEST_MAX_BYTES + 1) as u64);
        let read = reader.read_line(&mut line).await?;
        reader.get_mut().set_limit(u64::MAX);
        if read == 0 {
            break;
        }
        if line.len() > REQUEST_MAX_BYTES || !line.ends_with('\n') {
            let msg = serde_json::json!({
                "id": 0,
                "ok": false,
                "error": format!("request frame exceeds {REQUEST_MAX_BYTES} bytes"),
            });
            tx.write_all(format!("{msg}\n").as_bytes()).await?;
            break;
        }
        if line.trim().is_empty() {
            continue;
        }
        let req: BridgeRequest = match serde_json::from_str(&line) {
            Ok(r) => r,
            Err(e) => {
                let msg = serde_json::json!({ "id": 0, "ok": false, "error": format!("bad request: {e}") });
                tx.write_all(format!("{msg}\n").as_bytes()).await?;
                continue;
            }
        };
        let reply = if !is_known_capability(&req.name) {
            failure(format!("unknown bridge capability \"{}\"", req.name))
        } else {
            match req.name.as_str() {
                // Answered here, in Rust: these are the DevTools Protocol, which the
                // webview cannot speak to itself. See `mcp_devtools`.
                mcp_devtools::CAPABILITY => match mcp_devtools::refusal(&req.args) {
                    Some(why) => failure(why),
                    None => {
                        // Capturing the console is a side benefit here: a failure to
                        // start it must not cost the click or the screenshot.
                        let _ = devtools.arm().await;
                        outcome(mcp_devtools::call(&app, &req.args).await)
                    }
                },
                // Here it is the whole answer, so a failure to capture IS the reply
                // ("Windows only"), not an empty list that reads as a quiet page.
                mcp_devtools::LOGS_CAPABILITY => match devtools.arm().await {
                    Ok(()) => outcome(Ok(serde_json::Value::Array(mcp_devtools::logs()))),
                    Err(why) => failure(why),
                },
                // The table is consulted before the file is read, so an ungated call
                // (nearly all of them) costs no disk.
                name if is_gated(name) => {
                    match mcp_devtools::settings_json()
                        .and_then(|s| switched_off(name, &req.args, &s))
                    {
                        Some(why) => failure(why),
                        None => call_webview(&app, &req.name, req.args).await,
                    }
                }
                _ => call_webview(&app, &req.name, req.args).await,
            }
        };
        let out = serde_json::json!({
            "id": req.id,
            "ok": reply.ok,
            "result": reply.result,
            "error": reply.error,
        });
        tx.write_all(format!("{out}\n").as_bytes()).await?;
    }
    Ok(())
}

/// One connection's hold on the DevTools console capture.
struct DevtoolsLease {
    app: AppHandle,
    armed: bool,
}

impl DevtoolsLease {
    /// Start capturing for this connection, once. A failure (not Windows, window
    /// gone) leaves it unarmed so the next call tries again.
    async fn arm(&mut self) -> Result<(), String> {
        if !self.armed {
            mcp_devtools::arm(&self.app).await?;
            self.armed = true;
        }
        Ok(())
    }
}

impl Drop for DevtoolsLease {
    fn drop(&mut self) {
        if self.armed {
            let app = self.app.clone();
            tauri::async_runtime::spawn(async move { mcp_devtools::disarm(&app).await });
        }
    }
}

fn failure(error: String) -> BridgeReply {
    BridgeReply {
        ok: false,
        result: None,
        error: Some(error),
    }
}

fn outcome(result: Result<serde_json::Value, String>) -> BridgeReply {
    match result {
        Ok(value) => BridgeReply {
            ok: true,
            result: Some(value),
            error: None,
        },
        Err(error) => failure(error),
    }
}

/// Ask the webview to run one capability and wait for its answer.
async fn call_webview(app: &AppHandle, name: &str, args: Vec<serde_json::Value>) -> BridgeReply {
    let Ok(_permit) = webview_calls().try_acquire() else {
        return failure(format!(
            "TEDI is busy: {MAX_PENDING_CALLS} bridge calls are already pending"
        ));
    };
    // `get_webview`, NOT `get_webview_window`. A `WebviewWindow` is the
    // one-window-one-webview wrapper, so the lookup stops matching the moment
    // anything attaches a second webview to the main window. Asking for the
    // WEBVIEW keeps working either way, which matters because
    // every bridged capability, and therefore the whole MCP surface an outside
    // CLI drives, goes through this one lookup.
    let Some(window) = app.get_webview("main") else {
        return BridgeReply {
            ok: false,
            result: None,
            error: Some("TEDI's main window is not open".into()),
        };
    };
    let call_id = Uuid::new_v4().simple().to_string();
    let (send, recv) = oneshot::channel();
    pending().lock().unwrap().insert(call_id.clone(), send);

    let payload = serde_json::json!({ "callId": call_id, "name": name, "args": args });
    if window.emit(CALL_EVENT, payload).is_err() {
        pending().lock().unwrap().remove(&call_id);
        return BridgeReply {
            ok: false,
            result: None,
            error: Some("could not reach TEDI's window".into()),
        };
    }

    match tokio::time::timeout(CALL_TIMEOUT, recv).await {
        Ok(Ok(reply)) => reply,
        // Dropped sender: the entry was taken by a reply that then failed to
        // send, which cannot normally happen. Treat as a failure, not a hang.
        Ok(Err(_)) => BridgeReply {
            ok: false,
            result: None,
            error: Some(format!("\"{name}\" was cancelled before it answered")),
        },
        Err(_) => {
            pending().lock().unwrap().remove(&call_id);
            BridgeReply {
                ok: false,
                result: None,
                error: Some(format!(
                    "\"{name}\" did not answer within {}s",
                    CALL_TIMEOUT.as_secs()
                )),
            }
        }
    }
}

/// The webview's answer to one `tedi://bridge-call`.
#[tauri::command]
pub fn mcp_bridge_reply(call_id: String, reply: BridgeReply) {
    // Take, don't peek: a duplicate reply for the same id finds nothing and is
    // dropped, rather than racing the first one.
    let sender = pending().lock().unwrap().remove(&call_id);
    if let Some(s) = sender {
        let _ = s.send(reply);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::ids::BUNDLE_ID;

    #[test]
    fn the_address_is_stable_within_a_run() {
        assert_eq!(socket_address(), socket_address());
        assert!(!socket_address().is_empty());
    }

    /// The switch has to hold against a client that never asked `server.mjs`, and
    /// must not touch a capability no pack governs.
    #[test]
    fn a_switched_off_tool_refuses_its_capabilities_and_nothing_else() {
        let off = serde_json::json!({ "mcpDisabledTools": ["set_setting", "ai"] });
        assert!(switched_off("setSetting", &[], &off).is_some());
        assert!(switched_off("aiSend", &[], &off).is_some());
        assert!(switched_off("extControl", &[], &off).is_none());
        assert!(switched_off("state", &[], &off).is_none());
        assert!(switched_off("setSetting", &[], &serde_json::json!({})).is_none());
    }

    /// `tedi call` and `pane panel` name the extension in their first argument, so
    /// that is what the switch has to read.
    #[test]
    fn a_switched_off_extension_refuses_its_calls_and_leaves_the_others() {
        let off = serde_json::json!({ "mcpDisabledExtensions": ["tedi.sql-explorer"] });
        let args = |id: &str| [serde_json::json!(id), serde_json::json!("tool")];
        assert!(switched_off("runExtensionCommand", &args("tedi.sql-explorer"), &off).is_some());
        assert!(switched_off("panelOpen", &args("tedi.sql-explorer"), &off).is_some());
        assert!(switched_off("runExtensionCommand", &args("tedi.browser"), &off).is_none());
        assert!(switched_off("runExtensionCommand", &[], &off).is_none());
        assert!(is_gated("panelOpen") && is_gated("aiSend") && !is_gated("state"));
    }

    #[test]
    fn only_the_explicit_surface_reaches_the_webview() {
        assert!(is_known_capability("state"));
        assert!(is_known_capability("runExtensionCommand"));
        assert!(is_known_capability(mcp_devtools::CAPABILITY));
        assert!(!is_known_capability("totallyUnknown"));
        assert_eq!(connections().available_permits(), MAX_CONNECTIONS);
        assert_eq!(webview_calls().available_permits(), MAX_PENDING_CALLS);
    }

    #[tokio::test]
    async fn the_handshake_reads_a_token_and_bounds_everything_else() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};

        async fn read(input: Vec<u8>) -> Option<String> {
            let (mut client, server) = tokio::io::duplex(8192);
            client.write_all(&input).await.unwrap();
            drop(client);
            read_presented_token(&mut BufReader::new(server.take(HANDSHAKE_MAX_BYTES))).await
        }
        assert_eq!(
            read(b"{\"token\":\"abc\"}\n".to_vec()).await.as_deref(),
            Some("abc")
        );
        assert_eq!(
            read(b"{\"id\":1,\"name\":\"state\"}\n".to_vec()).await,
            None
        );
        assert_eq!(read(b"not json\n".to_vec()).await, None);
        assert_eq!(read(Vec::new()).await, None);
        // No newline, and more than the door allows: refused rather than buffered.
        assert_eq!(read(vec![b'x'; 4096]).await, None);
    }

    #[test]
    fn the_token_is_stable_and_not_trivial() {
        assert_eq!(token(), token());
        assert_eq!(token().len(), 32, "a v4 uuid, simple form");
    }

    /// A dev run must not share a socket with an installed release, for the same
    /// reason the PTY daemon does not: they would answer each other's clients.
    #[test]
    fn debug_builds_get_their_own_socket() {
        let addr = socket_address();
        if cfg!(debug_assertions) {
            assert!(
                addr.contains("-dev"),
                "dev build needs its own socket: {addr}"
            );
        } else {
            assert!(
                !addr.contains("-dev"),
                "release build must not carry the dev suffix"
            );
        }
    }

    /// BESIDE means BESIDE: the same directory `tedi-settings.json` is in, which
    /// is `app_data_dir()` itself and is the only place `socket.mjs` looks.
    ///
    /// This test existed and passed while the file was being written to
    /// `<data>/<id>/<id>/mcp-bridge.json`, because it only asked whether the path
    /// ended in the right filename and mentioned the bundle id somewhere - both
    /// true of a path one directory too deep. It asserted the name and not the
    /// claim, so the bridge was unreachable for an entire release with a green
    /// test sitting on top of it. Compare the PARENT.
    #[test]
    fn the_handshake_file_sits_beside_the_settings_file() {
        let (Some(p), Some(dir)) = (handshake_path(), app_data_dir()) else {
            return;
        };
        assert!(p.ends_with("mcp-bridge.json"));
        assert_eq!(
            p.parent(),
            Some(dir.as_path()),
            "the handshake must be in app_data_dir() itself - `socket.mjs` looks \
             for it beside tedi-settings.json and nowhere else"
        );
        assert!(dir.ends_with(BUNDLE_ID), "app_data_dir() already ends in the bundle id, so joining it again nests one level too deep");
    }
}
