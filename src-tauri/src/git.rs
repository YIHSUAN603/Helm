// Repository discovery and diffs are read-only. Explicit stage, commit, and
// branch switch requests require the selected worktree root.
// Unscoped diffs for agent activity still anchor on the file's own directory.
// Shelling out to `git` rather than linking git2/gix keeps the release binary
// small, which [profile.release] in Cargo.toml explicitly optimizes for.
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Largest patch we will move across IPC. Enforced while reading the child's
/// stdout so a huge minified file never lands in memory at all.
const PATCH_CAP: usize = 512 * 1024;
/// A NUL byte within this many bytes means "binary" for a synthesized patch.
const BINARY_SNIFF: usize = 8000;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum GitResult<T> {
    Ok(T),
    NotARepo,
    NoGit,
}

#[derive(serde::Serialize)]
pub struct GitChangedFile {
    path: String,
    op: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    staged: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unstaged: Option<&'static str>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChanges {
    repo_root: String,
    files: Vec<GitChangedFile>,
}

fn file_op(code: u8) -> Option<&'static str> {
    match code {
        b' ' => None,
        b'A' => Some("added"),
        b'D' => Some("deleted"),
        _ => Some("modified"),
    }
}

fn parse_changed_files(out: &[u8]) -> Result<Vec<GitChangedFile>, String> {
    out.split(|byte| *byte == 0)
        .filter(|row| !row.is_empty())
        .map(|row| {
            let [index, worktree, b' ', path @ ..] = row else {
                return Err("Invalid Git status record".into());
            };
            let (staged, unstaged) = match (*index, *worktree) {
                (b'?', b'?') => (None, Some("untracked")),
                (b'A', b'A') | (b'D', b'D') | (b'U', _) | (_, b'U') => (None, Some("conflicted")),
                (x, y) => (file_op(x), file_op(y)),
            };
            let op = match (staged, unstaged) {
                (_, Some("deleted")) => "deleted",
                (Some(index), _) => index,
                (_, Some(working)) => working,
                _ => return Err("Empty Git status record".into()),
            };
            Ok(GitChangedFile {
                // Never round-trip a lossy name into a stage request.
                path: std::str::from_utf8(path).map_err(|e| e.to_string())?.into(),
                op,
                staged,
                unstaged,
            })
        })
        .collect()
}

fn in_repo<T>(
    base_dir: &str,
    read: impl FnOnce(&str) -> Result<T, String>,
) -> Result<GitResult<T>, String> {
    let dir = expand_tilde(base_dir, crate::pty::dirs_home().as_deref());
    if !dir.is_dir() {
        return Err("Git working directory is unavailable".into());
    }
    let root_out = match git(&dir).args(["rev-parse", "--show-toplevel"]).output() {
        Ok(out) => out,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(GitResult::NoGit),
        Err(error) => return Err(format!("git failed: {error}")),
    };
    if !root_out.status.success() {
        return Ok(GitResult::NotARepo);
    }
    let root = std::str::from_utf8(&root_out.stdout).map_err(|e| e.to_string())?;
    read(git_output_path(root)).map(GitResult::Ok)
}

fn checked_git(root: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let out = git(root)
        .args(args)
        .output()
        .map_err(|e| format!("git {} failed: {e}", args[0]))?;
    if !out.status.success() {
        // 'nothing to commit' is written to stdout.
        let details = if out.stderr.is_empty() {
            &out.stdout
        } else {
            &out.stderr
        };
        return Err(format!(
            "git {} failed: {}",
            args[0],
            String::from_utf8_lossy(details).trim()
        ));
    }
    Ok(out.stdout)
}

fn status_files(root: &Path, path: Option<&str>) -> Result<Vec<GitChangedFile>, String> {
    let mut args = vec![
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--no-renames",
    ];
    if let Some(path) = path {
        args.extend(["--", path]);
    }
    parse_changed_files(&checked_git(root, &args)?)
}

fn read_git_changes(base_dir: &str, require_root: bool) -> Result<GitResult<GitChanges>, String> {
    in_repo(base_dir, |root| {
        if require_root {
            validate_root(base_dir, root)?;
        }
        Ok(GitChanges {
            repo_root: root.into(),
            files: status_files(Path::new(root), None)?,
        })
    })
}

#[tauri::command]
pub async fn git_changed_files(base_dir: String) -> Result<GitResult<GitChanges>, String> {
    tauri::async_runtime::spawn_blocking(move || read_git_changes(&base_dir, false))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn git_worktree_status(base_dir: String) -> Result<GitResult<GitChanges>, String> {
    tauri::async_runtime::spawn_blocking(move || read_git_changes(&base_dir, true))
        .await
        .map_err(|error| error.to_string())?
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Worktree {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    head: Option<String>,
    is_main: bool,
    locked: bool,
    prunable: bool,
    bare: bool,
    detached: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktrees {
    current_root: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    primary_branch: Option<String>,
    worktrees: Vec<Worktree>,
    branches: Vec<String>,
}

fn parse_worktrees(out: &[u8]) -> Result<Vec<Worktree>, String> {
    let mut trees = Vec::new();
    // With -z each field (including the blank separator) ends in a NUL.
    for field in std::str::from_utf8(out)
        .map_err(|e| e.to_string())?
        .split('\0')
        .filter(|s| !s.is_empty())
    {
        let (key, value) = field.split_once(' ').unwrap_or((field, ""));
        if key == "worktree" {
            trees.push(Worktree {
                path: value.into(),
                is_main: trees.is_empty(),
                ..Default::default()
            });
            continue;
        }
        let tree = trees.last_mut().ok_or("Invalid Git worktree record")?;
        match key {
            "HEAD" if !value.chars().all(|c| c == '0') => tree.head = Some(value.into()),
            "branch" => tree.branch = value.strip_prefix("refs/heads/").map(str::to_owned),
            "bare" => tree.bare = true,
            "detached" => tree.detached = true,
            "locked" => tree.locked = true,
            "prunable" => tree.prunable = true,
            _ => {}
        }
    }
    Ok(trees)
}

fn local_branches(root: &Path) -> Result<Vec<String>, String> {
    let output = checked_git(
        root,
        &[
            "for-each-ref",
            "--sort=refname",
            "--format=%(refname:strip=2)",
            "refs/heads/",
        ],
    )?;
    Ok(output
        .split(|&byte| byte == b'\n')
        .filter(|line| !line.is_empty())
        .filter_map(|line| std::str::from_utf8(line).ok())
        .map(str::to_owned)
        .collect())
}

fn primary_branch(root: &Path, trees: &[Worktree], branches: &[String]) -> Option<String> {
    if let Ok(out) = checked_git(
        root,
        &["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    ) {
        if let Some(branch) = std::str::from_utf8(&out)
            .ok()?
            .trim_end()
            .strip_prefix("refs/remotes/origin/")
        {
            return Some(branch.to_owned());
        }
    }
    // An unborn main/master appears in worktree list but has no ref yet.
    ["main", "master"]
        .into_iter()
        .find(|name| {
            branches.iter().any(|branch| branch == name)
                || trees
                    .iter()
                    .any(|tree| tree.branch.as_deref() == Some(*name))
        })
        .map(str::to_owned)
}

fn read_worktrees(base_dir: &str) -> Result<GitResult<GitWorktrees>, String> {
    in_repo(base_dir, |current_root| {
        let root = Path::new(current_root);
        let worktrees = parse_worktrees(&checked_git(
            root,
            &["worktree", "list", "--porcelain", "-z"],
        )?)?;
        let branches = local_branches(root)?;
        Ok(GitWorktrees {
            current_root: current_root.into(),
            primary_branch: primary_branch(root, &worktrees, &branches),
            worktrees,
            branches,
        })
    })
}

#[tauri::command]
pub async fn git_worktrees(base_dir: String) -> Result<GitResult<GitWorktrees>, String> {
    tauri::async_runtime::spawn_blocking(move || read_worktrees(&base_dir))
        .await
        .map_err(|error| error.to_string())?
}

// A stale worktree path must never fall back to a containing repository.
fn selected_root(base_dir: &str) -> Result<PathBuf, String> {
    match in_repo(base_dir, |root| validate_root(base_dir, root))? {
        GitResult::Ok(path) => Ok(path),
        GitResult::NoGit => Err("Git is unavailable".into()),
        GitResult::NotARepo => Err("Not a Git worktree".into()),
    }
}

fn switch_branch(base_dir: &str, branch: &str) -> Result<(), String> {
    let root = selected_root(base_dir)?;
    if branch.starts_with('-') {
        return Err("Expected a local branch name".into());
    }
    checked_git(
        &root,
        &["show-ref", "--verify", &format!("refs/heads/{branch}")],
    )?;
    checked_git(
        &root,
        &[
            "switch",
            "--no-guess",
            "--no-overwrite-ignore",
            "--no-recurse-submodules",
            "--",
            branch,
        ],
    )?;
    Ok(())
}

#[tauri::command]
pub async fn git_switch_branch(base_dir: String, branch: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || switch_branch(&base_dir, &branch))
        .await
        .map_err(|error| error.to_string())?
}

fn validate_root(base_dir: &str, actual: &str) -> Result<PathBuf, String> {
    let root = Path::new(base_dir);
    if !root.is_absolute() || !root.join(".git").exists() {
        return Err("Expected an absolute Git worktree root".into());
    }
    let canonical = root.canonicalize().map_err(|e| e.to_string())?;
    if canonical
        != Path::new(actual)
            .canonicalize()
            .map_err(|e| e.to_string())?
    {
        return Err("Git worktree root changed".into());
    }
    Ok(crate::launch::strip_unc(canonical))
}

fn validate_relative(path: &str) -> Result<(), String> {
    if path.is_empty()
        || !Path::new(path)
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
    {
        return Err("Expected a worktree-relative file path".into());
    }
    Ok(())
}

fn stage_file(base_dir: &str, path: &str, staged: bool) -> Result<(), String> {
    validate_relative(path)?;
    let root = selected_root(base_dir)?;
    // Even literal pathspecs can select whole directories. Recheck the exact
    // status record before writing, including for files that have disappeared.
    let files = status_files(&root, Some(path))?;
    if files.iter().any(|file| file.path != path)
        || !files.iter().any(|file| {
            if staged {
                file.unstaged.is_some()
            } else {
                file.staged.is_some()
            }
        })
    {
        return Err("File status changed. Refresh and try again.".into());
    }
    if staged {
        checked_git(&root, &["add", "--", path])?;
    } else {
        // Path-limited reset leaves the file on disk, even before the first commit.
        checked_git(&root, &["reset", "--quiet", "--", path])?;
    }
    Ok(())
}

#[tauri::command]
pub async fn git_stage_file(base_dir: String, path: String, staged: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || stage_file(&base_dir, &path, staged))
        .await
        .map_err(|error| error.to_string())?
}

fn commit_staged(
    base_dir: &str,
    message: &str,
    expected_branch: Option<&str>,
    expected_detached_head: Option<&str>,
) -> Result<(), String> {
    if message.trim().is_empty() {
        return Err("A commit message is required".into());
    }
    let root = selected_root(base_dir)?;
    if let Some(expected) = expected_detached_head {
        // Resolve both the object ID and the ref in one invocation. A branch
        // checked out at exactly the same commit must still fail this guard.
        let head = checked_git(
            &root,
            &["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"],
        )?;
        if expected_branch.is_some()
            || !std::str::from_utf8(&head)
                .map_err(|e| e.to_string())?
                .lines()
                .eq([expected, "HEAD"])
        {
            return Err("Detached HEAD changed. Refresh and try again.".into());
        }
    } else {
        // symbolic-ref also works on an unborn local branch.
        let head = checked_git(&root, &["symbolic-ref", "HEAD"])?;
        let branch = std::str::from_utf8(&head)
            .map_err(|e| e.to_string())?
            .trim_end()
            .strip_prefix("refs/heads/")
            .ok_or("Expected a local branch")?;
        if expected_branch.is_some_and(|expected| expected != branch) {
            return Err("Git branch changed. Refresh and try again.".into());
        }
    }
    checked_git(&root, &["commit", "-m", message])?;
    Ok(())
}

#[tauri::command]
pub async fn git_commit_staged(
    base_dir: String,
    message: String,
    expected_branch: Option<String>,
    expected_detached_head: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        commit_staged(
            &base_dir,
            &message,
            expected_branch.as_deref(),
            expected_detached_head.as_deref(),
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiff {
    /// "ok" | "unchanged" | "untracked" | "missing" | "not_a_repo" | "no_git".
    /// Expected outcomes are statuses, not Err, so the UI can localize them.
    status: String,
    /// Repo-relative path when known, else the input path (for display).
    path: String,
    repo_root: Option<String>,
    /// Unified diff; empty for every status except ok/untracked.
    patch: String,
    truncated: bool,
}

impl GitDiff {
    fn status(status: &str, path: String) -> Self {
        Self {
            status: status.into(),
            path,
            repo_root: None,
            patch: String::new(),
            truncated: false,
        }
    }
}

/// Expand a leading `~` against the given home directory.
fn expand_tilde(path: &str, home: Option<&str>) -> PathBuf {
    if path == "~" {
        return home.map_or_else(|| PathBuf::from(path), PathBuf::from);
    }
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(h) = home {
            return Path::new(h).join(rest);
        }
    }
    // `~name` (another user's home) is left alone: resolving it needs passwd
    // lookups and it never appears in agent output.
    PathBuf::from(path)
}

/// Path relative to the repo root, with separators normalized to `/`.
/// None when the file lies outside the repository.
fn to_repo_relative(root: &Path, abs: &Path) -> Option<String> {
    let rel = abs.strip_prefix(root).ok()?;
    let path = rel.to_string_lossy();
    #[cfg(windows)]
    let path = path.replace('\\', "/");
    Some(path.into())
}

fn git_output_path(output: &str) -> &str {
    let path = output.strip_suffix('\n').unwrap_or(output);
    #[cfg(windows)]
    let path = path.strip_suffix('\r').unwrap_or(path);
    path
}

/// Cut a patch at the last newline before `cap`, reporting whether it was cut.
fn truncate_at_line(text: &str, cap: usize) -> (String, bool) {
    if text.len() <= cap {
        return (text.to_string(), false);
    }
    let mut end = cap;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let head = &text[..end];
    // Fall back to the hard cut when a single line is longer than the cap —
    // do not scan forever looking for a newline that is not there.
    let cut = head.rfind('\n').map_or(end, |i| i + 1);
    (text[..cut].to_string(), true)
}

/// Build a unified diff for a file git does not track yet, so the frontend
/// has exactly one parser path. `git add -N` would work but writes to the index.
fn synth_untracked_patch(rel: &str, bytes: &[u8], complete: bool) -> String {
    let sniff = &bytes[..bytes.len().min(BINARY_SNIFF)];
    if sniff.contains(&0) {
        return format!("Binary files /dev/null and b/{rel} differ\n");
    }
    let text = String::from_utf8_lossy(bytes);
    if text.is_empty() {
        return format!("--- /dev/null\n+++ b/{rel}\n");
    }
    // A trailing newline terminates the last line rather than starting a new one.
    let body = text.strip_suffix('\n').unwrap_or(&text);
    let lines: Vec<&str> = body.split('\n').collect();
    let mut out = format!(
        "--- /dev/null\n+++ b/{rel}\n@@ -0,0 +1,{} @@\n",
        lines.len()
    );
    for line in &lines {
        out.push('+');
        out.push_str(line);
        out.push('\n');
    }
    if complete && !text.ends_with('\n') {
        out.push_str("\\ No newline at end of file\n");
    }
    out
}

/// Bound the source before decoding or expanding it into a patch. Read one
/// extra byte to distinguish an exact fit from a truncated file, even if the
/// file grows while it is being read.
fn read_untracked_patch(rel: &str, reader: impl Read) -> std::io::Result<(String, bool)> {
    let mut bytes = Vec::new();
    reader
        .take((PATCH_CAP + 1) as u64)
        .read_to_end(&mut bytes)?;
    let source_cut = bytes.len() > PATCH_CAP;
    // Sniff before dropping a partial final line: that line may contain the
    // NUL which identifies a binary file.
    if bytes[..bytes.len().min(BINARY_SNIFF)].contains(&0) {
        let (patch, patch_cut) =
            truncate_at_line(&synth_untracked_patch(rel, &bytes, !source_cut), PATCH_CAP);
        return Ok((patch, source_cut || patch_cut));
    }
    if source_cut {
        bytes.truncate(PATCH_CAP);
        // Prefer complete lines; keep a bounded prefix for a single long line.
        if let Some(end) = bytes.iter().rposition(|b| *b == b'\n') {
            bytes.truncate(end + 1);
        } else if let Err(error) = std::str::from_utf8(&bytes) {
            if error.error_len().is_none() {
                bytes.truncate(error.valid_up_to());
            }
        }
    }
    let (patch, patch_cut) =
        truncate_at_line(&synth_untracked_patch(rel, &bytes, !source_cut), PATCH_CAP);
    Ok((patch, source_cut || patch_cut))
}

/// A `git` invocation with the ambient environment neutralized.
/// Every path is a separate argv element after `--`; nothing is ever
/// interpolated into a shell string (same discipline as notify.rs's osascript).
fn git(dir: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        .arg("-c")
        .arg("core.quotepath=false") // keep non-ASCII paths readable
        .arg("-c")
        .arg("core.fsmonitor=false")
        .arg("--no-optional-locks")
        .arg("--literal-pathspecs")
        .stdin(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        // A stray variable inherited from Helm's own launch environment could
        // otherwise point git at an entirely different repository.
        .env_remove("GIT_DIR")
        .env_remove("GIT_COMMON_DIR")
        .env_remove("GIT_OBJECT_DIRECTORY")
        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE");
    cmd
}

/// Run `git diff`, reading at most `PATCH_CAP` bytes of stdout.
/// stderr goes to null on purpose: a capped read of stdout while stderr fills
/// its own pipe is the classic deadlock.
fn run_diff_capped(dir: &Path, args: &[&str], rel: &str) -> std::io::Result<(String, bool, bool)> {
    let mut child = git(dir)
        .args(args)
        .arg("--")
        .arg(rel)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;

    let mut buf = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        // cap + 1 so we can tell "exactly at the cap" from "there was more".
        stdout.take((PATCH_CAP + 1) as u64).read_to_end(&mut buf)?;
    }
    // Stop git early when it has more to say than we will show.
    let over = buf.len() > PATCH_CAP;
    if over {
        let _ = child.kill();
    }
    let ok = child.wait()?.success();
    let text = String::from_utf8_lossy(&buf).into_owned();
    let (patch, truncated) = truncate_at_line(&text, PATCH_CAP);
    // A killed child reports failure; that is a truncation, not an error.
    Ok((patch, truncated || over, ok || over))
}

/// Absolute path for the entry, expanding `~` and joining a relative path
/// onto `base_dir`.
fn resolve_abs(base_dir: Option<&str>, path: &str) -> Option<PathBuf> {
    let home = crate::pty::dirs_home();
    let expanded = expand_tilde(path, home.as_deref());
    let abs = if expanded.is_absolute() {
        expanded
    } else {
        Path::new(&expand_tilde(base_dir?, home.as_deref())).join(expanded)
    };
    // Canonicalize when it exists, so a symlinked worktree anchors the real
    // repository; a deleted file keeps its literal path.
    //
    // strip_unc is not cosmetic here: on Windows canonicalize returns the
    // verbatim `\\?\C:\...` form, while `git rev-parse --show-toplevel` returns
    // a plain `C:/...`. to_repo_relative's strip_prefix compares the two, so
    // leaving the prefix on makes *every* lookup report not_a_repo.
    let anchor = existing_ancestor(&abs);
    let normalized = anchor
        .as_deref()
        .and_then(|dir| Some(dir.canonicalize().ok()?.join(abs.strip_prefix(dir).ok()?)))
        .unwrap_or(abs);
    Some(crate::launch::strip_unc(normalized))
}

/// First existing ancestor of `path` — the directory to anchor git at when the
/// file itself (or its whole directory) has been deleted.
fn existing_ancestor(path: &Path) -> Option<PathBuf> {
    let mut cur = path.parent()?;
    loop {
        if cur.is_dir() {
            return Some(cur.to_path_buf());
        }
        cur = cur.parent()?;
    }
}

#[derive(Clone, Copy, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DiffScope {
    Staged,
    Unstaged,
}

#[tauri::command]
pub async fn git_diff_file(
    base_dir: Option<String>,
    path: String,
    scope: Option<DiffScope>,
) -> Result<GitDiff, String> {
    tauri::async_runtime::spawn_blocking(move || read_diff(base_dir.as_deref(), path, scope))
        .await
        .map_err(|error| error.to_string())?
}

fn read_diff(
    base_dir: Option<&str>,
    path: String,
    scope: Option<DiffScope>,
) -> Result<GitDiff, String> {
    let (root, rel) = if scope.is_some() {
        // The viewer prefixes repository paths with "./" so a literal "~"
        // directory cannot trigger home expansion in the original viewer.
        let path = path.strip_prefix("./").unwrap_or(&path);
        validate_relative(path)?;
        (
            selected_root(base_dir.ok_or("Missing Git worktree root")?)?,
            path.to_owned(),
        )
    } else {
        let Some(abs) = resolve_abs(base_dir, &path) else {
            return Ok(GitDiff::status("missing", path));
        };
        let Some(anchor) = existing_ancestor(&abs) else {
            return Ok(GitDiff::status("missing", path));
        };

        let root_out = match git(&anchor).args(["rev-parse", "--show-toplevel"]).output() {
            Ok(o) => o,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(GitDiff::status("no_git", path));
            }
            Err(e) => return Err(format!("git failed: {e}")),
        };
        if !root_out.status.success() {
            return Ok(GitDiff::status("not_a_repo", path));
        }
        // Canonicalize git's answer too, so both sides of the strip_prefix below
        // are in the same spelling: `abs` went through canonicalize, and a
        // symlinked or 8.3-shortened checkout would otherwise disagree with it.
        let raw_root = PathBuf::from(git_output_path(&String::from_utf8_lossy(&root_out.stdout)));
        let root = crate::launch::strip_unc(raw_root.canonicalize().unwrap_or(raw_root));
        let Some(rel) = to_repo_relative(&root, &abs) else {
            return Ok(GitDiff::status("not_a_repo", path));
        };
        (root, rel)
    };
    let abs = root.join(&rel);
    let root_str = root.to_string_lossy().into_owned();

    let mut diff_args = vec![
        "diff",
        "--no-color",
        // Without these, a repo-local diff.external or a .gitattributes
        // textconv filter would execute arbitrary programs from the target
        // repository just because we wanted to look at a diff.
        "--no-ext-diff",
        "--no-textconv",
        "--find-renames",
        "--unified=3",
    ];
    match scope {
        Some(DiffScope::Staged) => diff_args.push("--cached"),
        Some(DiffScope::Unstaged) => {}
        None => diff_args.push("HEAD"),
    }
    let (mut patch, mut truncated, ok) =
        run_diff_capped(&root, &diff_args, &rel).map_err(|e| format!("git diff failed: {e}"))?;
    if !ok {
        if scope.is_some() {
            return Err("git diff failed".into());
        }
        // Preserve the combined viewer's fallback for a repository without HEAD.
        diff_args.pop();
        diff_args.push("--cached");
        (patch, truncated, _) = run_diff_capped(&root, &diff_args, &rel)
            .map_err(|e| format!("git diff failed: {e}"))?;
    }

    if !patch.is_empty() {
        return Ok(GitDiff {
            status: "ok".into(),
            path: rel,
            repo_root: Some(root_str),
            patch,
            truncated,
        });
    }

    // Empty patch: either untracked, unchanged, or gone.
    if scope != Some(DiffScope::Staged)
        && status_files(&root, Some(&rel))?
            .iter()
            .any(|file| file.path == rel && file.unstaged == Some("untracked"))
    {
        let metadata = std::fs::symlink_metadata(&abs).map_err(|e| format!("stat failed: {e}"))?;
        let read_error = |error| format!("read file failed: {error}");
        let (capped, cut) = if metadata.is_symlink() {
            let link = std::fs::read_link(&abs).map_err(read_error)?;
            read_untracked_patch(&rel, link.to_string_lossy().as_bytes()).map_err(read_error)?
        } else if metadata.is_file() {
            let file = std::fs::File::open(&abs).map_err(read_error)?;
            read_untracked_patch(&rel, file).map_err(read_error)?
        } else {
            return Ok(GitDiff::status("missing", rel));
        };
        return Ok(GitDiff {
            status: "untracked".into(),
            path: rel,
            repo_root: Some(root_str),
            patch: capped,
            truncated: cut,
        });
    }

    let status = if abs.exists() { "unchanged" } else { "missing" };
    Ok(GitDiff {
        status: status.into(),
        path: rel,
        repo_root: Some(root_str),
        patch: String::new(),
        truncated: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worktree_fields_preserve_spaces_and_newlines() {
        let trees = parse_worktrees(b"worktree /main\0bare\0\0worktree /a b\nc\0HEAD abc\0detached\0locked reason\0\0worktree /gone\0branch refs/heads/topic/a\0prunable missing\0\0").unwrap();
        assert!(trees[0].is_main && trees[0].bare);
        assert_eq!(trees[1].path, "/a b\nc");
        assert_eq!(trees[1].head.as_deref(), Some("abc"));
        assert!(trees[1].detached && trees[1].locked && !trees[1].is_main);
        assert_eq!(trees[2].branch.as_deref(), Some("topic/a"));
        assert!(trees[2].prunable);
    }

    struct TestRepo(PathBuf);

    impl Drop for TestRepo {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).ok();
        }
    }

    impl TestRepo {
        fn init(name: &str, branch: &str) -> Option<Self> {
            let dir = std::env::temp_dir().join(format!("helm-git-{name}-{}", std::process::id()));
            std::fs::create_dir(&dir).unwrap();
            let repo = Self(dir);
            let setup = git(&repo.0)
                .args(["init", "--quiet", "-b", branch])
                .status();
            if matches!(&setup, Err(e) if e.kind() == std::io::ErrorKind::NotFound) {
                return None;
            }
            assert!(setup.unwrap().success());
            for (key, value) in [
                ("user.name", "Helm Test"),
                ("user.email", "test@example.invalid"),
                ("commit.gpgSign", "false"),
                ("core.hooksPath", "no-test-hooks"),
                // Windows runners set core.autocrlf=true globally; checkouts would
                // then write CRLF and byte-exact content assertions would fail.
                ("core.autocrlf", "false"),
            ] {
                checked_git(&repo.0, &["config", key, value]).unwrap();
            }
            Some(repo)
        }
    }

    #[test]
    fn unborn_branch_supports_literal_stage_unstage_and_recreated_deletion() {
        let Some(repo) = TestRepo::init("unborn", "topic") else {
            return;
        };
        let dir = &repo.0;
        let root = dir.to_str().unwrap();
        let GitResult::Ok(list) = read_worktrees(root).unwrap() else {
            panic!()
        };
        assert!(list.primary_branch.is_none());
        #[cfg(unix)]
        let file = ":(glob)*\n[1]";
        #[cfg(windows)]
        let file = "-file[1]";
        std::fs::write(dir.join(file), "one\n").unwrap();
        std::fs::create_dir(dir.join("folder")).unwrap();
        std::fs::write(dir.join("folder/other"), "other\n").unwrap();
        for invalid in ["", ".", "..", "folder", "../other", root] {
            assert!(stage_file(root, invalid, true).is_err());
        }
        stage_file(root, file, true).unwrap();
        let diff = |scope| read_diff(Some(root), format!("./{file}"), Some(scope)).unwrap();
        assert!(diff(DiffScope::Staged).patch.contains("+one"));
        assert_eq!(diff(DiffScope::Unstaged).status, "unchanged");
        stage_file(root, file, false).unwrap();
        assert_eq!(diff(DiffScope::Staged).status, "unchanged");
        assert_eq!(diff(DiffScope::Unstaged).status, "untracked");
        stage_file(root, file, true).unwrap();
        assert!(commit_staged(root, "  ", Some("topic"), None).is_err());
        assert!(commit_staged(root, "stale", Some("other"), None).is_err());
        commit_staged(root, "initial", Some("topic"), None).unwrap();
        assert_eq!(status_files(dir, None).unwrap()[0].path, "folder/other");
        std::fs::remove_file(dir.join(file)).unwrap();
        stage_file(root, file, true).unwrap();
        std::fs::write(dir.join(file), "two\n").unwrap();
        let files = status_files(dir, Some(file)).unwrap();
        assert!(files.iter().any(|f| f.staged == Some("deleted")));
        assert!(files.iter().any(|f| f.unstaged == Some("untracked")));
        assert!(diff(DiffScope::Staged).patch.contains("-one"));
        assert!(diff(DiffScope::Unstaged).patch.contains("+two"));
    }

    #[test]
    fn linked_worktree_commits_only_its_index_and_preserves_unstaged_edits() {
        let Some(repo) = TestRepo::init("linked", "main") else {
            return;
        };
        let dir = &repo.0;
        let root = dir.to_str().unwrap();
        let file = "file.txt";
        std::fs::write(dir.join(file), "base\n").unwrap();
        stage_file(root, file, true).unwrap();
        commit_staged(root, "initial", Some("main"), None).unwrap();
        checked_git(dir, &["worktree", "add", "-b", "topic", "linked tree"]).unwrap();
        let linked = dir.join("linked tree");
        let selected = linked.to_str().unwrap();
        let GitResult::Ok(list) = read_worktrees(selected).unwrap() else {
            panic!()
        };
        assert_eq!(list.primary_branch.as_deref(), Some("main"));
        assert_eq!(list.worktrees.len(), 2);
        assert_eq!(list.worktrees[1].path, list.current_root);
        assert_eq!(list.worktrees[1].branch.as_deref(), Some("topic"));
        checked_git(
            dir,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/trunk",
            ],
        )
        .unwrap();
        assert_eq!(
            primary_branch(dir, &list.worktrees, &list.branches).as_deref(),
            Some("trunk")
        );
        std::fs::write(dir.join(file), "main change\n").unwrap();
        stage_file(root, file, true).unwrap();
        std::fs::write(linked.join(file), "index\n").unwrap();
        stage_file(selected, file, true).unwrap();
        std::fs::write(linked.join(file), "disk\n").unwrap();
        let status = serde_json::to_value(read_git_changes(selected, true).unwrap()).unwrap();
        assert_eq!(status["status"], "ok");
        assert_eq!(status["repoRoot"], list.current_root);
        assert_eq!(status["files"][0]["staged"], "modified");
        assert_eq!(status["files"][0]["unstaged"], "modified");
        let patch = |scope| read_diff(Some(selected), file.into(), scope).unwrap().patch;
        assert!(patch(Some(DiffScope::Staged)).contains("-base\n+index"));
        assert!(patch(Some(DiffScope::Unstaged)).contains("-index\n+disk"));
        assert!(patch(None).contains("-base\n+disk"));
        commit_staged(selected, "partial", Some("topic"), None).unwrap();
        assert_eq!(
            checked_git(&linked, &["show", "HEAD:file.txt"]).unwrap(),
            b"index\n"
        );
        assert_eq!(std::fs::read(linked.join(file)).unwrap(), b"disk\n");
        assert_eq!(
            checked_git(dir, &["show", "HEAD:file.txt"]).unwrap(),
            b"base\n"
        );
        assert_eq!(
            checked_git(dir, &["show", ":file.txt"]).unwrap(),
            b"main change\n"
        );
        stage_file(selected, file, true).unwrap();
        let branches = || checked_git(dir, &["show-ref", "--heads"]).unwrap();
        let before = branches();
        let head =
            String::from_utf8(checked_git(&linked, &["rev-parse", "HEAD"]).unwrap()).unwrap();
        let expected = Some(head.trim());
        assert!(commit_staged(selected, "still on branch", None, expected).is_err());
        checked_git(&linked, &["switch", "--detach"]).unwrap();
        assert!(commit_staged(selected, "detached", None, None).is_err());
        assert!(commit_staged(selected, "stale", None, Some("deadbeef")).is_err());
        assert!(commit_staged(selected, "branch", Some("topic"), None).is_err());
        commit_staged(selected, "detached", None, expected).unwrap();
        assert_eq!(branches(), before);
        assert_eq!(
            checked_git(&linked, &["show", "HEAD:file.txt"]).unwrap(),
            b"disk\n"
        );
    }

    #[test]
    fn switches_local_branches_in_the_selected_worktree_and_protects_local_files() {
        let Some(repo) = TestRepo::init("switch", "main") else {
            return;
        };
        let dir = &repo.0;
        let root = dir.to_str().unwrap();
        let file = "file.txt";
        let ignored = "local.env";
        std::fs::write(dir.join(file), "base\n").unwrap();
        std::fs::write(dir.join(".gitignore"), "local.env\n").unwrap();
        checked_git(dir, &["add", "--", file, ".gitignore"]).unwrap();
        commit_staged(root, "initial", Some("main"), None).unwrap();
        checked_git(dir, &["worktree", "add", "-b", "topic", "linked tree"]).unwrap();
        checked_git(dir, &["switch", "-c", "target"]).unwrap();
        std::fs::write(dir.join(file), "target\n").unwrap();
        std::fs::write(dir.join(ignored), "tracked on target\n").unwrap();
        checked_git(dir, &["add", "-f", "--", file, ignored]).unwrap();
        commit_staged(root, "target changes", Some("target"), None).unwrap();
        switch_branch(root, "main").unwrap();
        checked_git(dir, &["tag", "test-tag"]).unwrap();

        let linked = dir.join("linked tree");
        let selected = linked.to_str().unwrap();
        let branch = || checked_git(&linked, &["symbolic-ref", "--short", "HEAD"]).unwrap();
        let GitResult::Ok(list) = read_worktrees(selected).unwrap() else {
            panic!()
        };
        assert_eq!(list.branches, ["main", "target", "topic"]);
        assert!(switch_branch(selected, "test-tag").is_err());
        assert!(switch_branch(selected, "main").is_err());
        assert_eq!(branch(), b"topic\n");

        std::fs::write(linked.join(file), "local edit\n").unwrap();
        assert!(switch_branch(selected, "target").is_err());
        assert_eq!(std::fs::read(linked.join(file)).unwrap(), b"local edit\n");
        std::fs::write(linked.join(file), "base\n").unwrap();

        std::fs::write(linked.join(ignored), "local settings\n").unwrap();
        assert!(switch_branch(selected, "target").is_err());
        assert_eq!(
            std::fs::read(linked.join(ignored)).unwrap(),
            b"local settings\n"
        );
        assert_eq!(branch(), b"topic\n");
        std::fs::remove_file(linked.join(ignored)).unwrap();

        switch_branch(selected, "target").unwrap();
        assert_eq!(branch(), b"target\n");
        assert_eq!(std::fs::read(linked.join(file)).unwrap(), b"target\n");
        assert_eq!(std::fs::read(dir.join(file)).unwrap(), b"base\n");
    }

    #[test]
    fn changed_files_keep_literal_paths_and_include_index_and_worktree_edits() {
        let rows = b"A  staged\0 M with spaces\0 D removed\0?? src/[new]...\nfile\0UU conflict\0";
        let files = parse_changed_files(rows).unwrap();
        let actual: Vec<_> = files.iter().map(|f| (f.op, f.path.as_str())).collect();
        assert_eq!(
            actual,
            [
                ("added", "staged"),
                ("modified", "with spaces"),
                ("deleted", "removed"),
                ("untracked", "src/[new]...\nfile"),
                ("conflicted", "conflict"),
            ]
        );
        assert!(parse_changed_files(b"").unwrap().is_empty());
    }

    #[test]
    fn changed_files_read_the_worktree_from_a_nested_directory() {
        let dir = std::env::temp_dir().join(format!("helm-git-status-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let setup = git(&dir).args(["init", "--quiet"]).status();
        if matches!(&setup, Err(error) if error.kind() == std::io::ErrorKind::NotFound) {
            std::fs::remove_dir_all(&dir).unwrap();
            return;
        }
        assert!(setup.unwrap().success());
        std::fs::write(dir.join("src/staged.txt"), "staged\n").unwrap();
        assert!(git(&dir)
            .args(["add", "--", "src/staged.txt"])
            .status()
            .unwrap()
            .success());
        std::fs::write(dir.join("src/[new] file.txt"), "new\n").unwrap();

        let nested = dir.join("src");
        assert!(read_git_changes(&nested.to_string_lossy(), true).is_err());
        let result = read_git_changes(&nested.to_string_lossy(), false).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        let GitResult::Ok(GitChanges { repo_root, files }) = result else {
            panic!("expected Git changes from a nested directory");
        };
        assert_eq!(Path::new(&repo_root).file_name(), dir.file_name());
        assert_eq!(files.len(), 2);
        assert_eq!(
            (files[0].op, files[0].path.as_str()),
            ("added", "src/staged.txt")
        );
        assert_eq!(
            (files[1].op, files[1].path.as_str()),
            ("untracked", "src/[new] file.txt")
        );
    }

    #[test]
    fn truncate_returns_short_input_untouched() {
        let (out, cut) = truncate_at_line("a\nb\n", 100);
        assert_eq!(out, "a\nb\n");
        assert!(!cut);
    }

    #[test]
    fn truncate_cuts_at_a_line_boundary() {
        let (out, cut) = truncate_at_line("aaa\nbbb\nccc\n", 5);
        assert_eq!(out, "aaa\n");
        assert!(cut);
    }

    #[test]
    fn truncate_handles_a_single_overlong_line() {
        let (out, cut) = truncate_at_line("aaaaaaaaaa", 4);
        assert_eq!(out, "aaaa");
        assert!(cut);
    }

    #[test]
    fn truncate_does_not_split_a_utf8_char() {
        // 測試 is 2 chars x 3 bytes; cap 4 lands mid-character.
        let (out, cut) = truncate_at_line("測試", 4);
        assert_eq!(out, "測");
        assert!(cut);
    }

    #[test]
    fn expand_tilde_forms() {
        assert_eq!(expand_tilde("~", Some("/home/u")), PathBuf::from("/home/u"));
        assert_eq!(
            expand_tilde("~/a/b", Some("/home/u")),
            PathBuf::from("/home/u/a/b")
        );
        assert_eq!(
            expand_tilde("~other/a", Some("/home/u")),
            PathBuf::from("~other/a")
        );
        assert_eq!(expand_tilde("~/a", None), PathBuf::from("~/a"));
        assert_eq!(
            expand_tilde("/abs/a", Some("/home/u")),
            PathBuf::from("/abs/a")
        );
    }

    #[test]
    fn repo_relative_normalizes_and_rejects_outsiders() {
        let root = Path::new("/repo");
        assert_eq!(
            to_repo_relative(root, Path::new("/repo/src/a.ts")).as_deref(),
            Some("src/a.ts")
        );
        assert_eq!(to_repo_relative(root, Path::new("/elsewhere/a.ts")), None);
    }

    #[test]
    fn synth_untracked_counts_lines() {
        let patch = synth_untracked_patch("a.txt", b"one\ntwo\n", true);
        assert!(patch.starts_with("--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1,2 @@\n"));
        assert!(patch.ends_with("+one\n+two\n"));
    }

    #[test]
    fn synth_untracked_marks_a_missing_final_newline() {
        let patch = synth_untracked_patch("a.txt", b"one", true);
        assert!(patch.contains("@@ -0,0 +1,1 @@"));
        assert!(patch.ends_with("\\ No newline at end of file\n"));
    }

    #[test]
    fn synth_untracked_handles_empty_and_binary() {
        assert_eq!(
            synth_untracked_patch("a.txt", b"", true),
            "--- /dev/null\n+++ b/a.txt\n"
        );
        let patch = synth_untracked_patch("a.png", b"\x89PNG\x00\x01", true);
        assert_eq!(patch, "Binary files /dev/null and b/a.png differ\n");
    }

    #[test]
    fn untracked_reads_only_a_bounded_prefix() {
        let mut reader = std::io::Cursor::new(vec![b'x'; PATCH_CAP * 4]);
        let (patch, cut) = read_untracked_patch("large.log", &mut reader).unwrap();
        assert_eq!(reader.position(), (PATCH_CAP + 1) as u64);
        assert!(cut);
        assert!(patch.len() <= PATCH_CAP);
        // The source continues: do not claim it lacks a final newline.
        assert!(!patch.contains("No newline at end of file"));
    }

    #[test]
    fn untracked_exact_source_limit_is_not_itself_truncation() {
        let bytes = vec![0; PATCH_CAP]; // A short binary patch isolates the source-read limit.
        let (patch, cut) = read_untracked_patch("asset.bin", bytes.as_slice()).unwrap();
        assert!(!cut);
        assert!(patch.starts_with("Binary files"));
    }

    #[test]
    fn untracked_binary_sniff_precedes_partial_line_truncation() {
        let mut bytes = vec![b'x'; PATCH_CAP + 2];
        bytes[0] = b'\n';
        bytes[10] = 0;
        let (patch, cut) = read_untracked_patch("asset.bin", bytes.as_slice()).unwrap();
        assert!(cut);
        assert!(patch.starts_with("Binary files"));
    }

    #[test]
    fn untracked_truncation_keeps_complete_lines() {
        let bytes = [b"first\n".as_slice(), &vec![b'x'; PATCH_CAP]].concat();
        let (patch, cut) = read_untracked_patch("large.log", bytes.as_slice()).unwrap();
        assert!(cut);
        assert!(patch.contains("@@ -0,0 +1,1 @@\n+first\n"));
        assert!(!patch.contains("No newline at end of file"));
    }

    #[test]
    fn untracked_patch_expansion_is_also_capped() {
        let bytes = b"\n".repeat(PATCH_CAP);
        let (patch, cut) = read_untracked_patch("lines.txt", bytes.as_slice()).unwrap();
        assert!(cut);
        assert!(patch.len() <= PATCH_CAP);
    }

    #[test]
    fn untracked_read_errors_are_not_empty_diffs() {
        struct BrokenReader;
        impl Read for BrokenReader {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::Error::other("read failed"))
            }
        }
        assert!(read_untracked_patch("bad.txt", BrokenReader).is_err());
    }

    // Regression: the pure test above hand-writes both paths, so it never sees
    // what canonicalize actually produces. On Windows that is `\\?\C:\...`,
    // which strip_prefix could not match against git's plain `C:/...` — every
    // single diff came back not_a_repo. Goes through the real filesystem on
    // purpose; that round trip is the thing that was broken.
    #[test]
    fn resolve_abs_output_is_comparable_to_a_plain_root() {
        let dir = std::env::temp_dir().join(format!("helm-git-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let file = dir.join("sub").join("a.txt");
        std::fs::write(&file, b"x\n").unwrap();

        let abs = resolve_abs(Some(&dir.to_string_lossy()), "sub/a.txt").unwrap();
        assert!(
            !abs.to_string_lossy().starts_with(r"\\?\"),
            "verbatim prefix must be stripped, got {abs:?}"
        );

        // The plain (uncanonicalized) root stands in for `git rev-parse` output.
        let root = dir.canonicalize().unwrap();
        let root = crate::launch::strip_unc(root);
        assert_eq!(
            to_repo_relative(&root, &abs).as_deref(),
            Some("sub/a.txt"),
            "root {root:?} vs abs {abs:?}"
        );

        std::fs::remove_dir_all(&dir).ok();
    }
}
