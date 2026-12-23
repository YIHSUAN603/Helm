// Repository discovery and diffs are read-only. Explicit stage, commit, and
// branch switch requests require the selected worktree root.
// Unscoped diffs for agent activity still anchor on the file's own directory.
// Shelling out to `git` rather than linking git2/gix keeps the release binary
// small, which [profile.release] in Cargo.toml explicitly optimizes for.
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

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
    /// Push state of the checked-out branch; only for an explicit worktree.
    #[serde(skip_serializing_if = "Option::is_none")]
    sync: Option<GitSync>,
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
            sync: if require_root {
                read_sync(Path::new(root))
            } else {
                None
            },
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
    remote_branches: Vec<String>,
    has_remotes: bool,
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

fn remote_branches(root: &Path) -> Result<Vec<String>, String> {
    let output = checked_git(
        root,
        &[
            "for-each-ref",
            "--sort=refname",
            "--format=%(refname:strip=2)%09%(symref)",
            "refs/remotes/",
        ],
    )?;
    Ok(output
        .split(|&byte| byte == b'\n')
        .filter_map(|line| std::str::from_utf8(line).ok()?.strip_suffix('\t'))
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
            remote_branches: remote_branches(root)?,
            has_remotes: !checked_git(root, &["remote"])?.is_empty(),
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
pub(crate) fn selected_root(base_dir: &str) -> Result<PathBuf, String> {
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

fn track_branch(base_dir: &str, branch: &str) -> Result<String, String> {
    let root = selected_root(base_dir)?;
    if !remote_branches(&root)?.iter().any(|name| name == branch) {
        return Err("Expected a remote-tracking branch. Refresh and try again.".into());
    }
    let remotes = checked_git(&root, &["remote"])?;
    let remote = std::str::from_utf8(&remotes)
        .map_err(|error| error.to_string())?
        .lines()
        .filter(|remote| {
            branch
                .strip_prefix(remote)
                .is_some_and(|rest| rest.starts_with('/'))
        })
        .max_by_key(|remote| remote.len())
        .ok_or("The selected branch has no configured remote. Refresh and try again.")?;
    let local = &branch[remote.len() + 1..];
    checked_git(
        &root,
        &[
            "branch",
            "--track",
            "--no-recurse-submodules",
            "--",
            local,
            &format!("refs/remotes/{branch}"),
        ],
    )?;
    Ok(local.to_owned())
}

#[tauri::command]
pub async fn git_switch_branch(base_dir: String, branch: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || switch_branch(&base_dir, &branch))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn git_track_branch(base_dir: String, branch: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || track_branch(&base_dir, &branch))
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

pub(crate) fn validate_relative(path: &str) -> Result<(), String> {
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

/// Upper bound for a network push. A credential prompt cannot be answered
/// (stdin is null, GIT_TERMINAL_PROMPT=0), but ssh may still wait on a
/// controlling terminal when Helm itself was started from one.
const REMOTE_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitSync {
    /// Remote the push button would use; None when nothing can be pushed to.
    #[serde(skip_serializing_if = "Option::is_none")]
    remote: Option<String>,
    /// Display name of the destination, e.g. `origin/main`.
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<String>,
    /// The branch has an upstream that resolves to a remote-tracking ref.
    tracking: bool,
    ahead: u32,
    behind: u32,
}

/// Where `push_branch` sends a branch: (remote, destination ref, set upstream).
/// A configured upstream wins; otherwise `origin`, or the only remote.
fn push_target(root: &Path, branch: &str) -> Result<Option<(String, String, bool)>, String> {
    let config = |key: String| {
        let out = git(root).args(["config", "--get", &key]).output().ok()?;
        let value = String::from_utf8(out.stdout).ok()?;
        let value = value.trim_end();
        (out.status.success() && !value.is_empty()).then(|| value.to_owned())
    };
    if let (Some(remote), Some(merge)) = (
        config(format!("branch.{branch}.remote")),
        config(format!("branch.{branch}.merge")),
    ) {
        // "." tracks a local branch: there is nothing remote to push to.
        if remote != "." {
            return Ok(Some((remote, merge, false)));
        }
    }
    let remotes = checked_git(root, &["remote"])?;
    let remotes: Vec<&str> = std::str::from_utf8(&remotes)
        .map_err(|e| e.to_string())?
        .lines()
        .filter(|line| !line.is_empty())
        .collect();
    let remote = if remotes.contains(&"origin") {
        Some("origin")
    } else if let [only] = remotes[..] {
        Some(only)
    } else {
        None
    };
    Ok(remote.map(|remote| (remote.to_owned(), format!("refs/heads/{branch}"), true)))
}

fn current_branch(root: &Path) -> Option<String> {
    let head = checked_git(root, &["symbolic-ref", "--quiet", "HEAD"]).ok()?;
    std::str::from_utf8(&head)
        .ok()?
        .trim_end()
        .strip_prefix("refs/heads/")
        .map(str::to_owned)
}

fn count(root: &Path, args: &[&str]) -> Option<Vec<u32>> {
    let out = checked_git(root, args).ok()?;
    std::str::from_utf8(&out)
        .ok()?
        .split_whitespace()
        .map(|n| n.parse().ok())
        .collect()
}

/// Ahead/behind for the checked-out branch. None on a detached HEAD; a read
/// failure degrades to zero counts rather than hiding the Git panel.
fn read_sync(root: &Path) -> Option<GitSync> {
    let branch = current_branch(root)?;
    let target = push_target(root, &branch).ok().flatten();
    let upstream = count(
        root,
        &["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
    );
    let (tracking, ahead, behind) = match upstream.as_deref() {
        Some(&[ahead, behind]) => (true, ahead, behind),
        // No usable upstream: count what no remote has seen yet (0 when unborn).
        _ => {
            let ahead = count(root, &["rev-list", "--count", "HEAD", "--not", "--remotes"])
                .and_then(|n| n.first().copied())
                .unwrap_or(0);
            (false, ahead, 0)
        }
    };
    Some(GitSync {
        target: target.as_ref().map(display_target),
        remote: target.map(|(remote, ..)| remote),
        tracking,
        ahead,
        behind,
    })
}

fn display_target((remote, dest, _): &(String, String, bool)) -> String {
    format!(
        "{remote}/{}",
        dest.strip_prefix("refs/heads/").unwrap_or(dest)
    )
}

/// Run git with a deadline, killing it when the deadline passes. Both pipes
/// are drained on their own threads so a chatty remote cannot fill one and
/// stall the child.
fn checked_git_timeout(root: &Path, args: &[&str], timeout: Duration) -> Result<(), String> {
    let mut child = git(root)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("git {} failed: {e}", args[0]))?;
    let drain = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut buf);
            }
            buf
        })
    };
    let stdout = drain(
        child
            .stdout
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    let stderr = drain(
        child
            .stderr
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break Some(status);
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let stdout = stdout.join().unwrap_or_default();
    let stderr = stderr.join().unwrap_or_default();
    match status {
        None => Err(format!("git {} timed out", args[0])),
        Some(status) if status.success() => Ok(()),
        Some(_) => {
            let details = if stderr.is_empty() { &stdout } else { &stderr };
            Err(format!(
                "git {} failed: {}",
                args[0],
                String::from_utf8_lossy(details).trim()
            ))
        }
    }
}

/// Push the checked-out branch, never forcing. Without an upstream the branch
/// is published under its own name and the upstream is set.
fn push_branch(base_dir: &str, expected_branch: &str, timeout: Duration) -> Result<(), String> {
    let root = selected_root(base_dir)?;
    let branch = current_branch(&root).ok_or("Expected a local branch")?;
    if branch != expected_branch {
        return Err("Git branch changed. Refresh and try again.".into());
    }
    let (remote, dest, set_upstream) =
        push_target(&root, &branch)?.ok_or("No remote to push to")?;
    if remote.starts_with('-') {
        return Err("Invalid remote name".into());
    }
    let refspec = format!("refs/heads/{branch}:{dest}");
    let mut args = vec!["push", "--no-recurse-submodules"];
    if set_upstream {
        args.push("--set-upstream");
    }
    args.extend([remote.as_str(), refspec.as_str()]);
    checked_git_timeout(&root, &args, timeout)
}

fn fetch_branches(base_dir: &str, timeout: Duration) -> Result<(), String> {
    let root = selected_root(base_dir)?;
    checked_git_timeout(
        &root,
        &[
            "fetch",
            "--all",
            "--no-prune",
            "--no-prune-tags",
            "--no-tags",
            "--no-recurse-submodules",
        ],
        timeout,
    )
}

#[tauri::command]
pub async fn git_fetch(base_dir: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || fetch_branches(&base_dir, REMOTE_TIMEOUT))
        .await
        .map_err(|error| error.to_string())?
}

/// Fetch and fast-forward the checked-out branch from its upstream. Never
/// merges or rebases: a diverged branch is reported, not resolved, so the
/// panel cannot leave the worktree mid-conflict.
fn pull_branch(base_dir: &str, expected_branch: &str, timeout: Duration) -> Result<(), String> {
    let root = selected_root(base_dir)?;
    let branch = current_branch(&root).ok_or("Expected a local branch")?;
    if branch != expected_branch {
        return Err("Git branch changed. Refresh and try again.".into());
    }
    match push_target(&root, &branch)? {
        Some((_, _, false)) => {}
        _ => return Err("The branch has no upstream to pull from".into()),
    }
    checked_git_timeout(
        &root,
        &[
            "pull",
            "--ff-only",
            "--no-rebase",
            "--no-recurse-submodules",
            "--no-autostash",
        ],
        timeout,
    )
}

#[tauri::command]
pub async fn git_pull(base_dir: String, expected_branch: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        pull_branch(&base_dir, &expected_branch, REMOTE_TIMEOUT)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn git_push(base_dir: String, expected_branch: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        push_branch(&base_dir, &expected_branch, REMOTE_TIMEOUT)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// 大型 repo 的 checkout（含 LFS 之類的 filter）可能要好幾分鐘。
const WORKTREE_TIMEOUT: Duration = Duration::from_secs(300);

/// 絕對化並解析符號連結／短檔名：已存在的最近祖先做 canonicalize，其餘原樣接上。
fn resolve_new_path(path: &Path) -> Option<PathBuf> {
    let anchor = path.ancestors().find(|ancestor| ancestor.exists())?;
    let base = anchor.canonicalize().ok()?;
    let rest = path.strip_prefix(anchor).ok()?;
    Some(crate::launch::strip_unc(if rest.as_os_str().is_empty() {
        base
    } else {
        base.join(rest)
    }))
}

/// 新 worktree 的目標路徑問題；None = 可用（不存在，或是空目錄）。
fn worktree_path_problem(root: &Path, path: &str) -> Result<Option<&'static str>, String> {
    let target = Path::new(path);
    if !target.is_absolute()
        || target
            .components()
            .any(|c| c == std::path::Component::ParentDir)
    {
        return Ok(Some("pathNotAbsolute"));
    }
    let common = checked_git(root, &["rev-parse", "--git-common-dir"])?;
    let common = std::str::from_utf8(&common).map_err(|e| e.to_string())?;
    let common = root.join(git_output_path(common));
    let (Some(resolved), Some(common)) = (resolve_new_path(target), resolve_new_path(&common))
    else {
        return Ok(Some("pathNotAbsolute"));
    };
    let dot_git = resolved
        .components()
        .any(|c| c.as_os_str().eq_ignore_ascii_case(".git"));
    if dot_git || resolved.starts_with(&common) {
        return Ok(Some("pathInGitDir"));
    }
    Ok(match std::fs::symlink_metadata(target) {
        Ok(meta) if meta.is_dir() => {
            let empty = std::fs::read_dir(target)
                .map_err(|e| e.to_string())?
                .next()
                .is_none();
            (!empty).then_some("pathNotEmpty")
        }
        Ok(_) => Some("pathNotEmpty"),
        // 某個上層是檔案時，目錄永遠建不出來。
        Err(_) => target
            .ancestors()
            .skip(1)
            .find(|ancestor| ancestor.exists())
            .filter(|ancestor| !ancestor.is_dir())
            .map(|_| "pathNotEmpty"),
    })
}

fn new_branch_problem(root: &Path, branch: &str) -> Result<Option<&'static str>, String> {
    // `-` 開頭會被當成選項；`--branch` 會把 `@{-1}` 展開，輸出不同即拒絕。
    if branch.is_empty() || branch.starts_with('-') || branch == "HEAD" {
        return Ok(Some("invalidBranch"));
    }
    let checked = git(root)
        .args(["check-ref-format", "--branch", branch])
        .output()
        .map_err(|e| format!("git check-ref-format failed: {e}"))?;
    if !checked.status.success()
        || std::str::from_utf8(&checked.stdout).map(str::trim_end) != Ok(branch)
    {
        return Ok(Some("invalidBranch"));
    }
    // Windows／macOS 的 ref 檔案不分大小寫。
    let fold = |name: &str| {
        if cfg!(any(windows, target_os = "macos")) {
            name.to_lowercase()
        } else {
            name.to_owned()
        }
    };
    let wanted = fold(branch);
    for existing in local_branches(root)?.iter().map(|name| fold(name)) {
        if existing == wanted {
            return Ok(Some("branchExists"));
        }
        // `feature` 與 `feature/x` 無法同時存在。
        if existing.starts_with(&format!("{wanted}/"))
            || wanted.starts_with(&format!("{existing}/"))
        {
            return Ok(Some("branchConflict"));
        }
    }
    Ok(None)
}

/// 起點：None = 所選工作樹目前的 HEAD，否則必須是本機分支。
fn start_ref(start: Option<&str>) -> String {
    start.map_or_else(|| "HEAD".into(), |branch| format!("refs/heads/{branch}"))
}

fn worktree_problem(
    root: &Path,
    branch: &str,
    path: &str,
    start: Option<&str>,
) -> Result<Option<&'static str>, String> {
    if !rev_exists(root, &start_ref(start)) {
        return Ok(Some("noStart"));
    }
    if let Some(problem) = new_branch_problem(root, branch)? {
        return Ok(Some(problem));
    }
    worktree_path_problem(root, path)
}

// GitResult 是內部標記 enum，內容必須是 struct 才能序列化。
#[derive(serde::Serialize)]
pub struct WorktreeCheck {
    problem: Option<&'static str>,
}

#[derive(serde::Serialize)]
pub struct WorktreeAdded {
    path: String,
}

/// 唯讀預檢，對話框即時提示衝突用；回傳問題代碼（前端翻譯）。
#[tauri::command]
pub async fn git_worktree_check(
    base_dir: String,
    branch: String,
    path: String,
    start: Option<String>,
) -> Result<GitResult<WorktreeCheck>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        in_repo(&base_dir, |root| {
            worktree_problem(Path::new(root), &branch, &path, start.as_deref())
                .map(|problem| WorktreeCheck { problem })
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

/// `git worktree add -b <branch> -- <path> <start>`：只建立新分支與新工作樹，
/// 不用 --force，失敗時也不刪除任何東西。回傳建立好的絕對路徑。
///
/// checkout 會執行 repo 的 post-checkout hook 與 smudge filter。這裡刻意不停用：
/// 這是使用者明確按下的操作，等同自己在終端機執行 git，停用反而會讓 LFS 之類的
/// 工作樹內容不完整。stdin 為 null，需要互動的 hook 會直接失敗。
fn add_worktree(
    base_dir: &str,
    branch: &str,
    path: &str,
    start: Option<&str>,
    timeout: Duration,
) -> Result<GitResult<WorktreeAdded>, String> {
    in_repo(base_dir, |root| {
        let root = Path::new(root);
        if let Some(problem) = worktree_problem(root, branch, path, start)? {
            return Err(match problem {
                "noStart" => "The start point has no commit",
                "invalidBranch" => "Invalid branch name",
                "branchExists" => "The branch already exists",
                "branchConflict" => "The branch name conflicts with an existing branch",
                "pathNotEmpty" => "The target path already exists and is not an empty directory",
                "pathInGitDir" => "The target path must not be inside a .git directory",
                _ => "The target path must be absolute",
            }
            .into());
        }
        let start = start_ref(start);
        let args = ["worktree", "add", "-b", branch, "--", path, &start];
        if let Err(error) = checked_git_timeout(root, &args, timeout) {
            // 例如 post-checkout hook 失敗或逾時：工作樹可能已經建立，要講清楚在哪。
            return Err(if Path::new(path).join(".git").exists() {
                format!("{error}\nA worktree may have been left at {path}; Helm did not remove it.")
            } else {
                error
            });
        }
        let created = resolve_new_path(Path::new(path)).ok_or("The new worktree is missing")?;
        Ok(WorktreeAdded {
            path: created.to_string_lossy().into_owned(),
        })
    })
}

#[tauri::command]
pub async fn git_worktree_add(
    base_dir: String,
    branch: String,
    path: String,
    start: Option<String>,
) -> Result<GitResult<WorktreeAdded>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        add_worktree(
            &base_dir,
            &branch,
            &path,
            start.as_deref(),
            WORKTREE_TIMEOUT,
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
    let path = rel.to_string_lossy().into_owned();
    #[cfg(windows)]
    let path = path.replace('\\', "/");
    Some(path)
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
    read_untracked_patch_capped(rel, reader, PATCH_CAP)
}

/// 同 `read_untracked_patch`，但上限由呼叫端決定（審閱檢視共用一個總額度）。
fn read_untracked_patch_capped(
    rel: &str,
    reader: impl Read,
    cap: usize,
) -> std::io::Result<(String, bool)> {
    let mut bytes = Vec::new();
    reader.take((cap + 1) as u64).read_to_end(&mut bytes)?;
    let source_cut = bytes.len() > cap;
    // Sniff before dropping a partial final line: that line may contain the
    // NUL which identifies a binary file.
    if bytes[..bytes.len().min(BINARY_SNIFF)].contains(&0) {
        let (patch, patch_cut) =
            truncate_at_line(&synth_untracked_patch(rel, &bytes, !source_cut), cap);
        return Ok((patch, source_cut || patch_cut));
    }
    if source_cut {
        bytes.truncate(cap);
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
        truncate_at_line(&synth_untracked_patch(rel, &bytes, !source_cut), cap);
    Ok((patch, source_cut || patch_cut))
}

/// A `git` invocation with the ambient environment neutralized.
/// Every path is a separate argv element after `--`; nothing is ever
/// interpolated into a shell string (same discipline as notify.rs's osascript).
pub(crate) fn git(dir: &Path) -> Command {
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
    // Release builds use the GUI subsystem, so Windows would allocate a fresh
    // console window for every git child — a visible flash on each poll.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Run `git diff`, reading at most `PATCH_CAP` bytes of stdout.
/// stderr goes to null on purpose: a capped read of stdout while stderr fills
/// its own pipe is the classic deadlock.
fn run_diff_capped(dir: &Path, args: &[&str], rel: &str) -> std::io::Result<(String, bool, bool)> {
    let mut full = args.to_vec();
    full.extend(["--", rel]);
    run_capped(dir, &full, PATCH_CAP)
}

/// 執行 git 並最多讀取 `cap` 位元組的 stdout；回傳（內容、是否截斷、是否成功）。
/// 呼叫端自行在 args 裡放 `--` 與路徑。
fn run_capped(dir: &Path, args: &[&str], cap: usize) -> std::io::Result<(String, bool, bool)> {
    let mut child = git(dir)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;

    let mut buf = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        // cap + 1 so we can tell "exactly at the cap" from "there was more".
        stdout.take((cap + 1) as u64).read_to_end(&mut buf)?;
    }
    // Stop git early when it has more to say than we will show.
    let over = buf.len() > cap;
    if over {
        let _ = child.kill();
    }
    let ok = child.wait()?.success();
    let text = String::from_utf8_lossy(&buf).into_owned();
    let (patch, truncated) = truncate_at_line(&text, cap);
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
    All,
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
    let scope = scope.unwrap_or(DiffScope::All);
    match scope {
        DiffScope::All => diff_args.push("HEAD"),
        DiffScope::Staged => diff_args.push("--cached"),
        DiffScope::Unstaged => {}
    }
    let (mut patch, mut truncated, ok) =
        run_diff_capped(&root, &diff_args, &rel).map_err(|e| format!("git diff failed: {e}"))?;
    if !ok {
        if scope != DiffScope::All || checked_git(&root, &["rev-parse", "--verify", "HEAD"]).is_ok()
        {
            return Err("git diff failed".into());
        }
        // With no first commit yet, compare the working copy to an empty tree.
        let tree = empty_tree(&root)?;
        diff_args.pop();
        diff_args.push(&tree);
        let (combined_patch, combined_truncated, ok) = run_diff_capped(&root, &diff_args, &rel)
            .map_err(|e| format!("git diff failed: {e}"))?;
        if !ok {
            return Err("git diff failed".into());
        }
        patch = combined_patch;
        truncated = combined_truncated;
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
    if scope != DiffScope::Staged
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

/// git 已知空樹的 ID（不寫入物件）。向 git 詢問而不寫死，
/// 不同物件格式（SHA-1／SHA-256）的儲存庫都能用。
fn empty_tree(root: &Path) -> Result<String, String> {
    let out = checked_git(root, &["hash-object", "-t", "tree", "--stdin"])?;
    let tree = std::str::from_utf8(&out).map_err(|e| e.to_string())?;
    Ok(tree.trim_end().to_owned())
}

// ---- 多檔審閱檢視 ----
// 與上方單檔 diff 相同的安全性質：只執行唯讀指令（rev-parse／merge-base／
// diff／ls-files／不加 -w 的 hash-object），diff 一律帶 --no-ext-diff
// --no-textconv，未追蹤檔以合成 patch 呈現（不 `git add -N`），輸出有總量上限。

/// 審閱檢視整份 patch 的上限（已追蹤的 diff 與未追蹤檔的合成 patch 共用）。
const REVIEW_PATCH_CAP: usize = 2 * 1024 * 1024;
/// 審閱檢視最多列出的檔案數（已追蹤與未追蹤合計）。
const REVIEW_FILE_CAP: usize = 500;
/// 「和 main 比較」的 base 候選，依序取第一個存在的：(ref, 顯示名稱)。
const REVIEW_BASE_REFS: [(&str, &str); 3] = [
    ("refs/heads/main", "main"),
    ("refs/heads/master", "master"),
    ("refs/remotes/origin/HEAD", "origin/HEAD"),
];

#[derive(Clone, Copy, PartialEq, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReviewRange {
    /// 工作樹對 HEAD（含已暫存與未追蹤）。
    Uncommitted,
    /// HEAD~1..HEAD；root commit 時與空樹比較。
    LastCommit,
    /// merge-base(base, HEAD) 到工作樹（含未追蹤）。
    Base,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFileStat {
    path: String,
    /// 二進位檔為 None（numstat 回 `-`）。
    #[serde(skip_serializing_if = "Option::is_none")]
    added: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    removed: Option<u32>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewUntracked {
    path: String,
    /// 總額度用完時為 None：檔案仍列出，但不附內容。
    #[serde(skip_serializing_if = "Option::is_none")]
    patch: Option<String>,
    truncated: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitReview {
    repo_root: String,
    has_head: bool,
    /// 找得到的 base 顯示名稱；None 表示「和 main 比較」不可用。
    #[serde(skip_serializing_if = "Option::is_none")]
    base_ref: Option<String>,
    /// 這個範圍無法計算時的原因（"noHead" | "noBase"），此時其餘欄位為空。
    #[serde(skip_serializing_if = "Option::is_none")]
    unavailable: Option<&'static str>,
    files: Vec<ReviewFileStat>,
    untracked: Vec<ReviewUntracked>,
    /// 檔案數超過 REVIEW_FILE_CAP，後面的檔案沒有列出。
    files_truncated: bool,
    /// 已追蹤檔的合併 patch（--no-renames，依 `diff --git` 分段）。
    patch: String,
    truncated: bool,
}

fn rev_exists(root: &Path, rev: &str) -> bool {
    git(root)
        .args(["rev-parse", "--verify", "--quiet", rev])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

fn review_base(root: &Path) -> Option<(&'static str, &'static str)> {
    REVIEW_BASE_REFS
        .into_iter()
        .find(|(name, _)| rev_exists(root, &format!("{name}^{{commit}}")))
}

/// `git diff --numstat -z --no-renames` 的紀錄：`added\tremoved\tpath\0`。
fn parse_numstat(out: &[u8], cap: usize) -> Result<(Vec<ReviewFileStat>, bool), String> {
    let mut files = Vec::new();
    for row in out.split(|byte| *byte == 0).filter(|row| !row.is_empty()) {
        if files.len() == cap {
            return Ok((files, true));
        }
        let text = String::from_utf8_lossy(row);
        let mut parts = text.splitn(3, '\t');
        let (Some(added), Some(removed), Some(path)) = (parts.next(), parts.next(), parts.next())
        else {
            return Err("Invalid Git numstat record".into());
        };
        files.push(ReviewFileStat {
            path: path.to_owned(),
            added: added.parse().ok(),
            removed: removed.parse().ok(),
        });
    }
    Ok((files, false))
}

fn read_review(base_dir: &str, range: ReviewRange) -> Result<GitResult<GitReview>, String> {
    in_repo(base_dir, |root_str| {
        let root = Path::new(root_str);
        let has_head = rev_exists(root, "HEAD^{commit}");
        let base = if has_head { review_base(root) } else { None };
        let mut review = GitReview {
            repo_root: root_str.into(),
            has_head,
            base_ref: base.map(|(_, label)| label.to_owned()),
            unavailable: None,
            files: Vec::new(),
            untracked: Vec::new(),
            files_truncated: false,
            patch: String::new(),
            truncated: false,
        };
        let revs: Vec<String> = match range {
            ReviewRange::Uncommitted if has_head => vec!["HEAD".into()],
            ReviewRange::Uncommitted => vec![empty_tree(root)?],
            ReviewRange::LastCommit if !has_head => {
                review.unavailable = Some("noHead");
                return Ok(review);
            }
            ReviewRange::LastCommit => {
                let parent = if rev_exists(root, "HEAD~1^{commit}") {
                    "HEAD~1".into()
                } else {
                    empty_tree(root)?
                };
                vec![parent, "HEAD".into()]
            }
            ReviewRange::Base => {
                let merge_base = base.and_then(|(name, _)| {
                    let out = checked_git(root, &["merge-base", name, "HEAD"]).ok()?;
                    Some(git_output_path(std::str::from_utf8(&out).ok()?).to_owned())
                });
                match merge_base {
                    Some(commit) if !commit.is_empty() => vec![commit],
                    _ => {
                        review.unavailable = Some("noBase");
                        return Ok(review);
                    }
                }
            }
        };
        let revs: Vec<&str> = revs.iter().map(String::as_str).collect();
        let common = [
            "diff",
            "--no-color",
            // Same as read_diff: never run repo-configured diff programs.
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
        ];

        let mut numstat = common.to_vec();
        numstat.extend(["--numstat", "-z"]);
        numstat.extend(&revs);
        numstat.push("--");
        let (files, more) = parse_numstat(&checked_git(root, &numstat)?, REVIEW_FILE_CAP)?;
        review.files = files;
        review.files_truncated = more;

        let mut patch_args = common.to_vec();
        patch_args.push("--unified=3");
        patch_args.extend(&revs);
        patch_args.push("--");
        let (patch, truncated, ok) = run_capped(root, &patch_args, REVIEW_PATCH_CAP)
            .map_err(|e| format!("git diff failed: {e}"))?;
        if !ok {
            return Err("git diff failed".into());
        }
        review.patch = patch;
        review.truncated = truncated;

        if range != ReviewRange::LastCommit {
            review_untracked(root, &mut review)?;
        }
        Ok(review)
    })
}

/// 把未追蹤檔附上合成 patch，額度取 REVIEW_PATCH_CAP 扣掉已追蹤 patch 的剩餘量。
fn review_untracked(root: &Path, review: &mut GitReview) -> Result<(), String> {
    let out = checked_git(
        root,
        &["ls-files", "--others", "--exclude-standard", "-z", "--"],
    )?;
    let mut budget = REVIEW_PATCH_CAP.saturating_sub(review.patch.len());
    for row in out.split(|byte| *byte == 0).filter(|row| !row.is_empty()) {
        let rel = String::from_utf8_lossy(row).into_owned();
        // 巢狀儲存庫會以 `dir/` 出現，不是檔案。
        if rel.ends_with('/') {
            continue;
        }
        if review.files.len() + review.untracked.len() >= REVIEW_FILE_CAP {
            review.files_truncated = true;
            break;
        }
        let abs = root.join(&rel);
        let Ok(metadata) = std::fs::symlink_metadata(&abs) else {
            continue;
        };
        let read = if budget == 0 {
            None
        } else if metadata.is_symlink() {
            std::fs::read_link(&abs).ok().and_then(|link| {
                read_untracked_patch_capped(&rel, link.to_string_lossy().as_bytes(), budget).ok()
            })
        } else if metadata.is_file() {
            std::fs::File::open(&abs)
                .and_then(|file| read_untracked_patch_capped(&rel, file, budget))
                .ok()
        } else {
            continue;
        };
        if let Some((patch, _)) = &read {
            budget = budget.saturating_sub(patch.len());
        }
        let truncated = read.as_ref().is_none_or(|(_, cut)| *cut);
        review.untracked.push(ReviewUntracked {
            path: rel,
            patch: read.map(|(patch, _)| patch),
            truncated,
        });
    }
    Ok(())
}

/// 多檔審閱檢視：一次取回指定比較範圍的檔案清單、增刪行數與合併 patch。
#[tauri::command]
pub async fn git_review_diff(
    base_dir: String,
    range: ReviewRange,
) -> Result<GitResult<GitReview>, String> {
    tauri::async_runtime::spawn_blocking(move || read_review(&base_dir, range))
        .await
        .map_err(|error| error.to_string())?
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
    fn adds_a_worktree_only_for_a_new_branch_and_a_free_path() {
        let Some(repo) = TestRepo::init("wt-add", "main") else {
            return;
        };
        let dir = repo.0.join("專案 repo");
        std::fs::create_dir(&dir).unwrap();
        checked_git(&dir, &["init", "--quiet", "-b", "main"]).unwrap();
        for (key, value) in [
            ("user.name", "Helm Test"),
            ("user.email", "test@example.invalid"),
            ("commit.gpgSign", "false"),
            ("core.hooksPath", "no-test-hooks"),
            ("core.autocrlf", "false"),
        ] {
            checked_git(&dir, &["config", key, value]).unwrap();
        }
        let root = dir.to_str().unwrap();
        let path = |name: &str| repo.0.join(name).to_str().unwrap().to_owned();
        let add = |base: &str, branch: &str, target: &str, start: Option<&str>| {
            add_worktree(base, branch, target, start, WORKTREE_TIMEOUT)
        };
        let problem =
            |branch: &str, target: &str| worktree_problem(&dir, branch, target, None).unwrap();
        // 尚無提交時沒有起點。
        assert_eq!(problem("feature/a", &path("a")), Some("noStart"));
        std::fs::write(dir.join("file.txt"), "base\n").unwrap();
        checked_git(&dir, &["add", "file.txt"]).unwrap();
        checked_git(&dir, &["commit", "--quiet", "-m", "initial"]).unwrap();

        let target = path("專案 repo-功能 一");
        let GitResult::Ok(added) = add(root, "feature/功能-一", &target, None).unwrap() else {
            panic!()
        };
        // 序列化形狀是前端讀的契約。
        let added = serde_json::to_value(GitResult::Ok(added)).unwrap();
        assert_eq!(added["status"], "ok");
        let created = added["path"].as_str().unwrap().to_owned();
        assert!(Path::new(&created).join("file.txt").is_file());
        assert_eq!(
            current_branch(Path::new(&created)).as_deref(),
            Some("feature/功能-一")
        );

        // 從 linked worktree 開啟，起點是它自己的 HEAD。
        std::fs::write(Path::new(&created).join("linked.txt"), "linked\n").unwrap();
        checked_git(Path::new(&created), &["add", "linked.txt"]).unwrap();
        checked_git(Path::new(&created), &["commit", "--quiet", "-m", "linked"]).unwrap();
        let empty = path("empty");
        std::fs::create_dir(&empty).unwrap();
        add(&created, "from-linked", &empty, None).unwrap();
        assert!(Path::new(&empty).join("linked.txt").is_file());
        add(&created, "from-main", &path("from-main"), Some("main")).unwrap();
        assert!(!repo.0.join("from-main/linked.txt").exists());

        assert_eq!(problem("main", &path("x")), Some("branchExists"));
        assert_eq!(problem("feature", &path("x")), Some("branchConflict"));
        assert_eq!(problem("main/x", &path("x")), Some("branchConflict"));
        for bad in [
            "", "-f", "--force", "a..b", "a b", "@{-1}", "HEAD", "x.lock", "a~1",
        ] {
            assert_eq!(problem(bad, &path("x")), Some("invalidBranch"), "{bad}");
            assert!(add(root, bad, &path("x"), None).is_err(), "{bad}");
        }
        assert!(add(root, "ok", &path("x"), Some("--detach")).is_err());
        assert_eq!(problem("ok", "relative"), Some("pathNotAbsolute"));
        assert_eq!(problem("ok", "-f"), Some("pathNotAbsolute"));
        for inside in [".git/x", ".git", "sub/.GIT/x"] {
            let inside = dir.join(inside).to_str().unwrap().to_owned();
            assert_eq!(problem("ok", &inside), Some("pathInGitDir"), "{inside}");
        }
        assert_eq!(problem("ok", root), Some("pathNotEmpty"));
        let file = dir.join("file.txt").to_str().unwrap().to_owned();
        assert_eq!(problem("ok", &file), Some("pathNotEmpty"));
        let under_file = dir.join("file.txt").join("x");
        assert_eq!(
            problem("ok", under_file.to_str().unwrap()),
            Some("pathNotEmpty")
        );
        // 失敗不留分支，也不動既有內容。
        assert!(add(root, "ok", root, None).is_err());
        assert!(!local_branches(&dir).unwrap().contains(&"ok".to_owned()));
        assert_eq!(
            std::fs::read_to_string(dir.join("file.txt")).unwrap(),
            "base\n"
        );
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
        std::fs::write(dir.join(file), "working copy\n").unwrap();
        let combined = diff(DiffScope::All).patch;
        assert!(combined.contains("+working copy"));
        assert_eq!(
            combined,
            read_diff(Some(root), file.into(), None).unwrap().patch
        );
        assert!(diff(DiffScope::Staged).patch.contains("+one"));
        std::fs::write(dir.join(file), "one\n").unwrap();
        stage_file(root, file, false).unwrap();
        assert_eq!(diff(DiffScope::Staged).status, "unchanged");
        assert_eq!(diff(DiffScope::Unstaged).status, "untracked");
        assert_eq!(diff(DiffScope::All).status, "untracked");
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
        assert_eq!(patch(Some(DiffScope::All)), patch(None));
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
    fn pushes_the_checked_out_branch_and_publishes_new_branches() {
        let Some(repo) = TestRepo::init("push", "main") else {
            return;
        };
        let dir = &repo.0;
        let root = dir.to_str().unwrap();
        let timeout = Duration::from_secs(30);
        let sync = || read_sync(dir).unwrap();
        std::fs::write(dir.join("file.txt"), "one\n").unwrap();
        stage_file(root, "file.txt", true).unwrap();
        commit_staged(root, "initial", Some("main"), None).unwrap();
        // No remote: nothing to push to, and the UI must be told so.
        assert!(sync().remote.is_none());
        assert_eq!(sync().ahead, 1);
        assert!(push_branch(root, "main", timeout).is_err());

        let remote = TestRepo(dir.with_extension("remote.git"));
        std::fs::create_dir(&remote.0).unwrap();
        checked_git(&remote.0, &["init", "--quiet", "--bare"]).unwrap();
        checked_git(
            dir,
            &["remote", "add", "origin", remote.0.to_str().unwrap()],
        )
        .unwrap();
        let state = sync();
        assert_eq!(state.remote.as_deref(), Some("origin"));
        assert_eq!(state.target.as_deref(), Some("origin/main"));
        assert!(!state.tracking);
        assert_eq!(state.ahead, 1);

        assert!(push_branch(root, "other", timeout).is_err());
        push_branch(root, "main", timeout).unwrap();
        let state = sync();
        assert!(state.tracking);
        assert_eq!((state.ahead, state.behind), (0, 0));
        assert_eq!(
            checked_git(dir, &["config", "branch.main.merge"]).unwrap(),
            b"refs/heads/main\n"
        );

        std::fs::write(dir.join("file.txt"), "two\n").unwrap();
        stage_file(root, "file.txt", true).unwrap();
        commit_staged(root, "second", Some("main"), None).unwrap();
        assert_eq!(sync().ahead, 1);
        push_branch(root, "main", timeout).unwrap();
        assert_eq!(sync().ahead, 0);
        assert_eq!(
            checked_git(&remote.0, &["rev-parse", "main"]).unwrap(),
            checked_git(dir, &["rev-parse", "HEAD"]).unwrap()
        );

        // A rejected (non-fast-forward) push surfaces git's message, never forces.
        checked_git(dir, &["reset", "--quiet", "--hard", "HEAD~1"]).unwrap();
        std::fs::write(dir.join("file.txt"), "diverged\n").unwrap();
        stage_file(root, "file.txt", true).unwrap();
        commit_staged(root, "diverged", Some("main"), None).unwrap();
        assert_eq!((sync().ahead, sync().behind), (1, 1));
        let error = push_branch(root, "main", timeout).unwrap_err();
        assert!(error.contains("rejected"), "{error}");

        // Detached HEAD has no sync state and cannot be pushed.
        checked_git(dir, &["switch", "--quiet", "--detach"]).unwrap();
        assert!(read_sync(dir).is_none());
        assert!(push_branch(root, "main", timeout).is_err());
    }

    #[test]
    fn fetches_remote_branches_without_switching_and_tracks_an_explicit_ref() {
        let Some(repo) = TestRepo::init("fetch", "main") else {
            return;
        };
        let dir = &repo.0;
        let root = dir.to_str().unwrap();
        checked_git(
            dir,
            &["commit", "--quiet", "--allow-empty", "-m", "initial"],
        )
        .unwrap();
        let GitResult::Ok(list) = read_worktrees(root).unwrap() else {
            panic!("Expected a repository");
        };
        assert!(!list.has_remotes);
        assert!(list.remote_branches.is_empty());

        let remote = TestRepo(dir.with_extension("remote.git"));
        std::fs::create_dir(&remote.0).unwrap();
        checked_git(&remote.0, &["init", "--quiet", "--bare"]).unwrap();
        checked_git(
            dir,
            &["remote", "add", "upstream", remote.0.to_str().unwrap()],
        )
        .unwrap();
        // Push by path so there are no remote-tracking refs before the fetch.
        checked_git(
            dir,
            &[
                "push",
                remote.0.to_str().unwrap(),
                "HEAD:refs/heads/topic/one",
            ],
        )
        .unwrap();
        std::fs::write(dir.join("draft.txt"), "local draft").unwrap();
        fetch_branches(root, Duration::from_secs(30)).unwrap();
        checked_git(
            dir,
            &[
                "symbolic-ref",
                "refs/remotes/upstream/HEAD",
                "refs/remotes/upstream/topic/one",
            ],
        )
        .unwrap();

        let GitResult::Ok(list) = read_worktrees(root).unwrap() else {
            panic!("Expected a repository");
        };
        assert!(list.has_remotes);
        assert_eq!(list.remote_branches, ["upstream/topic/one"]);
        assert_eq!(list.branches, ["main"]);
        assert_eq!(current_branch(dir).as_deref(), Some("main"));
        assert!(track_branch(root, "upstream/HEAD").is_err());
        assert_eq!(
            track_branch(root, "upstream/topic/one").unwrap(),
            "topic/one"
        );
        assert_eq!(current_branch(dir).as_deref(), Some("main"));
        assert_eq!(
            checked_git(
                dir,
                &["rev-parse", "--symbolic-full-name", "topic/one@{upstream}"]
            )
            .unwrap(),
            b"refs/remotes/upstream/topic/one\n"
        );
        assert_eq!(
            std::fs::read(dir.join("draft.txt")).unwrap(),
            b"local draft"
        );
        assert!(track_branch(root, "upstream/topic/one").is_err());
    }

    #[test]
    fn pulls_only_by_fast_forward_from_the_upstream() {
        let Some(repo) = TestRepo::init("pull", "main") else {
            return;
        };
        let dir = &repo.0;
        let root = dir.to_str().unwrap();
        let timeout = Duration::from_secs(30);
        std::fs::write(dir.join("file.txt"), "one\n").unwrap();
        stage_file(root, "file.txt", true).unwrap();
        commit_staged(root, "initial", Some("main"), None).unwrap();
        // No upstream yet: pull refuses instead of guessing a remote branch.
        assert!(pull_branch(root, "main", timeout).is_err());

        let remote = TestRepo(dir.with_extension("remote.git"));
        std::fs::create_dir(&remote.0).unwrap();
        checked_git(&remote.0, &["init", "--quiet", "--bare"]).unwrap();
        checked_git(
            dir,
            &["remote", "add", "origin", remote.0.to_str().unwrap()],
        )
        .unwrap();
        push_branch(root, "main", timeout).unwrap();

        // A second clone advances the remote.
        let other = TestRepo(dir.with_extension("other"));
        checked_git(
            dir,
            &[
                "clone",
                "--quiet",
                "--branch",
                "main",
                remote.0.to_str().unwrap(),
                other.0.to_str().unwrap(),
            ],
        )
        .unwrap();
        for (key, value) in [
            ("user.name", "Other"),
            ("user.email", "o@example.invalid"),
            ("commit.gpgSign", "false"),
            ("core.hooksPath", "none"),
        ] {
            checked_git(&other.0, &["config", key, value]).unwrap();
        }
        std::fs::write(other.0.join("file.txt"), "two\n").unwrap();
        checked_git(&other.0, &["commit", "--quiet", "-am", "remote"]).unwrap();
        checked_git(&other.0, &["push", "--quiet"]).unwrap();

        assert!(pull_branch(root, "other", timeout).is_err());
        pull_branch(root, "main", timeout).unwrap();
        assert_eq!(std::fs::read(dir.join("file.txt")).unwrap(), b"two\n");
        let state = read_sync(dir).unwrap();
        assert_eq!((state.ahead, state.behind), (0, 0));

        // Diverged: the pull is refused and the local commit stays put.
        std::fs::write(other.0.join("file.txt"), "three\n").unwrap();
        checked_git(&other.0, &["commit", "--quiet", "-am", "remote 2"]).unwrap();
        checked_git(&other.0, &["push", "--quiet"]).unwrap();
        std::fs::write(dir.join("local.txt"), "local\n").unwrap();
        stage_file(root, "local.txt", true).unwrap();
        commit_staged(root, "local", Some("main"), None).unwrap();
        let head = checked_git(dir, &["rev-parse", "HEAD"]).unwrap();
        assert!(pull_branch(root, "main", timeout).is_err());
        assert_eq!(checked_git(dir, &["rev-parse", "HEAD"]).unwrap(), head);
        assert!(status_files(dir, None).unwrap().is_empty());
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
    fn tracking_a_remote_branch_preserves_the_current_checkout_and_index() {
        let Some(repo) = TestRepo::init("track-branch", "main") else {
            return;
        };
        let dir = &repo.0;
        let root = dir.to_str().unwrap();
        std::fs::write(dir.join("file.txt"), "remote version\n").unwrap();
        checked_git(dir, &["add", "file.txt"]).unwrap();
        commit_staged(root, "remote version", Some("main"), None).unwrap();
        checked_git(dir, &["remote", "add", "team/origin", "."]).unwrap();
        checked_git(
            dir,
            &["update-ref", "refs/remotes/team/origin/topic/ui", "HEAD"],
        )
        .unwrap();

        std::fs::write(dir.join("file.txt"), "main version\n").unwrap();
        checked_git(dir, &["add", "file.txt"]).unwrap();
        commit_staged(root, "main version", Some("main"), None).unwrap();
        std::fs::write(dir.join("file.txt"), "staged edit\n").unwrap();
        checked_git(dir, &["add", "file.txt"]).unwrap();
        std::fs::write(dir.join("file.txt"), "unstaged edit\n").unwrap();

        assert_eq!(
            track_branch(root, "team/origin/topic/ui").unwrap(),
            "topic/ui"
        );
        assert!(track_branch(root, "team/origin/topic/ui").is_err());
        assert_eq!(
            checked_git(
                dir,
                &["rev-parse", "--symbolic-full-name", "topic/ui@{upstream}"]
            )
            .unwrap(),
            b"refs/remotes/team/origin/topic/ui\n"
        );
        assert!(switch_branch(root, "topic/ui").is_err());
        assert_eq!(current_branch(dir).as_deref(), Some("main"));
        assert_eq!(
            checked_git(dir, &["show", ":file.txt"]).unwrap(),
            b"staged edit\n"
        );
        assert_eq!(
            std::fs::read(dir.join("file.txt")).unwrap(),
            b"unstaged edit\n"
        );
    }

    #[test]
    fn review_ranges_cover_uncommitted_last_commit_and_base() {
        let Some(repo) = TestRepo::init("review", "main") else {
            return;
        };
        let dir = &repo.0;
        let root = dir.to_str().unwrap();
        let get = |range| match read_review(root, range).unwrap() {
            GitResult::Ok(review) => review,
            _ => panic!("expected a review"),
        };
        let paths = |files: &[ReviewFileStat]| -> Vec<String> {
            files.iter().map(|f| f.path.clone()).collect()
        };

        // 尚無 commit：未 commit 範圍與空樹比較，另外兩個範圍不可用。
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        stage_file(root, "a.txt", true).unwrap();
        let review = get(ReviewRange::Uncommitted);
        assert!(!review.has_head && review.base_ref.is_none());
        assert!(review.patch.contains("+one"));
        assert_eq!(get(ReviewRange::LastCommit).unavailable, Some("noHead"));
        assert_eq!(get(ReviewRange::Base).unavailable, Some("noBase"));

        // root commit 的「最近一次 commit」與空樹比較。
        commit_staged(root, "first", Some("main"), None).unwrap();
        let review = get(ReviewRange::LastCommit);
        assert_eq!(paths(&review.files), ["a.txt"]);
        assert_eq!(review.files[0].added, Some(1));
        assert!(review.patch.contains("+one"));

        checked_git(dir, &["checkout", "-q", "-b", "topic"]).unwrap();
        std::fs::write(dir.join("a.txt"), "two\n").unwrap();
        stage_file(root, "a.txt", true).unwrap();
        commit_staged(root, "second", Some("topic"), None).unwrap();
        std::fs::write(dir.join("b.txt"), "staged\n").unwrap();
        stage_file(root, "b.txt", true).unwrap();
        std::fs::write(dir.join("new file.txt"), "fresh\n").unwrap();

        let review = get(ReviewRange::Uncommitted);
        assert_eq!(review.base_ref.as_deref(), Some("main"));
        assert_eq!(paths(&review.files), ["b.txt"]);
        assert_eq!(review.untracked.len(), 1);
        assert_eq!(review.untracked[0].path, "new file.txt");
        assert!(review.untracked[0]
            .patch
            .as_deref()
            .unwrap()
            .contains("+fresh"));

        let review = get(ReviewRange::LastCommit);
        assert_eq!(paths(&review.files), ["a.txt"]);
        assert!(review.patch.contains("-one") && review.patch.contains("+two"));
        assert!(review.untracked.is_empty());

        let review = get(ReviewRange::Base);
        assert_eq!(paths(&review.files), ["a.txt", "b.txt"]);
        assert_eq!(review.untracked.len(), 1);
        assert!(!review.files_truncated && !review.truncated);
    }

    #[test]
    fn review_numstat_reads_binary_rows_and_honors_the_cap() {
        let rows = b"1\t2\tsrc/a b.ts\0-\t-\timg.png\x003\t0\tc\0";
        let (files, more) = parse_numstat(rows, 10).unwrap();
        assert!(!more);
        assert_eq!(files[0].path, "src/a b.ts");
        assert_eq!((files[0].added, files[0].removed), (Some(1), Some(2)));
        assert_eq!((files[1].added, files[1].removed), (None, None));
        let (files, more) = parse_numstat(rows, 2).unwrap();
        assert!(more && files.len() == 2);
        assert!(parse_numstat(b"bad\0", 10).is_err());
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
        let GitResult::Ok(GitChanges {
            repo_root, files, ..
        }) = result
        else {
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
