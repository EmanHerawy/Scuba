// Scoped, read-only discovery. File contents are fetched only for an explicit
// content request, and Git history is queried only for an explicit history request.
use super::passport::{Agent, entry_size, exec_bytes};
use super::passport_settings::Profile;
use super::{Failure, failure};
use bollard::{Docker, query_parameters::DownloadFromContainerOptionsBuilder};
use futures_util::StreamExt;
use regex::Regex;
use serde::Serialize;
use std::{
    collections::BTreeMap,
    collections::hash_map::DefaultHasher,
    hash::{Hash, Hasher},
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_CONTENT: usize = 64 * 1024;
const MAX_FILES: usize = 64;

#[derive(Clone, Serialize)]
pub(crate) struct MemoryFile {
    key: String,
    path: String,
    scope: &'static str,
    kind: &'static str,
    modified_ms: Option<u64>,
}
#[derive(Serialize)]
pub(crate) struct Commit {
    revision: String,
    at: u64,
}
#[derive(Serialize)]
pub(crate) struct MemoryResponse {
    files: Vec<MemoryFile>,
    partial: bool,
    observed_ms: u64,
    content: Option<String>,
    commits: Option<Vec<Commit>>,
    history_available: Option<bool>,
}
#[derive(Clone)]
struct Candidate {
    scope: &'static str,
    kind: &'static str,
}
static SENSITIVE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)(?:^|[/. _-])(?:secrets?|credentials?|passwords?|tokens?|private|\.ssh|\.aws|\.gnupg|\.env)(?:$|[/. _-])"
).unwrap()
});
static SECRET_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)(?:api[ _-]?key|access[ _-]?token|auth(?:orization)?[ _-]?(?:token|key|header)?|password|passwd|secret|credential|bearer|(?:sk-|ghp_|github_pat_|AKIA)[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]+|https?://[^\s/@]+:[^\s/@]+@)"
).unwrap()
});
fn safe_path(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= 768
        && path.len() > 1
        && !path.starts_with("/etc/")
        && !path.starts_with("/proc/")
        && !path.starts_with("/sys/")
        && path != "/root"
        && !path.starts_with("/root/")
        && !SENSITIVE.is_match(path)
        && path.split('/').skip(1).all(|p| {
            !p.is_empty()
                && p != "."
                && p != ".."
                && p.len() <= 100
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b" ._-".contains(&b))
        })
}
fn within(path: &str, root: &str) -> bool {
    path == root || path.strip_prefix(root).is_some_and(|s| s.starts_with('/'))
}
fn key(path: &str) -> String {
    let mut hash = DefaultHasher::new();
    path.hash(&mut hash);
    format!("{:016x}", hash.finish())
}
fn mask(text: &str) -> String {
    let mut private_key = false;
    text.lines()
        .map(|line| {
            let upper = line.to_ascii_uppercase();
            if upper.contains("-----BEGIN ") && upper.contains("PRIVATE KEY-----") {
                private_key = true;
            }
            let hide = private_key
                || SECRET_LINE.is_match(line)
                || line.chars().any(|c| {
                    (c.is_control() && c != '\t')
                        || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
                });
            if upper.contains("-----END ") && upper.contains("PRIVATE KEY-----") {
                private_key = false;
            }
            if hide {
                "[Sensitive line hidden]".to_owned()
            } else {
                line.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}
async fn canonical(docker: &Docker, id: &str, path: &str) -> bool {
    if !safe_path(path) {
        return false;
    }
    let cmd = ["/usr/bin/realpath", "-e", "--", path]
        .into_iter()
        .map(str::to_owned)
        .collect();
    exec_bytes(docker, id, cmd, 2048)
        .await
        .ok()
        .and_then(|v| String::from_utf8(v).ok())
        .is_some_and(|v| v.trim_end_matches('\n') == path)
}
async fn git_root(docker: &Docker, id: &str, cwd: &str) -> Option<String> {
    let cmd = [
        "/usr/bin/git",
        "--no-pager",
        "-c",
        "core.fsmonitor=false",
        "-C",
        cwd,
        "rev-parse",
        "--show-toplevel",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    let root = String::from_utf8(exec_bytes(docker, id, cmd, 2048).await.ok()?)
        .ok()?
        .trim_end_matches('\n')
        .to_owned();
    (safe_path(&root) && within(cwd, &root)).then_some(root)
}
fn add_dir(
    dirs: &mut BTreeMap<String, BTreeMap<String, Candidate>>,
    dir: String,
    name: &str,
    scope: &'static str,
    kind: &'static str,
) {
    let path = format!("{dir}/{name}");
    if safe_path(&path) {
        dirs.entry(dir)
            .or_default()
            .insert(name.into(), Candidate { scope, kind });
    }
}
async fn discover(
    docker: &Docker,
    id: &str,
    agent: Agent,
    profile: &Profile,
    cwd: &str,
    session_path: &str,
) -> Result<(Vec<MemoryFile>, bool, Option<String>), Failure> {
    if !safe_path(cwd) || !canonical(docker, id, cwd).await {
        return Err(Failure::Unsupported);
    }
    if cwd.starts_with("/home/")
        && !profile
            .home
            .as_deref()
            .is_some_and(|home| within(cwd, home))
    {
        return Err(Failure::Denied);
    }
    let config = profile
        .config_home
        .as_deref()
        .filter(|p| safe_path(p))
        .ok_or(Failure::Unsupported)?;
    let root = git_root(docker, id, cwd).await;
    let base = root.as_deref().unwrap_or(cwd);
    let mut dirs = BTreeMap::new();
    let mut current = base.to_owned();
    let suffix = cwd.strip_prefix(base).unwrap_or("").trim_start_matches('/');
    let mut projects = vec![current.clone()];
    for part in suffix.split('/').filter(|p| !p.is_empty()).take(12) {
        current = format!("{current}/{part}");
        projects.push(current.clone());
    }
    if current != cwd {
        return Err(Failure::Unsupported);
    }
    match agent {
        Agent::Codex => {
            for name in ["AGENTS.md", "AGENTS.override.md"] {
                add_dir(&mut dirs, config.into(), name, "User", "Instructions");
            }
            for project in projects {
                for name in ["AGENTS.md", "AGENTS.override.md"] {
                    add_dir(&mut dirs, project.clone(), name, "Project", "Instructions");
                }
            }
        }
        Agent::Claude => {
            add_dir(
                &mut dirs,
                config.into(),
                "CLAUDE.md",
                "User",
                "Instructions",
            );
            for project in projects {
                add_dir(
                    &mut dirs,
                    project.clone(),
                    "CLAUDE.md",
                    "Project",
                    "Instructions",
                );
                add_dir(
                    &mut dirs,
                    project.clone(),
                    "CLAUDE.local.md",
                    "Local",
                    "Instructions",
                );
                add_dir(
                    &mut dirs,
                    format!("{project}/.claude"),
                    "CLAUDE.md",
                    "Project",
                    "Instructions",
                );
            }
            // A project transcript must be directly under the verified projects directory.
            let projects = format!("{config}/projects/");
            if let Some(rest) = session_path.strip_prefix(&projects)
                && let Some((project, filename)) = rest.split_once('/')
                && !project.is_empty()
                && !filename.contains('/')
            {
                let dir = format!("{projects}{project}/memory");
                if safe_path(&dir) {
                    dirs.entry(dir).or_default();
                }
            }
        }
        Agent::Kimi => return Err(Failure::Unsupported),
    }
    let work = futures_util::stream::iter(dirs.into_iter().map(|(dir, names)| async move {
        if !canonical(docker, id, &dir).await {
            return Ok::<_, ()>(vec![]);
        }
        let memory_dir = names.is_empty();
        let mut cmd: Vec<String> = ["/usr/bin/find", &dir, "-maxdepth", "1", "-type", "f"]
            .into_iter()
            .map(str::to_owned)
            .collect();
        if memory_dir {
            cmd.extend(["-name".into(), "*.md".into()]);
        } else {
            cmd.push("(".into());
            for (i, name) in names.keys().enumerate() {
                if i != 0 {
                    cmd.push("-o".into());
                }
                cmd.extend(["-name".into(), name.clone()]);
            }
            cmd.push(")".into());
        }
        cmd.extend(["-printf".into(), "%T@\\t%p\\n".into()]);
        let bytes = exec_bytes(docker, id, cmd, 128 * 1024)
            .await
            .map_err(|_| ())?;
        let text = std::str::from_utf8(&bytes).map_err(|_| ())?;
        let mut files = vec![];
        for line in text.lines() {
            let Some((stamp, path)) = line.split_once('\t') else {
                return Err(());
            };
            let Some(name) = path.strip_prefix(&format!("{dir}/")) else {
                continue;
            };
            if name.contains('/') || !safe_path(path) || !name.ends_with(".md") {
                continue;
            }
            let candidate = if memory_dir {
                if !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                {
                    continue;
                }
                Candidate {
                    scope: "Project",
                    kind: "Memory",
                }
            } else if let Some(c) = names.get(name) {
                c.clone()
            } else {
                continue;
            };
            let modified_ms = stamp
                .parse::<f64>()
                .ok()
                .filter(|n| n.is_finite() && *n >= 0.0)
                .map(|n| (n * 1000.0) as u64);
            files.push(MemoryFile {
                key: key(path),
                path: path.into(),
                scope: candidate.scope,
                kind: candidate.kind,
                modified_ms,
            });
        }
        Ok(files)
    }))
    .buffer_unordered(6);
    futures_util::pin_mut!(work);
    let mut files = vec![];
    let mut partial = false;
    while let Some(result) = work.next().await {
        match result {
            Ok(found) => files.extend(found),
            Err(_) => partial = true,
        }
    }
    files.sort_by(|a, b| {
        a.kind
            .cmp(b.kind)
            .then(a.scope.cmp(b.scope))
            .then(a.path.cmp(&b.path))
    });
    if files.len() > MAX_FILES {
        files.truncate(MAX_FILES);
        partial = true;
    }
    Ok((files, partial, root))
}
async fn current(docker: &Docker, id: &str, path: &str) -> Result<String, Failure> {
    if !canonical(docker, id, path).await {
        return Err(Failure::Unsupported);
    }
    let expected = path.rsplit('/').next().ok_or(Failure::Unsupported)?;
    let options = DownloadFromContainerOptionsBuilder::default()
        .path(path)
        .build();
    let stream = docker.download_from_container(id, Some(options));
    futures_util::pin_mut!(stream);
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(failure)?;
        if bytes.len() + chunk.len() > MAX_CONTENT + 1536 {
            return Err(Failure::Unsupported);
        }
        bytes.extend_from_slice(&chunk);
        if bytes.len() >= 512 {
            let size = entry_size(&bytes, expected).ok_or(Failure::Unsupported)?;
            if size > MAX_CONTENT {
                return Err(Failure::Unsupported);
            }
            if bytes.len() >= 512 + size {
                return String::from_utf8(bytes[512..512 + size].to_vec())
                    .map_err(|_| Failure::Unsupported);
            }
        }
    }
    Err(Failure::Unavailable)
}
fn relative<'a>(path: &'a str, root: &'a str) -> Option<&'a str> {
    path.strip_prefix(root)?
        .strip_prefix('/')
        .filter(|s| !s.is_empty())
}
fn git_args(root: &str, args: &[&str]) -> Vec<String> {
    let mut cmd: Vec<String> = [
        "/usr/bin/git",
        "--no-pager",
        "--no-replace-objects",
        "--literal-pathspecs",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-C",
        root,
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    cmd.extend(args.iter().map(|s| (*s).to_owned()));
    cmd
}
fn valid_revision(s: &str) -> bool {
    s.len() == 40
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
async fn commits(
    docker: &Docker,
    id: &str,
    root: &str,
    path: &str,
) -> Result<Vec<Commit>, Failure> {
    let rel = relative(path, root).ok_or(Failure::Unsupported)?;
    let args = git_args(
        root,
        &[
            "log",
            "--no-renames",
            "--no-show-signature",
            "--no-ext-diff",
            "--no-textconv",
            "-n",
            "20",
            "--format=%H%x09%ct",
            "--",
            rel,
        ],
    );
    let bytes = exec_bytes(docker, id, args, 8192).await?;
    let text = std::str::from_utf8(&bytes).map_err(|_| Failure::Unsupported)?;
    let mut result = vec![];
    for line in text.lines() {
        let (revision, at) = line.split_once('\t').ok_or(Failure::Unsupported)?;
        if !valid_revision(revision) {
            return Err(Failure::Unsupported);
        }
        let at = at
            .parse::<u64>()
            .map_err(|_| Failure::Unsupported)?
            .saturating_mul(1000);
        result.push(Commit {
            revision: revision.into(),
            at,
        });
    }
    Ok(result)
}
async fn revision_content(
    docker: &Docker,
    id: &str,
    root: &str,
    path: &str,
    revision: &str,
) -> Result<String, Failure> {
    if !valid_revision(revision)
        || !commits(docker, id, root, path)
            .await?
            .iter()
            .any(|c| c.revision == revision)
    {
        return Err(Failure::Unsupported);
    }
    let rel = relative(path, root).ok_or(Failure::Unsupported)?;
    let tree = exec_bytes(
        docker,
        id,
        git_args(root, &["ls-tree", "-z", revision, "--", rel]),
        2048,
    )
    .await?;
    let tree = std::str::from_utf8(&tree).map_err(|_| Failure::Unsupported)?;
    let (meta, name) = tree
        .trim_end_matches('\0')
        .split_once('\t')
        .ok_or(Failure::Unsupported)?;
    if name != rel || !(meta.starts_with("100644 blob ") || meta.starts_with("100755 blob ")) {
        return Err(Failure::Unsupported);
    }
    let blob = meta
        .split_whitespace()
        .nth(2)
        .filter(|s| valid_revision(s))
        .ok_or(Failure::Unsupported)?;
    let bytes = exec_bytes(
        docker,
        id,
        git_args(root, &["cat-file", "blob", blob]),
        MAX_CONTENT,
    )
    .await?;
    String::from_utf8(bytes).map_err(|_| Failure::Unsupported)
}
pub(crate) async fn respond(
    docker: &Docker,
    id: &str,
    agent: Agent,
    profile: &Profile,
    cwd: &str,
    session_path: &str,
    action: &str,
    selected: Option<&str>,
    revision: Option<&str>,
) -> Result<MemoryResponse, Failure> {
    let (files, partial, root) = discover(docker, id, agent, profile, cwd, session_path).await?;
    let observed_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Failure::Unavailable)?
        .as_millis() as u64;
    let mut result = MemoryResponse {
        files,
        partial,
        observed_ms,
        content: None,
        commits: None,
        history_available: None,
    };
    if action == "list" {
        if selected.is_some() || revision.is_some() {
            return Err(Failure::Unsupported);
        }
        return Ok(result);
    }
    let file = result
        .files
        .iter()
        .find(|f| Some(f.key.as_str()) == selected)
        .ok_or(Failure::Removed)?;
    if action == "history" {
        if revision.is_some() {
            return Err(Failure::Unsupported);
        }
        let history = match root.as_deref().filter(|root| within(&file.path, root)) {
            Some(root) => commits(docker, id, root, &file.path).await.ok(),
            None => None,
        };
        result.history_available = Some(history.is_some());
        result.commits = history;
    } else if action == "content" {
        let revision = revision.ok_or(Failure::Unsupported)?;
        let content = if revision == "current" {
            current(docker, id, &file.path).await?
        } else {
            let root = root
                .as_deref()
                .filter(|root| within(&file.path, root))
                .ok_or(Failure::Unsupported)?;
            revision_content(docker, id, root, &file.path, revision).await?
        };
        result.content = Some(mask(&content));
    } else {
        return Err(Failure::Unsupported);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paths_and_revisions_are_bounded() {
        assert!(safe_path("/workspace/My Project/AGENTS.md"));
        for path in [
            "/",
            "/etc/AGENTS.md",
            "/workspace/../AGENTS.md",
            "/workspace/.ssh/AGENTS.md",
            "/workspace/a\nb",
        ] {
            assert!(!safe_path(path));
        }
        assert!(!valid_revision("HEAD:path"));
        assert!(valid_revision(&"a".repeat(40)));
        assert!(relative("/workspace-other/a", "/workspace").is_none());
    }
    #[test]
    fn secrets_are_masked_across_lines() {
        let text = "Read tests\napi_key=abc\n-----BEGIN RSA PRIVATE KEY-----\nabcdef\n-----END RSA PRIVATE KEY-----\nRun tests";
        let redacted = mask(text);
        assert!(redacted.contains("Read tests") && redacted.contains("Run tests"));
        assert!(!redacted.contains("abc") && !redacted.contains("PRIVATE KEY"));
    }
}
