use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::modules::fs::file::{classify_bytes, ReadResult};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// CREATE_NO_WINDOW flag. Prevents a console window from flashing on Windows
/// when shelling out to `git.exe`.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// The real `git.exe` behind Git for Windows' launcher, when that launcher is
/// the `git` on PATH.
///
/// `cmd\git.exe` is a wrapper whose whole job is to start `mingw64\bin\git.exe`,
/// so every call is two processes. Measured on git 2.46 over 15 runs each: a
/// bare `--version` 80 ms through the launcher against 44 ms direct, a status
/// of a 930-file repository 105 against 64. The polled reads are nothing but
/// such calls, so the launcher was over a third of their cost.
///
/// Run directly, git still sets itself up: with a PATH holding only System32 it
/// found the same `sh`, `ssh` and `gpg` and read the same system and user
/// config. The one difference seen is `MSYS=disable_pcon`, which the launcher
/// sets and which only concerns a console program. Hence [`git`] for reads and
/// [`git_launcher`] for everything that writes, runs a hook or reaches a remote.
///
/// Resolved once: PATH does not change under a running process. Any other
/// layout (a scoop shim, a portable build, another vendor) returns `None` and
/// the caller runs `git` by name exactly as before.
#[cfg(windows)]
fn direct_git() -> Option<&'static Path> {
    static REAL: OnceLock<Option<PathBuf>> = OnceLock::new();
    REAL.get_or_init(|| {
        let launcher = std::env::split_paths(&std::env::var_os("PATH")?)
            .map(|dir| dir.join("git.exe"))
            .find(|p| p.is_file())?;
        real_git_behind(&launcher)
    })
    .as_deref()
}

/// `<root>\<arch>\bin\git.exe` for a launcher at `<root>\cmd\git.exe`. The
/// native ARM64 build comes first because an ARM64 install can carry both.
#[cfg(windows)]
fn real_git_behind(launcher: &Path) -> Option<PathBuf> {
    let cmd_dir = launcher.parent()?;
    if !cmd_dir.file_name()?.eq_ignore_ascii_case("cmd") {
        return None;
    }
    let root = cmd_dir.parent()?;
    ["clangarm64", "mingw64", "mingw32"]
        .iter()
        .map(|arch| root.join(arch).join("bin").join("git.exe"))
        .find(|p| p.is_file())
}

/// `git` for a command that only READS the repository: status, diff, log,
/// blame, ref listings. See [`direct_git`] for why this is not `git_launcher`.
pub(super) fn git(repo: &Path) -> Command {
    #[cfg(windows)]
    if let Some(real) = direct_git() {
        return configured(Command::new(real), repo);
    }
    git_launcher(repo)
}

/// `git` by name, through whatever launcher PATH holds. For a command that can
/// write, run a hook, ask a credential helper or open a transport: those keep
/// the exact environment they have always had.
fn git_launcher(repo: &Path) -> Command {
    configured(Command::new("git"), repo)
}

fn configured(mut cmd: Command, repo: &Path) -> Command {
    cmd.current_dir(repo);
    // Never let git block waiting on terminal input. Without this it could
    // stall forever on a credential or host-key prompt (e.g. during push); a
    // null stdin plus GIT_TERMINAL_PROMPT=0 makes those fail fast instead of
    // hanging a worker.
    cmd.stdin(std::process::Stdio::null());
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    // Same reasoning for the editor: `git pull` that resolves to a merge, and
    // `git commit --amend`, both open $EDITOR for a message. With no terminal
    // attached that either hangs the worker or fails obscurely, so accept the
    // default message instead. Every call that has a message passes `-m`, so
    // this only ever fires where there was nothing to type.
    cmd.env("GIT_EDITOR", "true");
    // Drop the AppImage's LD_LIBRARY_PATH before running the SYSTEM git. It is
    // the same failure the shell and formatter paths guard against, and git is
    // the most exposed of them: it links libcurl for https, so a bundled libcurl
    // winning the search order breaks fetch and push with an undefined-symbol
    // error rather than anything that names the cause.
    crate::modules::appimage::sanitize_env(&mut cmd);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

fn run(mut cmd: Command) -> Result<String, String> {
    let out = cmd.output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("git exited with status {}", out.status)
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Drop a trailing half-written record. A read stopped at an arbitrary byte
/// ends mid-entry, and the porcelain parser would take that fragment for a real
/// one - `?? some/long/pa` is a perfectly parseable row for a file that does
/// not exist.
fn trim_partial_record(buf: &mut Vec<u8>) {
    let keep = buf.iter().rposition(|b| *b == 0).map_or(0, |i| i + 1);
    buf.truncate(keep);
}

/// Run `cmd` and read its NUL-separated stdout until `max_records` records have
/// arrived or `budget` expires, then kill the child.
///
/// `Ok(Some((text, cut_short)))` is a usable read - `cut_short` says the record
/// cap stopped it, and any trailing half-written record has been dropped so the
/// parser never sees a sliced entry. `Ok(None)` means `budget` expired: git
/// buffers a whole `status` before printing any of it, so a walk that overruns
/// has produced nothing to salvage and the caller must ask a cheaper question.
///
/// `run` would read the whole stream and wait as long as it took. Both matter:
/// `git status --untracked-files=all` in a repository whose working tree is
/// huge - a `git init` left in a home directory, where every file under it is
/// then untracked - measured 1.49 million records, ~130 MB of stdout, and over
/// thirty seconds of disk walk, on a poll that repeats every 2.5 seconds.
pub(super) fn run_capped(
    mut cmd: Command,
    max_records: usize,
    budget: Duration,
) -> Result<Option<(String, bool)>, String> {
    use std::io::Read;
    use std::process::Stdio;
    use std::sync::mpsc;

    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut stdout = child.stdout.take().ok_or("git stdout unavailable")?;
    let mut stderr_pipe = child.stderr.take();

    // Read on its own thread so the budget can be enforced: a pipe read has no
    // timeout, and git holds the whole walk before writing a byte.
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 64 * 1024];
        let mut records = 0usize;
        let outcome = loop {
            match stdout.read(&mut chunk) {
                Ok(0) => break Ok((buf, false)),
                Ok(n) => {
                    records += chunk[..n].iter().filter(|b| **b == 0).count();
                    buf.extend_from_slice(&chunk[..n]);
                    if records > max_records {
                        break Ok((buf, true));
                    }
                }
                Err(e) => break Err(e.to_string()),
            }
        };
        // The receiver is gone on the budget path; nothing to report to.
        let _ = tx.send(outcome);
    });

    let kill = |child: &mut std::process::Child| {
        // Nobody is draining stdout any more, so a still-running git would
        // block on a full pipe rather than exit: kill, do not wait it out.
        let _ = child.kill();
        let _ = child.wait();
    };

    match rx.recv_timeout(budget) {
        Ok(Ok((mut buf, cut_short))) => {
            if cut_short {
                kill(&mut child);
                trim_partial_record(&mut buf);
                return Ok(Some((String::from_utf8_lossy(&buf).into_owned(), true)));
            }
            // stdout is at EOF, so git has finished writing; draining stderr
            // before `wait` is the order that cannot deadlock.
            let mut stderr = String::new();
            if let Some(pipe) = stderr_pipe.as_mut() {
                let _ = pipe.read_to_string(&mut stderr);
            }
            let status = child.wait().map_err(|e| e.to_string())?;
            if !status.success() {
                let stderr = stderr.trim().to_string();
                return Err(if stderr.is_empty() {
                    format!("git exited with status {status}")
                } else {
                    stderr
                });
            }
            Ok(Some((String::from_utf8_lossy(&buf).into_owned(), false)))
        }
        Ok(Err(e)) => {
            kill(&mut child);
            Err(e)
        }
        Err(_) => {
            kill(&mut child);
            Ok(None)
        }
    }
}

pub(super) fn to_forward(s: &str) -> String {
    s.replace('\\', "/")
}

/// Git's well-known empty-tree object. Diffing a root commit against this
/// renders every file as added, matching `git show --root`.
const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// Accept only hex revisions (full / abbreviated SHAs). Guards the commit
/// commands against a frontend-supplied value that begins with `-` being
/// reinterpreted as a git option, and rejects refspecs we never pass.
fn is_valid_rev(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_hexdigit())
}

pub(super) fn classify(code: u8) -> &'static str {
    match code {
        b'M' => "modified",
        b'A' => "added",
        b'D' => "deleted",
        b'R' => "renamed",
        b'C' => "copied",
        b'U' => "conflicted",
        b'?' => "untracked",
        b'!' => "ignored",
        _ => "modified",
    }
}

pub(super) fn require_root(repo_path: &str) -> Result<PathBuf, String> {
    find_repo_root(&PathBuf::from(repo_path)).ok_or_else(|| "not a git repository".into())
}

fn parse_parents(raw: &str) -> Vec<String> {
    raw.split_whitespace().map(|s| s.to_string()).collect()
}

fn parse_refs(raw: &str) -> Vec<String> {
    if raw.is_empty() {
        Vec::new()
    } else {
        raw.split(", ")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    }
}

/// How long a resolved (or absent) repo root is trusted before `git rev-parse`
/// is spawned again. A folder does not stop being inside its repository while
/// you look at it, and the two things that DO change the answer (opening a
/// different folder, `git init` in this one) either pass a different `start` or
/// are rare enough to wait out one tick. Kept shorter than the 2.5s poll so a
/// user-initiated refresh right after a `git init` still re-resolves.
const REPO_ROOT_TTL: Duration = Duration::from_secs(2);

/// Memo for [`find_repo_root`], keyed on the path asked about. `None` is cached
/// too: "not a repo" costs the same subprocess to learn as a hit does.
///
/// Entries are dropped once they age out (see [`find_repo_root`]), so the map
/// holds only the paths asked about in the last [`REPO_ROOT_TTL`], which is a
/// handful even in a long session. Callers pass workspace-level paths (an open
/// folder, a worktree, a repo root), never per-file ones, but a cache with no
/// eviction is worth avoiding regardless.
#[allow(clippy::type_complexity)]
fn repo_roots() -> &'static Mutex<HashMap<PathBuf, (Instant, Option<PathBuf>)>> {
    static ROOTS: OnceLock<Mutex<HashMap<PathBuf, (Instant, Option<PathBuf>)>>> = OnceLock::new();
    ROOTS.get_or_init(Default::default)
}

/// The repository root containing `start`, or `None`.
///
/// Memoized because this is on the polled path and was the single most
/// frequently spawned git subprocess in the app: `git_status`, `git_ignored`
/// and the explorer's decoration poll each call it, every 2.5s, per open panel,
/// and each call was a whole `git rev-parse --show-toplevel` process whose
/// answer had not changed since the last tick. On a workspace with the Explorer
/// and Source Control both open plus an scm tab, that alone was several
/// CreateProcess per second for a constant.
pub(super) fn find_repo_root(start: &Path) -> Option<PathBuf> {
    if let Some((at, cached)) = repo_roots().lock().unwrap().get(start) {
        if at.elapsed() < REPO_ROOT_TTL {
            return cached.clone();
        }
    }
    let resolved = resolve_repo_root(start);
    let now = Instant::now();
    let mut memo = repo_roots().lock().unwrap();
    // Sweep on write. An aged-out entry can never be returned, so keeping it
    // would only grow the map for the rest of the process. Writes happen at
    // most once per TTL per path, so this walk is over a handful of entries.
    memo.retain(|_, (at, _)| now.duration_since(*at) < REPO_ROOT_TTL);
    memo.insert(start.to_path_buf(), (now, resolved.clone()));
    resolved
}

fn resolve_repo_root(start: &Path) -> Option<PathBuf> {
    let out = git(start)
        .args(["--no-optional-locks", "rev-parse", "--show-toplevel"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(PathBuf::from(s))
    }
}

pub(super) fn current_branch(repo: &Path) -> Option<String> {
    let mut cmd = git(repo);
    cmd.arg("rev-parse").arg("--abbrev-ref").arg("HEAD");
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s == "HEAD" {
        // detached HEAD: show the short SHA instead
        let mut sha = git(repo);
        sha.arg("rev-parse").arg("--short").arg("HEAD");
        let o = sha.output().ok()?;
        if !o.status.success() {
            return None;
        }
        Some(String::from_utf8_lossy(&o.stdout).trim().to_string())
    } else if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub(super) struct NumstatEntry {
    pub(super) added: u32,
    pub(super) removed: u32,
    pub(super) binary: bool,
}

/// Read a blob at `rev` for a repo-relative path (`git show <rev>:<path>`),
/// classified like `fs_read_file` (text / image / binary). A path absent at
/// that revision (added later, deleted, or a rename's other side) yields an
/// empty `Text` so the diff side renders blank. Raw stdout bytes are
/// preserved so PNG/JPEG blobs survive the Tauri boundary without lossy
/// UTF-8 decoding.
fn show_blob(root: &Path, rev: &str, relative: &str) -> ReadResult {
    let mut cmd = git(root);
    cmd.arg("show").arg(format!("{rev}:{relative}"));
    let out = match cmd.output() {
        Ok(o) => o,
        Err(_) => {
            return ReadResult::Text {
                content: String::new(),
                size: 0,
            }
        }
    };
    if !out.status.success() {
        return ReadResult::Text {
            content: String::new(),
            size: 0,
        };
    }
    // `classify_bytes` only uses the path for extension-based MIME hints
    // (SVG/AVIF); the repo-relative path is enough.
    classify_bytes(Path::new(relative), out.stdout)
}

/// Return the HEAD blob for a working-tree path. Backs the working-tree side
/// of the Source Control diff viewer.
#[tauri::command]
pub async fn git_file_head(repo_path: String, relative: String) -> Result<ReadResult, String> {
    tauri::async_runtime::spawn_blocking(move || git_file_head_inner(repo_path, relative))
        .await
        .map_err(|e| format!("git_file_head join error: {e}"))?
}

fn git_file_head_inner(repo_path: String, relative: String) -> Result<ReadResult, String> {
    let root = require_root(&repo_path)?;
    Ok(show_blob(&root, "HEAD", &relative))
}

/// Return a file's blob at an arbitrary commit (`rev` is a hex SHA). Backs the
/// per-commit diff viewer, which reads the file at the commit and at its
/// parent to render a side-by-side history diff.
#[tauri::command]
pub async fn git_file_at(
    repo_path: String,
    rev: String,
    relative: String,
) -> Result<ReadResult, String> {
    tauri::async_runtime::spawn_blocking(move || git_file_at_inner(repo_path, rev, relative))
        .await
        .map_err(|e| format!("git_file_at join error: {e}"))?
}

fn git_file_at_inner(
    repo_path: String,
    rev: String,
    relative: String,
) -> Result<ReadResult, String> {
    if !is_valid_rev(&rev) {
        return Err("invalid revision".into());
    }
    let root = require_root(&repo_path)?;
    Ok(show_blob(&root, &rev, &relative))
}

/// Git subcommands the Source Control panel may drive.
///
/// An argument vector arrives over IPC, and this is the boundary that matters:
/// the extension permission gate is NOT one, because extension JS runs in the
/// main webview and can import `invoke` directly (see the module doc in
/// `src/modules/extensions/permissions.ts`). So the rule here is what the panel
/// needs, and nothing whose blast radius reaches outside this repository.
///
/// Everything below is local and reflog-recoverable. `remote` is deliberately
/// absent: rewriting `.git/config` outlives any one operation. Note that
/// `push` already accepts an explicit URL, so this list is not an
/// exfiltration boundary and was never able to be one.
///
/// `worktree` is the one entry whose blast radius genuinely reaches outside the
/// repository - `add` creates a directory at any path it is handed and `remove`
/// deletes one. It is here anyway, because the panel's whole worktree feature is
/// composed in TypeScript over this runner the way the PR feature is composed
/// over `gh_run`, and because the webview already reaches every one of those
/// paths through `fs_create_dir`, `fs_delete` and `shell_run_command`. Narrowing
/// it here would buy nothing and cost a second, drifting implementation.
const ALLOWED_SUBCOMMANDS: &[&str] = &[
    "add",
    // Read-only; the editor's inline blame asks for one line at a time.
    "blame",
    "branch",
    "checkout",
    "cherry-pick",
    "clean",
    "commit",
    "diff",
    "fetch",
    "for-each-ref",
    "init",
    "ls-tree",
    "merge",
    "pull",
    "push",
    "rebase",
    "reset",
    "rev-parse",
    "revert",
    "rm",
    "show-ref",
    "stash",
    "tag",
    "worktree",
];

/// git's transport options take the name of a program to run
/// (`--upload-pack`, `--receive-pack`, `--exec`), `--strategy` runs
/// `git-merge-<name>` as a PATH when the name holds a `/` (so a program
/// checked into the repo), and `--output` creates or truncates any file (`diff`,
/// `stash show`, `blame`, `cherry-pick`, `revert`). All verified against real
/// git. None of the panel's calls need one, and an argument vector arriving over
/// IPC must not be able to pick an executable or a file outside the repository.
const DENIED_PREFIXES: &[&str] = &[
    "--upload-pack",
    "--receive-pack",
    "--exec",
    "--strategy",
    "--output",
];

/// Short spellings of those options, by subcommand: `rebase -x <cmd>` is
/// `--exec`, `rebase -s` / `pull -s` are `--strategy` (on cherry-pick, revert
/// and commit `-s` is `--signoff`, harmless). Short options bundle (`-ix`) and
/// glue (`-xcmd`), so any short-option argument holding the letter is refused.
const SHORT_DENIED: &[(&str, &[char])] = &[("rebase", &['x', 's']), ("pull", &['s'])];

/// Subcommands whose `-m` takes a value (a message, or a parent number). In
/// `fetch` it is `--multiple`, in `rebase` and `checkout` `--merge`: skipping
/// the next argument there would wave `-m --upload-pack=<prog>` through.
const M_TAKES_VALUE: &[&str] = &["cherry-pick", "commit", "merge", "revert", "stash", "tag"];

/// Options that reach outside the repository for one subcommand: `init
/// --template` runs hooks from a directory the caller picks, and
/// `--separate-git-dir` writes the repository elsewhere.
const SUB_DENIED: &[(&str, &[&str])] = &[("init", &["--template", "--separate-git-dir"])];

/// `a` names one of `denied`, in full or abbreviated. git accepts any
/// unambiguous prefix of a long option, and three characters can already be
/// one: `push --e=<prog>` is `--exec` (verified against real git).
fn names_option(denied: &[&str], a: &str) -> bool {
    let name = a.split('=').next().unwrap_or(a);
    denied.iter().any(|d| {
        a.starts_with(d) || (name.len() >= 3 && name.starts_with("--") && d.starts_with(name))
    })
}

fn is_denied_option(sub: &str, a: &str) -> bool {
    let sub_denied = SUB_DENIED
        .iter()
        .any(|(s, denied)| *s == sub && names_option(denied, a));
    let short_denied = a.starts_with('-')
        && !a.starts_with("--")
        && SHORT_DENIED
            .iter()
            .any(|(s, letters)| *s == sub && letters.iter().any(|&c| a[1..].contains(c)));
    // `init <dir>` is NOT refused: the caller already picks the directory
    // through `repo_path`, so a positional rule would add no protection.
    names_option(DENIED_PREFIXES, a) || sub_denied || short_denied
}

/// Shared by the local runner and the SSH one, so a remote repo is held to the
/// same argument rules as a local one.
pub(crate) fn check_args(args: &[String]) -> Result<(), String> {
    let Some(sub) = args.first() else {
        return Err("git: no subcommand".into());
    };
    if !ALLOWED_SUBCOMMANDS.contains(&sub.as_str()) {
        return Err(format!("git: subcommand '{sub}' is not allowed"));
    }
    if args.iter().any(|a| a.bytes().any(|b| b == 0)) {
        return Err("git: argument contains a NUL byte".into());
    }
    // Values are not options, and checking them as if they were is wrong in
    // both directions: a commit message is free text that may legitimately
    // read `moved a/../b`, and a pathspec after `--` is a path, not an option
    // (except to `pull`, see below).
    let mut skip_value = false;
    let mut in_paths = false;
    for a in &args[1..] {
        if skip_value {
            skip_value = false;
            continue;
        }
        if in_paths {
            if a.split(['/', '\\']).any(|seg| seg == "..") {
                return Err(format!("git: path '{a}' leaves the repository"));
            }
            // `pull` drops the `--` and hands what follows to `fetch` as
            // OPTIONS, so `pull -- --upload-pack=<prog>` runs the program.
            if names_option(DENIED_PREFIXES, a) {
                return Err(format!("git: option '{a}' is not allowed"));
            }
            continue;
        }
        match a.as_str() {
            "--" => in_paths = true,
            "-m" | "--message" if M_TAKES_VALUE.contains(&sub.as_str()) => skip_value = true,
            _ if is_denied_option(sub, a) => {
                return Err(format!("git: option '{a}' is not allowed"))
            }
            _ => {}
        }
    }
    Ok(())
}

/// Run one whitelisted git subcommand in `repo_path`'s repository and return
/// its stdout; a non-zero exit is an `Err` carrying stderr.
///
/// One runner rather than a typed command per operation: the SSH panel drives
/// the identical argument vectors through `ssh_git`, so staging, discard,
/// commit, push, pull and branch switching share a single implementation
/// instead of a local and a remote copy that drift.
/// Whether a `git_run` vector only reads. These are the calls the app repeats
/// on its own (the branch label on every pane row, inline blame per cursor
/// line, ref and worktree listings), so they skip the launcher; see
/// [`direct_git`]. Anything not named here is treated as a write.
fn is_read_only(args: &[String]) -> bool {
    let second = args.get(1).map(String::as_str);
    match args[0].as_str() {
        "blame" | "diff" | "for-each-ref" | "ls-tree" | "rev-parse" | "show-ref" => true,
        "branch" => second == Some("--show-current") && args.len() == 2,
        "stash" | "worktree" => second == Some("list"),
        _ => false,
    }
}

#[tauri::command]
pub async fn git_run(repo_path: String, args: Vec<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git_run_inner(repo_path, args))
        .await
        .map_err(|e| format!("git_run join error: {e}"))?
}

pub(super) fn git_run_inner(repo_path: String, args: Vec<String>) -> Result<String, String> {
    check_args(&args)?;
    // `init` is the one subcommand that runs where there is no repository yet,
    // so it resolves against the folder it was handed rather than a root that
    // by definition cannot be found.
    let root = if args[0] == "init" {
        let p = PathBuf::from(&repo_path);
        if !p.is_dir() {
            return Err(format!("not a directory: {repo_path}"));
        }
        p
    } else {
        require_root(&repo_path)?
    };
    let mut cmd = if is_read_only(&args) {
        git(&root)
    } else {
        git_launcher(&root)
    };
    cmd.args(&args);
    let out = run(cmd);
    // `git init` is the one subcommand that changes what `find_repo_root` would
    // answer for a path, and the memo has just cached "not a repo" for it on the
    // way in here. Without this the panel would keep saying so for the rest of
    // the TTL, i.e. the folder the user just initialised would look like it
    // failed. Clearing the whole memo is fine: it refills from one subprocess
    // per path and only ever holds the last couple of seconds of lookups.
    if out.is_ok() && args[0] == "init" {
        repo_roots().lock().unwrap().clear();
    }
    out
}

/// Apply a patch this app synthesised, reading it from STDIN.
///
/// Its own command rather than a subcommand of `git_run` for one reason:
/// `git apply` is the only git the panel drives that takes its real input on
/// stdin, and `git()` closes stdin so nothing can hang on a prompt. Routing a
/// patch through the argument vector instead would mean writing it to a
/// temporary file and handing git a path from the webview, which is a worse
/// thing to allow than a pipe.
///
/// `cached` decides which tree is written: the INDEX (staging a hunk) or the
/// WORKING TREE (discarding one). `reverse` undoes rather than applies, which
/// is how unstaging a single hunk works. The four combinations are exactly the
/// four hunk actions, and nothing else is expressible.
///
/// `--unidiff-zero` is deliberately NOT passed: it disables the context check,
/// which is the only thing standing between a patch built from a stale diff and
/// a silently mis-applied hunk. A patch that no longer matches must fail.
#[tauri::command]
pub async fn git_apply_patch(
    repo_path: String,
    patch: String,
    cached: bool,
    reverse: bool,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_apply_patch_inner(repo_path, patch, cached, reverse)
    })
    .await
    .map_err(|e| format!("git_apply_patch join error: {e}"))?
}

fn git_apply_patch_inner(
    repo_path: String,
    patch: String,
    cached: bool,
    reverse: bool,
) -> Result<(), String> {
    if patch.trim().is_empty() {
        return Err("git apply: empty patch".into());
    }
    let root = require_root(&repo_path)?;
    let mut cmd = git_launcher(&root);
    cmd.arg("apply");
    if cached {
        cmd.arg("--cached");
    }
    if reverse {
        cmd.arg("-R");
    }
    // Read the patch from stdin. `git()` nulls stdin so nothing can stall on a
    // prompt; this is the one call that has real input to hand over.
    cmd.arg("-");
    cmd.stdin(Stdio::piped());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    {
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "git apply: could not open stdin".to_string())?;
        // A patch git can read always ends in a newline; one built by
        // concatenating hunk lines may not, and git rejects the last line as
        // corrupt rather than saying the newline is missing.
        let body = if patch.ends_with('\n') {
            patch
        } else {
            format!("{patch}\n")
        };
        // A write error here is almost always a BROKEN PIPE: git decided the
        // patch was bad and exited while we were still feeding it. Returning
        // that io error would replace git's own explanation with "the pipe
        // closed", so it is swallowed and the exit status below is left to
        // speak. Nothing is lost - a patch git stopped reading did not apply.
        let _ = stdin.write_all(body.as_bytes());
        // Dropping the handle closes the pipe, which is what tells git the
        // patch is complete. Without it `wait_with_output` deadlocks.
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if out.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if stderr.is_empty() {
        format!("git apply exited with status {}", out.status)
    } else {
        stderr
    })
}

/// Return the combined diff (staged + working tree) plus a list of untracked
/// paths, capped at `max_bytes`. Used by the AI commit-message generator.
/// Capped aggressively so callers do not blow the model's context window
/// on a giant tree.
#[tauri::command]
pub async fn git_diff_full(repo_path: String, max_bytes: Option<usize>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git_diff_full_inner(repo_path, max_bytes))
        .await
        .map_err(|e| format!("git_diff_full join error: {e}"))?
}

fn git_diff_full_inner(repo_path: String, max_bytes: Option<usize>) -> Result<String, String> {
    let cap = max_bytes.unwrap_or(80_000);
    let root = require_root(&repo_path)?;
    let mut out = String::new();

    let mut staged = git(&root);
    staged.args(["diff", "--staged", "--no-color", "--unified=3"]);
    if let Ok(s) = run(staged) {
        if !s.is_empty() {
            out.push_str("# staged\n");
            out.push_str(&s);
        }
    }

    let mut work = git(&root);
    work.args(["diff", "--no-color", "--unified=3"]);
    if let Ok(w) = run(work) {
        if !w.is_empty() {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str("# working-tree\n");
            out.push_str(&w);
        }
    }

    let mut ls = git(&root);
    ls.args(["ls-files", "--others", "--exclude-standard", "-z"]);
    if let Ok(raw) = run(ls) {
        let untracked: Vec<&str> = raw.split('\0').filter(|s| !s.is_empty()).collect();
        if !untracked.is_empty() {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str("# untracked\n");
            for p in &untracked {
                out.push_str("+++ b/");
                out.push_str(p);
                out.push('\n');
            }
        }
    }

    if out.len() > cap {
        // `cap` is a raw byte count and may land inside a multi-byte UTF-8
        // sequence; back it down to the nearest char boundary so truncate
        // can't panic.
        let mut end = cap.min(out.len());
        while end > 0 && !out.is_char_boundary(end) {
            end -= 1;
        }
        out.truncate(end);
        out.push_str(&format!("\n\n[diff truncated by host: >{} bytes]", cap));
    }
    Ok(out)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    /// Full 40-char SHA.
    pub sha: String,
    /// Abbreviated SHA (git's default short length).
    pub short_sha: String,
    /// Parent SHAs (full). Empty for the root commit; 2+ for merges.
    pub parents: Vec<String>,
    /// Raw refs pointing at this commit. Entries may include prefixes like
    /// "HEAD -> main", "tag: v1.0", or remote names like "origin/main".
    pub refs: Vec<String>,
    pub author_name: String,
    pub author_email: String,
    /// Author timestamp as Unix seconds.
    pub author_time: i64,
    /// First line of the commit message.
    pub subject: String,
}

/// Return up to `limit` commits reachable from any ref (`--all`), in
/// topological + date order. Used by the Source Control "Graph" tab.
#[tauri::command]
pub async fn git_log(repo_path: String, limit: Option<u32>) -> Result<Vec<GitCommit>, String> {
    tauri::async_runtime::spawn_blocking(move || git_log_inner(repo_path, limit))
        .await
        .map_err(|e| format!("git_log join error: {e}"))?
}

fn git_log_inner(repo_path: String, limit: Option<u32>) -> Result<Vec<GitCommit>, String> {
    let max = limit.unwrap_or(500).clamp(1, 5000);
    let root = require_root(&repo_path)?;
    // Tab-separated fields; subject is last so embedded tabs in the message
    // can't desync the parse. `%D` emits decorations without surrounding
    // parens (no `%d`), which keeps refs easy to split.
    let fmt = "%H%x09%h%x09%P%x09%D%x09%an%x09%ae%x09%at%x09%s";
    let mut cmd = git(&root);
    cmd.args([
        "log",
        "--all",
        "--topo-order",
        "--date-order",
        &format!("--max-count={max}"),
        &format!("--pretty=format:{fmt}"),
    ]);
    let raw = match run(cmd) {
        Ok(s) => s,
        Err(e) => {
            // Empty repo (no commits yet) reports "does not have any commits yet".
            let lower = e.to_lowercase();
            if lower.contains("does not have any commits") || lower.contains("bad default revision")
            {
                return Ok(Vec::new());
            }
            return Err(e);
        }
    };

    let mut out: Vec<GitCommit> = Vec::new();
    for line in raw.split('\n') {
        if line.is_empty() {
            continue;
        }
        let mut parts = line.splitn(8, '\t');
        let sha = parts.next().unwrap_or("").to_string();
        let short_sha = parts.next().unwrap_or("").to_string();
        let parents_raw = parts.next().unwrap_or("");
        let refs_raw = parts.next().unwrap_or("");
        let author_name = parts.next().unwrap_or("").to_string();
        let author_email = parts.next().unwrap_or("").to_string();
        let author_time: i64 = parts
            .next()
            .and_then(|s| s.parse().ok())
            .unwrap_or_default();
        let subject = parts.next().unwrap_or("").to_string();
        if sha.is_empty() {
            continue;
        }
        let parents = parse_parents(parents_raw);
        let refs = parse_refs(refs_raw);
        out.push(GitCommit {
            sha,
            short_sha,
            parents,
            refs,
            author_name,
            author_email,
            author_time,
            subject,
        });
    }
    Ok(out)
}

/// A single file touched by a commit, relative to the commit's first parent
/// (or the empty tree for the root commit).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitFile {
    /// Forward-slash repo-relative path at the commit (the new side).
    pub path: String,
    /// Previous path for renames/copies, else null.
    pub old_path: Option<String>,
    /// "modified" | "added" | "deleted" | "renamed" | "copied".
    pub status: String,
    /// Lines added vs the parent. 0 when binary or not applicable.
    pub added: u32,
    /// Lines removed vs the parent. 0 when binary or not applicable.
    pub removed: u32,
    /// True when git reported the entry as binary.
    pub binary: bool,
}

/// Full metadata + changed-file list for one commit. Powers the Source
/// Control history detail pane.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    pub sha: String,
    pub short_sha: String,
    pub parents: Vec<String>,
    pub refs: Vec<String>,
    pub author_name: String,
    pub author_email: String,
    pub author_time: i64,
    pub committer_name: String,
    pub committer_email: String,
    pub commit_time: i64,
    /// First line of the commit message.
    pub subject: String,
    /// Message body (everything after the subject), trailing newline trimmed.
    pub body: String,
    pub files: Vec<CommitFile>,
}

/// Parse `git diff --name-status -M -z`. With `-z`, fields are NUL-terminated
/// and paths are emitted raw (no quoting/munging). Renames/copies carry an
/// extra path: `R100\0old\0new`; everything else is `STATUS\0path`.
fn parse_name_status_z(raw: &str) -> Vec<(String, String, Option<String>)> {
    let mut out = Vec::new();
    let mut it = raw.split('\0').filter(|s| !s.is_empty());
    while let Some(status) = it.next() {
        let code = status.as_bytes().first().copied().unwrap_or(b'M');
        if code == b'R' || code == b'C' {
            let (Some(old), Some(new)) = (it.next(), it.next()) else {
                break;
            };
            out.push((
                classify(code).to_string(),
                to_forward(new),
                Some(to_forward(old)),
            ));
        } else {
            let Some(path) = it.next() else { break };
            out.push((classify(code).to_string(), to_forward(path), None));
        }
    }
    out
}

/// Parse `git diff --numstat -M -z` into per-(new)path line counts. With `-z`
/// a normal record is one `added\tremoved\tpath` token; a rename is three:
/// `added\tremoved\t` (empty path), then `old`, then `new`.
fn parse_numstat_z(raw: &str) -> HashMap<String, NumstatEntry> {
    let mut out: HashMap<String, NumstatEntry> = HashMap::new();
    let tokens: Vec<&str> = raw.split('\0').collect();
    let mut i = 0;
    while i < tokens.len() {
        let tok = tokens[i];
        if tok.is_empty() {
            i += 1;
            continue;
        }
        let mut parts = tok.splitn(3, '\t');
        let a = parts.next().unwrap_or("");
        let r = parts.next().unwrap_or("");
        let p = parts.next().unwrap_or("");
        let binary = a == "-" || r == "-";
        let added = if binary { 0 } else { a.parse().unwrap_or(0) };
        let removed = if binary { 0 } else { r.parse().unwrap_or(0) };
        let entry = NumstatEntry {
            added,
            removed,
            binary,
        };
        if p.is_empty() {
            // Rename: the next two tokens are the old and new paths.
            let new = tokens.get(i + 2).copied().unwrap_or("");
            if !new.is_empty() {
                out.insert(to_forward(new), entry);
            }
            i += 3;
        } else {
            out.insert(to_forward(p), entry);
            i += 1;
        }
    }
    out
}

/// Return full metadata and the changed-file list for a single commit. The
/// file set is computed against the first parent (`--first-parent` semantics
/// via `git diff <parent> <sha>`); the root commit diffs against the empty
/// tree so all files read as added.
#[tauri::command]
pub async fn git_commit_detail(repo_path: String, sha: String) -> Result<CommitDetail, String> {
    tauri::async_runtime::spawn_blocking(move || git_commit_detail_inner(repo_path, sha))
        .await
        .map_err(|e| format!("git_commit_detail join error: {e}"))?
}

fn git_commit_detail_inner(repo_path: String, sha: String) -> Result<CommitDetail, String> {
    if !is_valid_rev(&sha) {
        return Err("invalid commit id".into());
    }
    let root = require_root(&repo_path)?;

    // NUL-separated so embedded tabs/newlines in the message can't desync the
    // parse; body (%b) is last and may contain anything.
    let fmt = "%H%x00%h%x00%P%x00%D%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct%x00%s%x00%b";
    let mut meta = git(&root);
    meta.args(["show", "-s", &format!("--format={fmt}"), sha.as_str()]);
    let raw = run(meta)?;
    let raw = raw.strip_suffix('\n').unwrap_or(&raw);
    let mut f = raw.splitn(12, '\u{0}');
    let full_sha = f.next().unwrap_or("").to_string();
    let short_sha = f.next().unwrap_or("").to_string();
    let parents_raw = f.next().unwrap_or("");
    let refs_raw = f.next().unwrap_or("");
    let author_name = f.next().unwrap_or("").to_string();
    let author_email = f.next().unwrap_or("").to_string();
    let author_time: i64 = f.next().and_then(|s| s.parse().ok()).unwrap_or_default();
    let committer_name = f.next().unwrap_or("").to_string();
    let committer_email = f.next().unwrap_or("").to_string();
    let commit_time: i64 = f.next().and_then(|s| s.parse().ok()).unwrap_or_default();
    let subject = f.next().unwrap_or("").to_string();
    let body = f.next().unwrap_or("").trim_end().to_string();
    if full_sha.is_empty() {
        return Err("commit not found".into());
    }

    let parents = parse_parents(parents_raw);
    let refs = parse_refs(refs_raw);

    // Diff against the first parent; the root commit has none, so use the
    // empty tree (every file then reads as added).
    let base = parents
        .first()
        .cloned()
        .unwrap_or_else(|| EMPTY_TREE.to_string());

    let mut ns = git(&root);
    ns.args([
        "diff",
        "--name-status",
        "-M",
        "-z",
        base.as_str(),
        full_sha.as_str(),
    ]);
    let name_status_raw = run(ns).unwrap_or_default();

    let mut nm = git(&root);
    nm.args([
        "diff",
        "--numstat",
        "-M",
        "-z",
        base.as_str(),
        full_sha.as_str(),
    ]);
    let stats = parse_numstat_z(&run(nm).unwrap_or_default());

    let files: Vec<CommitFile> = parse_name_status_z(&name_status_raw)
        .into_iter()
        .map(|(status, path, old_path)| {
            let s = stats.get(&path).copied().unwrap_or_default();
            CommitFile {
                path,
                old_path,
                status,
                added: s.added,
                removed: s.removed,
                binary: s.binary,
            }
        })
        .collect();

    Ok(CommitDetail {
        sha: full_sha,
        short_sha,
        parents,
        refs,
        author_name,
        author_email,
        author_time,
        committer_name,
        committer_email,
        commit_time,
        subject,
        body,
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::{check_args, git, git_run_inner};
    use std::process::Stdio;

    /// Only the standard Git for Windows layout skips its launcher. A shim from
    /// another package manager says nothing about where the real binary is, so
    /// it has to fall back to `git` by name rather than guess.
    #[cfg(windows)]
    #[test]
    fn only_a_git_for_windows_launcher_resolves_to_the_real_binary() {
        let base = std::env::temp_dir().join(format!("tedi-direct-git-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        for dir in ["Git/cmd", "Git/mingw64/bin", "scoop/shims", "bare/cmd"] {
            std::fs::create_dir_all(base.join(dir)).unwrap();
        }
        for exe in [
            "Git/cmd/git.exe",
            "Git/mingw64/bin/git.exe",
            "scoop/shims/git.exe",
            "bare/cmd/git.exe",
        ] {
            std::fs::write(base.join(exe), b"").unwrap();
        }
        let real = |launcher: &str| super::real_git_behind(&base.join(launcher));
        assert_eq!(
            real("Git/cmd/git.exe"),
            Some(base.join("Git").join("mingw64").join("bin").join("git.exe"))
        );
        assert_eq!(real("scoop/shims/git.exe"), None, "not a `cmd` folder");
        assert_eq!(real("bare/cmd/git.exe"), None, "no binary beside it");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The launcher is skipped for reads only. A vector that can write, run a
    /// hook or reach a remote must keep going through it.
    #[test]
    fn only_reads_skip_the_launcher() {
        let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        for args in [
            &["branch", "--show-current"][..],
            &["blame", "--porcelain", "-L", "3,3", "--", "a.rs"][..],
            &["rev-parse", "--verify", "-q", "HEAD"][..],
            &["worktree", "list", "--porcelain"][..],
            &["stash", "list"][..],
            &["diff", "--cached", "--", "a.rs"][..],
        ] {
            assert!(super::is_read_only(&v(args)), "{args:?} only reads");
        }
        for args in [
            &["branch", "-D", "x"][..],
            &["branch", "--show-current", "x"][..],
            &["worktree", "remove", "/r/x"][..],
            &["stash", "push"][..],
            &["stash"][..],
            &["commit", "-m", "x"][..],
            &["push"][..],
            &["fetch", "--prune"][..],
            &["checkout", "main"][..],
        ] {
            assert!(!super::is_read_only(&v(args)), "{args:?} is not a read");
        }
    }

    /// A read stopped at the record cap ends mid-entry, and the fragment left
    /// behind parses as a real row for a file that does not exist.
    #[test]
    fn a_read_cut_mid_entry_drops_the_fragment() {
        let mut buf = b"?? a.txt\0?? b.txt\0?? half/of/a/pa".to_vec();
        super::trim_partial_record(&mut buf);
        assert_eq!(buf, b"?? a.txt\0?? b.txt\0");
        // Nothing complete yet: keeping the fragment would invent a row.
        let mut only_partial = b"?? nothing/finished".to_vec();
        super::trim_partial_record(&mut only_partial);
        assert!(only_partial.is_empty());
    }

    /// The budget is what keeps a huge working tree off the 2.5s poll: git
    /// buffers the whole walk before printing, so a read with no deadline waits
    /// out however long the walk takes - measured at over thirty seconds.
    #[test]
    fn a_read_that_overruns_its_budget_gives_up_instead_of_waiting() {
        // Invoked directly, not through a shell: killing a shell on Windows
        // leaves its child running, and this test would strand it.
        #[cfg(windows)]
        let cmd = {
            let mut c = std::process::Command::new("ping");
            c.args(["-n", "30", "127.0.0.1"]);
            c
        };
        #[cfg(not(windows))]
        let cmd = {
            let mut c = std::process::Command::new("sleep");
            c.arg("30");
            c
        };
        let started = std::time::Instant::now();
        let out = super::run_capped(cmd, 1000, std::time::Duration::from_millis(300))
            .expect("spawning the sleeper must succeed");
        assert!(out.is_none(), "an overrun read has nothing to salvage");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(10),
            "gave up after {:?}, so the budget did not bound the read",
            started.elapsed()
        );
    }

    #[test]
    fn arg_guard_rejects_what_it_must() {
        let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(check_args(&v(&["add", "-A", "--", "src/a.rs"])).is_ok());
        // A commit message is free text, not a path or an option.
        assert!(check_args(&v(&["commit", "-m", "moved a/../b, --exec style"])).is_ok());
        // The editor's inline blame: read-only, one line.
        assert!(check_args(&v(&["blame", "--porcelain", "-L", "3,3", "--", "src/a.rs"])).is_ok());
        assert!(check_args(&[]).is_err());
        // Not on the list: config writes, history rewrites, arbitrary plumbing.
        assert!(check_args(&v(&["config", "core.editor", "sh"])).is_err());
        assert!(check_args(&v(&["-c", "core.pager=sh"])).is_err());
        // Transport options name a program to execute.
        assert!(check_args(&v(&["fetch", "--upload-pack=calc"])).is_err());
        // ...including abbreviated, short, and hidden behind a value-less `-m`.
        assert!(check_args(&v(&["fetch", "--upl=calc"])).is_err());
        assert!(check_args(&v(&["push", "--rece", "calc"])).is_err());
        assert!(check_args(&v(&["push", "--e=calc", "origin"])).is_err());
        assert!(check_args(&v(&["pull", "--", "--upload-pack=calc"])).is_err());
        assert!(check_args(&v(&["pull", "origin", "--", "--upl=calc"])).is_err());
        // Options that act outside the repository.
        assert!(check_args(&v(&["init", "--template=/tmp/hooks"])).is_err());
        assert!(check_args(&v(&["init", "--separate-git-dir", "/tmp/x"])).is_err());
        assert!(check_args(&v(&["stash", "show", "-p", "--output=../leak"])).is_err());
        assert!(check_args(&v(&["blame", "--output=C:/x/authorized_keys", "a"])).is_err());
        assert!(check_args(&v(&["cherry-pick", "--output=../x", "HEAD"])).is_err());
        assert!(check_args(&v(&["revert", "--out=../x", "HEAD"])).is_err());
        assert!(check_args(&v(&["checkout", "--orphan", "fresh"])).is_ok());
        // A strategy with a `/` runs `git-merge-<path>` from the repository.
        assert!(check_args(&v(&["cherry-pick", "--strategy=x/evil", "side"])).is_err());
        assert!(check_args(&v(&["rebase", "-s", "x/evil", "side"])).is_err());
        assert!(check_args(&v(&["rebase", "-is", "x/evil", "side"])).is_err());
        assert!(check_args(&v(&["pull", "-s", "x/evil"])).is_err());
        assert!(check_args(&v(&["merge", "--strat=x/evil", "side"])).is_err());
        // ...while `-s` as `--signoff`, and lookalike long options, still pass.
        assert!(check_args(&v(&["cherry-pick", "-s", "abc123"])).is_ok());
        assert!(check_args(&v(&["commit", "-s", "-m", "msg"])).is_ok());
        assert!(check_args(&v(&["diff", "--staged", "--stat"])).is_ok());
        assert!(check_args(&v(&["merge", "--squash", "side"])).is_ok());
        // The panel's own `--s*` options (scm/api.ts, branch.ts).
        assert!(check_args(&v(&["for-each-ref", "--sort=-committerdate"])).is_ok());
        assert!(check_args(&v(&["reset", "--soft", "HEAD~1"])).is_ok());
        assert!(check_args(&v(&["branch", "--show-current"])).is_ok());
        assert!(check_args(&v(&["init", "-b", "main"])).is_ok());
        assert!(check_args(&v(&["diff", "--output=/tmp/out"])).is_err());
        assert!(check_args(&v(&["init"])).is_ok());
        assert!(check_args(&v(&["diff", "HEAD", "--no-color", "--unified=3"])).is_ok());
        assert!(check_args(&v(&["rebase", "--exe=calc", "HEAD~1"])).is_err());
        assert!(check_args(&v(&["rebase", "-x", "calc", "HEAD~1"])).is_err());
        assert!(check_args(&v(&["rebase", "-ix", "calc", "HEAD~1"])).is_err());
        assert!(check_args(&v(&["fetch", "-m", "--upload-pack=calc"])).is_err());
        assert!(check_args(&v(&["rebase", "-m", "-x", "calc"])).is_err());
        // Legitimate neighbours stay allowed.
        assert!(check_args(&v(&["rebase", "--continue"])).is_ok());
        assert!(check_args(&v(&["push", "--recurse-submodules=check"])).is_ok());
        assert!(check_args(&v(&["cherry-pick", "-x", "abc123"])).is_ok());
        assert!(check_args(&v(&["stash", "push", "-m", "--exec in a message"])).is_ok());
        // Path arguments must stay inside the repository.
        assert!(check_args(&v(&["add", "--", "../../etc/passwd"])).is_err());
        assert!(check_args(&v(&["add", "--", "..\\..\\win.ini"])).is_err());
    }

    /// Every vector `makeWorktreeOps` emits, kept in step with
    /// `scripts/scm/worktree-verify.ts`, which asserts the same strings on the
    /// frontend side. A worktree path is a POSITIONAL argument, not a pathspec
    /// after `--`, so the `..` rule deliberately does not apply to it: a
    /// worktree beside the repository (`../repo-feature`) is the layout git's
    /// own documentation uses, and refusing it here would refuse a folder the
    /// user typed into the dialog on purpose.
    #[test]
    fn the_worktree_vectors_are_allowed() {
        let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        for args in [
            &["worktree", "list", "--porcelain"][..],
            &["worktree", "add", "/r/.worktrees/f", "-b", "f"][..],
            &[
                "worktree",
                "add",
                "/r/.worktrees/f",
                "-b",
                "f",
                "origin/main",
            ][..],
            &["worktree", "add", "/r/.worktrees/f", "f"][..],
            &["worktree", "add", "--detach", "/r/.worktrees/pr"][..],
            &["worktree", "remove", "/r/.worktrees/f"][..],
            &["worktree", "remove", "--force", "/r/.worktrees/f"][..],
            &["worktree", "prune"][..],
            // The sibling layout, which is what `..` in a positional means here.
            &["worktree", "add", "../repo-feature", "-b", "feature"][..],
        ] {
            assert!(check_args(&v(args)).is_ok(), "{args:?} should be allowed");
        }
        // The subcommand being allowed does not unpin the option rules.
        assert!(check_args(&v(&["worktree", "add", "--exec=calc", "/r/x"])).is_err());
        assert!(check_args(&v(&["worktree", "add", "/r/x\0y"])).is_err());
    }

    /// The whole `git_run` path against a REAL repository, not just the
    /// allowlist: `check_args`, then `require_root`, then an actual `git
    /// worktree` spawn. `check_args` alone proves the vector is permitted, and
    /// proved nothing about whether the command it names runs - which is the
    /// half that reaches the user.
    ///
    /// Skipped rather than failed when `git` is absent, so a machine without it
    /// does not turn a missing tool into a broken build.
    #[test]
    fn git_run_really_drives_worktrees() {
        if std::process::Command::new("git")
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_err()
        {
            eprintln!("skipping: no git on PATH");
            return;
        }
        let tmp = std::env::temp_dir().join(format!("tedi-wt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("create temp repo dir");
        let root = tmp.to_string_lossy().to_string();
        let run = |args: &[&str]| {
            git_run_inner(root.clone(), args.iter().map(|s| s.to_string()).collect())
        };

        run(&["init", "-q", "."]).expect("init");
        // A commit is required: `worktree add` needs something to check out.
        std::fs::write(
            tmp.join("a.txt"),
            b"hi
",
        )
        .expect("seed file");
        run(&["add", "-A", "--", "a.txt"]).expect("add");
        // -c rather than global config, so a machine with no git identity still
        // runs this and no machine has its identity written by a test.
        let commit = git(&tmp)
            .args([
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "commit",
                "-qm",
                "init",
            ])
            .output()
            .expect("commit");
        assert!(commit.status.success(), "commit failed");

        // The list is one worktree - and it PARSES as porcelain, which is what
        // the frontend reads.
        let listed = run(&["worktree", "list", "--porcelain"]).expect("worktree list");
        assert!(listed.contains("worktree "), "porcelain list: {listed}");
        assert_eq!(listed.matches("worktree ").count(), 1);

        run(&["worktree", "add", ".worktrees/feat", "-b", "feat"]).expect("worktree add");
        assert!(tmp.join(".worktrees/feat").is_dir(), "worktree folder");
        let two = run(&["worktree", "list", "--porcelain"]).expect("list again");
        assert_eq!(two.matches("worktree ").count(), 2);
        assert!(two.contains("branch refs/heads/feat"), "list: {two}");

        // The refusal the panel turns into "open that worktree instead". It has
        // to keep saying this, or `worktreeConflictMessage` matches nothing.
        let refused = run(&["checkout", "feat"]).expect_err("checkout must be refused");
        assert!(
            refused.contains("used by worktree at"),
            "unexpected refusal: {refused}"
        );

        run(&["worktree", "remove", "--force", ".worktrees/feat"]).expect("worktree remove");
        assert_eq!(
            run(&["worktree", "list", "--porcelain"])
                .expect("list")
                .matches("worktree ")
                .count(),
            1
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }
}

#[cfg(test)]
mod repo_root_memo_tests {
    use super::{find_repo_root, repo_roots, REPO_ROOT_TTL};
    use std::path::PathBuf;

    /// The memo exists to stop a `git rev-parse` per poll tick, but a cache that
    /// only ever grows is its own problem. Entries past the TTL can never be
    /// returned, so a write sweeps them; this pins that the map does not
    /// accumulate one entry per path the app has ever asked about.
    ///
    /// Asserts on ITS OWN keys rather than the map size: the memo is a process
    /// global and `git_run_inner`'s tests reach it from other threads, so a size
    /// assertion here would be flaky rather than wrong.
    #[test]
    fn the_memo_evicts_instead_of_growing() {
        // Paths that cannot exist, so `git rev-parse` fails fast and the memo
        // caches `None`. Tagged so a parallel test cannot collide.
        let tag = std::process::id();
        let mine: Vec<PathBuf> = (0..6)
            .map(|i| PathBuf::from(format!("/tedi-memo-{tag}-{i}")))
            .collect();
        for p in &mine {
            find_repo_root(p);
        }
        assert!(
            mine.iter()
                .all(|p| repo_roots().lock().unwrap().contains_key(p)),
            "the memo should be holding the paths just asked about"
        );

        std::thread::sleep(REPO_ROOT_TTL + std::time::Duration::from_millis(250));
        // One write is all it takes: the sweep runs on insert.
        find_repo_root(&PathBuf::from(format!("/tedi-memo-{tag}-fresh")));

        let held = repo_roots().lock().unwrap();
        let stale: Vec<_> = mine.iter().filter(|p| held.contains_key(*p)).collect();
        assert!(
            stale.is_empty(),
            "aged-out entries survived a later write: {stale:?}"
        );
    }
}
