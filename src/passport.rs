use super::{App, Failure, connect, failure, valid_id};
use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use bollard::{
    Docker,
    container::LogOutput,
    exec::{CreateExecOptions, StartExecResults},
    query_parameters::DownloadFromContainerOptionsBuilder,
};
use chrono::DateTime;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::{
    collections::hash_map::DefaultHasher,
    hash::{Hash, Hasher},
    sync::Arc,
    time::Duration,
};

const LIMIT: usize = 2 * 1024 * 1024;
const DISCOVERY_LIMIT: usize = 128 * 1024;
const HEAD_LIMIT: usize = 512 * 1024;
const TAIL_LIMIT: usize = LIMIT - HEAD_LIMIT;

#[derive(Deserialize)]
pub(crate) struct SessionPath {
    path: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
enum Agent {
    Codex,
    Claude,
    Kimi,
}

#[derive(Debug, Serialize)]
struct SessionFile {
    path: String,
    modified_ms: u64,
    size: u64,
    during_run: bool,
}

#[derive(Serialize)]
struct SessionEntry {
    key: String,
    session_id: Option<String>,
    modified_ms: u64,
    during_run: bool,
}

#[derive(Default, Deserialize)]
pub(crate) struct AutoQuery {
    selection: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct Passport {
    container: super::observe::Overview,
    configured_image: Option<String>,
    agent: Option<Agent>,
    identity_source: Option<&'static str>,
    started_at: Option<String>,
    session_status: &'static str,
    session_count: usize,
    session_files: Vec<SessionEntry>,
    session_key: Option<String>,
    session_modified_ms: Option<u64>,
    session_during_run: Option<bool>,
    session_limited: bool,
    session_text: Option<String>,
}

fn valid_path(path: &str) -> bool {
    if path.len() > 1024 || path.chars().any(|c| c.is_control() || c == '\\') {
        return false;
    }
    let allowed = path.starts_with("/home/agent/.codex/sessions/")
        || path.starts_with("/home/agent/.claude/projects/");
    allowed
        && path.ends_with(".jsonl")
        && path
            .split('/')
            .skip(1)
            .all(|part| !part.is_empty() && part != "." && part != "..")
        && (!path.starts_with("/home/agent/.codex/")
            || path
                .rsplit('/')
                .next()
                .is_some_and(|name| name.starts_with("rollout-")))
        && !path.contains("/subagents/")
}

fn agent_name(name: &str) -> Option<Agent> {
    match name.rsplit('/').next()?.to_ascii_lowercase().as_str() {
        "codex" => Some(Agent::Codex),
        "claude" => Some(Agent::Claude),
        "kimi" | "kimi-code" => Some(Agent::Kimi),
        _ => None,
    }
}

fn image_agent(image: &str) -> Option<Agent> {
    let name = image.rsplit('/').next()?.split([':', '@']).next()?;
    match name {
        "fishbowl-codex" => Some(Agent::Codex),
        "fishbowl-claude" => Some(Agent::Claude),
        "fishbowl-kimi" => Some(Agent::Kimi),
        _ => None,
    }
}

fn safe_image(image: String) -> Option<String> {
    (image.len() <= 256
        && !image.is_empty()
        && image
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._/:@-".contains(&b)))
    .then_some(image)
}

// The command and all arguments are fixed by Scuba, except for a validated
// session path passed as a separate argument to head/tail. No shell is used.
async fn exec_bytes(
    docker: &Docker,
    id: &str,
    cmd: Vec<String>,
    limit: usize,
) -> Result<Vec<u8>, Failure> {
    let exec = docker
        .create_exec(
            id,
            CreateExecOptions {
                cmd: Some(cmd),
                attach_stdout: Some(true),
                attach_stderr: Some(true),
                attach_stdin: Some(false),
                tty: Some(false),
                privileged: Some(false),
                ..Default::default()
            },
        )
        .await
        .map_err(failure)?;
    let result = docker.start_exec(&exec.id, None).await.map_err(failure)?;
    let StartExecResults::Attached { mut output, .. } = result else {
        return Err(Failure::Unavailable);
    };
    let mut bytes = Vec::new();
    while let Some(item) = output.next().await {
        match item.map_err(failure)? {
            LogOutput::StdOut { message } => {
                if bytes.len() + message.len() > limit {
                    return Err(Failure::Unsupported);
                }
                bytes.extend_from_slice(&message);
            }
            LogOutput::StdErr { message } if !message.is_empty() => {
                return Err(Failure::Unavailable);
            }
            _ => {}
        }
    }
    let status = docker.inspect_exec(&exec.id).await.map_err(failure)?;
    if status.exit_code != Some(0) || status.running == Some(true) {
        return Err(Failure::Unavailable);
    }
    Ok(bytes)
}

fn parse_files(bytes: &[u8], agent: Agent, started_ms: Option<u64>) -> Vec<SessionFile> {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return vec![];
    };
    let prefix = match agent {
        Agent::Codex => "/home/agent/.codex/sessions/",
        Agent::Claude => "/home/agent/.claude/projects/",
        Agent::Kimi => return vec![],
    };
    let mut files: Vec<_> = text
        .lines()
        .filter_map(|line| {
            let mut parts = line.splitn(3, '\t');
            let modified = parts.next()?.parse::<f64>().ok()?;
            let size = parts.next()?.parse::<u64>().ok()?;
            let path = parts.next()?;
            if !modified.is_finite()
                || modified < 0.0
                || !path.starts_with(prefix)
                || !valid_path(path)
                || size == 0
            {
                return None;
            }
            if agent == Agent::Claude {
                let stem = path.rsplit('/').next()?.strip_suffix(".jsonl")?;
                if stem.len() != 36 || !stem.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
                    return None;
                }
            }
            let modified_ms = (modified * 1000.0) as u64;
            Some(SessionFile {
                path: path.into(),
                modified_ms,
                size,
                // Filesystem timestamps have different precision across Docker hosts.
                during_run: started_ms
                    .is_some_and(|start| modified_ms.saturating_add(1000) >= start),
            })
        })
        .collect();
    files.sort_by(|a, b| {
        b.modified_ms
            .cmp(&a.modified_ms)
            .then_with(|| a.path.cmp(&b.path))
    });
    files
}

async fn discover_files(
    docker: &Docker,
    id: &str,
    agent: Agent,
    started_ms: Option<u64>,
) -> Result<Vec<SessionFile>, Failure> {
    let (root, pattern) = match agent {
        Agent::Codex => ("/home/agent/.codex/sessions", "rollout-*.jsonl"),
        Agent::Claude => ("/home/agent/.claude/projects", "*.jsonl"),
        Agent::Kimi => return Err(Failure::Unsupported),
    };
    let cmd = [
        "/usr/bin/find",
        root,
        "-maxdepth",
        "8",
        "-type",
        "f",
        "-name",
        pattern,
        "-printf",
        "%T@\t%s\t%p\n",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    let bytes = exec_bytes(docker, id, cmd, DISCOVERY_LIMIT).await?;
    Ok(parse_files(&bytes, agent, started_ms))
}

// Docker returns a tar archive for a single file. Reject directories, links
// and unexpected names before reading its contents.
fn entry_size(header: &[u8], expected: &str) -> Option<usize> {
    if header.len() < 512 || !matches!(header[156], 0 | b'0') {
        return None;
    }
    let name = std::str::from_utf8(&header[..100])
        .ok()?
        .trim_end_matches('\0');
    if name.strip_prefix("./").unwrap_or(name) != expected {
        return None;
    }
    let size = std::str::from_utf8(&header[124..136])
        .ok()?
        .trim_matches(['\0', ' ']);
    usize::from_str_radix(size, 8).ok()
}

async fn read_file(docker: &Docker, id: &str, path: &str) -> Result<(String, bool), Failure> {
    if !valid_path(path) {
        return Err(Failure::Unsupported);
    }
    let expected = path.rsplit('/').next().ok_or(Failure::Unsupported)?;
    let options = DownloadFromContainerOptionsBuilder::default()
        .path(path)
        .build();
    let stream = docker.download_from_container(id, Some(options));
    futures_util::pin_mut!(stream);
    let mut bytes = Vec::new();
    let mut size = None;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(failure)?;
        if size.is_none() {
            // A Docker chunk may include payload bytes as well as the header.
            let needed = 512usize.saturating_sub(bytes.len()).min(chunk.len());
            bytes.extend_from_slice(&chunk[..needed]);
            if bytes.len() < 512 {
                continue;
            }
            let length = entry_size(&bytes, expected).ok_or(Failure::Unsupported)?;
            if length > LIMIT {
                drop(stream);
                let head = exec_bytes(
                    docker,
                    id,
                    vec![
                        "/usr/bin/head".into(),
                        "-c".into(),
                        HEAD_LIMIT.to_string(),
                        path.into(),
                    ],
                    HEAD_LIMIT,
                )
                .await?;
                let tail = exec_bytes(
                    docker,
                    id,
                    vec![
                        "/usr/bin/tail".into(),
                        "-c".into(),
                        TAIL_LIMIT.to_string(),
                        path.into(),
                    ],
                    TAIL_LIMIT,
                )
                .await?;
                let head_end = head
                    .iter()
                    .rposition(|b| *b == b'\n')
                    .ok_or(Failure::Unsupported)?
                    + 1;
                let tail_start = tail
                    .iter()
                    .position(|b| *b == b'\n')
                    .ok_or(Failure::Unsupported)?
                    + 1;
                let mut window = head[..head_end].to_vec();
                window.extend_from_slice(&tail[tail_start..]);
                return Ok((
                    String::from_utf8(window).map_err(|_| Failure::Unsupported)?,
                    true,
                ));
            }
            size = Some(length);
            bytes.extend_from_slice(&chunk[needed..]);
        } else {
            if bytes.len() + chunk.len() > LIMIT + 1536 {
                return Err(Failure::Unsupported);
            }
            bytes.extend_from_slice(&chunk);
        }
        if let Some(size) = size
            && bytes.len() >= 512 + size
        {
            return Ok((
                String::from_utf8(bytes[512..512 + size].to_vec())
                    .map_err(|_| Failure::Unsupported)?,
                false,
            ));
        }
    }
    Err(Failure::Unavailable)
}

// The tag identifies the discovered file revision without exposing its path.
// Keys select only files found by discovery. Paths stay on the server.
fn file_key(file: &SessionFile) -> String {
    let mut hash = DefaultHasher::new();
    file.path.hash(&mut hash);
    format!("{:016x}", hash.finish())
}

fn filename_session_id(file: &SessionFile) -> Option<String> {
    let stem = file.path.rsplit('/').next()?.strip_suffix(".jsonl")?;
    let candidate = if stem.starts_with("rollout-") {
        stem.get(stem.len().checked_sub(36)?..)?
    } else {
        stem
    };
    (candidate.len() == 36
        && candidate.bytes().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        }))
    .then(|| candidate.to_ascii_lowercase())
}

fn revision_tag(file: &SessionFile, files: &[SessionFile], passport: &Passport) -> String {
    let mut hash = DefaultHasher::new();
    file.path.hash(&mut hash);
    file.modified_ms.hash(&mut hash);
    file.size.hash(&mut hash);
    passport.started_at.hash(&mut hash);
    passport.agent.hash(&mut hash);
    passport.configured_image.hash(&mut hash);
    passport.session_count.hash(&mut hash);
    for entry in files {
        entry.path.hash(&mut hash);
        entry.modified_ms.hash(&mut hash);
        entry.size.hash(&mut hash);
        entry.during_run.hash(&mut hash);
    }
    format!(r#""{:016x}""#, hash.finish())
}

pub(crate) async fn auto(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    Query(query): Query<AutoQuery>,
    headers: HeaderMap,
) -> Result<Response, Failure> {
    if !valid_id(&id) {
        return Err(Failure::Removed);
    }
    if query.selection.as_deref().is_some_and(|key| {
        key.len() != 16
            || !key
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    }) {
        return Err(Failure::Unsupported);
    }
    let docker = connect(app.endpoint.as_deref().map_err(|error| *error)?)?;
    tokio::time::timeout(Duration::from_secs(20), async move {
        let docker = docker.negotiate_version().await.map_err(failure)?;
        let detail = docker
            .inspect_container(
                &id,
                None::<bollard::query_parameters::InspectContainerOptions>,
            )
            .await
            .map_err(failure)?;
        if detail.id.as_deref() != Some(&id) {
            return Err(Failure::Removed);
        }
        let config = detail.config.as_ref();
        let image = config.and_then(|c| c.image.clone()).and_then(safe_image);
        let entry = config
            .and_then(|c| c.entrypoint.as_ref())
            .and_then(|e| e.first())
            .and_then(|s| agent_name(s));
        let hint = image.as_deref().and_then(image_agent);
        let agent = entry.or(hint);
        let source = if entry.is_some() {
            Some("Container entrypoint")
        } else if hint.is_some() {
            Some("Configured image")
        } else {
            None
        };
        let state = detail.state.as_ref();
        let started_at = state
            .and_then(|s| s.started_at.clone())
            .filter(|t| !t.starts_with("0001-"));
        let started_ms = started_at
            .as_deref()
            .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
            .and_then(|t| u64::try_from(t.timestamp_millis()).ok());
        let running = state.and_then(|s| s.running) == Some(true)
            && state.and_then(|s| s.paused) != Some(true);
        let mut result = Passport {
            container: detail.clone().into(),
            configured_image: image,
            agent,
            identity_source: source,
            started_at,
            session_status: "unsupported",
            session_count: 0,
            session_files: vec![],
            session_key: None,
            session_modified_ms: None,
            session_during_run: None,
            session_limited: false,
            session_text: None,
        };
        let Some(agent @ (Agent::Codex | Agent::Claude)) = agent else {
            return Ok(Json(result).into_response());
        };
        if !running {
            result.session_status = "not_running";
            return Ok(Json(result).into_response());
        }
        let files = match discover_files(&docker, &id, agent, started_ms).await {
            Ok(files) => files,
            Err(_) => {
                result.session_status = "discovery_unavailable";
                return Ok(Json(result).into_response());
            }
        };
        let mut keys = std::collections::HashSet::new();
        let mut session_ids = std::collections::HashSet::new();
        let mut unidentified = 0;
        for file in &files {
            let key = file_key(file);
            if !keys.insert(key.clone()) {
                result.session_status = "discovery_unavailable";
                result.session_files.clear();
                return Ok(Json(result).into_response());
            }
            let session_id = filename_session_id(file);
            if let Some(id) = &session_id {
                session_ids.insert(id.clone());
            } else {
                unidentified += 1;
            }
            result.session_files.push(SessionEntry {
                key,
                session_id,
                modified_ms: file.modified_ms,
                during_run: file.during_run,
            });
        }
        result.session_count = session_ids.len() + unidentified;
        let Some(file) = (match query.selection.as_deref() {
            Some(key) => files.iter().find(|file| file_key(file) == key),
            None => files.first(),
        }) else {
            if query.selection.is_some() {
                result.session_status = "selection_missing";
                return Ok(Json(result).into_response());
            }
            result.session_status = "no_session";
            return Ok(Json(result).into_response());
        };
        result.session_key = Some(file_key(file));
        result.session_modified_ms = Some(file.modified_ms);
        result.session_during_run = Some(file.during_run);
        let tag = revision_tag(file, &files, &result);
        if headers
            .get(header::IF_NONE_MATCH)
            .and_then(|value| value.to_str().ok())
            == Some(tag.as_str())
        {
            return Ok((StatusCode::NOT_MODIFIED, [(header::ETAG, tag)]).into_response());
        }
        match read_file(&docker, &id, &file.path).await {
            Ok((text, limited)) => {
                // A restart during collection would mix two container runs.
                let after = docker
                    .inspect_container(
                        &id,
                        None::<bollard::query_parameters::InspectContainerOptions>,
                    )
                    .await
                    .map_err(failure)?;
                if after.id.as_deref() != Some(&id)
                    || after.state.as_ref().and_then(|s| s.started_at.as_ref())
                        != result.started_at.as_ref()
                {
                    return Err(Failure::Unavailable);
                }
                result.session_status = "loaded";
                result.session_limited = limited;
                result.session_text = Some(text);
            }
            Err(_) => result.session_status = "read_unavailable",
        }
        let loaded = result.session_status == "loaded";
        let mut response = Json(result).into_response();
        if loaded {
            response.headers_mut().insert(
                header::ETAG,
                HeaderValue::from_str(&tag).map_err(|_| Failure::Unavailable)?,
            );
        }
        Ok(response)
    })
    .await
    .map_err(|_| Failure::Unavailable)?
}

// Kept for local API clients. The UI discovers sessions automatically.
pub(crate) async fn session(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    Query(query): Query<SessionPath>,
) -> Result<(HeaderMap, String), Failure> {
    if !valid_id(&id) || !valid_path(&query.path) {
        return Err(Failure::Unsupported);
    }
    let docker = connect(app.endpoint.as_deref().map_err(|error| *error)?)?;
    tokio::time::timeout(Duration::from_secs(15), async {
        let docker = docker.negotiate_version().await.map_err(failure)?;
        let (text, limited) = read_file(&docker, &id, &query.path).await?;
        let mut headers = HeaderMap::new();
        if limited {
            headers.insert(
                "x-scuba-session-window",
                HeaderValue::from_static("partial"),
            );
        }
        Ok((headers, text))
    })
    .await
    .map_err(|_| Failure::Unavailable)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn session_file_keys_and_ids_are_scoped() {
        let make = |path: &str| SessionFile {
            path: path.into(),
            modified_ms: 10,
            size: 2,
            during_run: true,
        };
        let codex = make(
            "/home/agent/.codex/sessions/rollout-2026-00000000-0000-0000-0000-000000000001.jsonl",
        );
        let claude =
            make("/home/agent/.claude/projects/work/00000000-0000-0000-0000-000000000001.jsonl");
        assert_eq!(filename_session_id(&codex), filename_session_id(&claude));
        assert!(filename_session_id(&codex).is_some());
        assert_ne!(file_key(&codex), file_key(&claude));
        assert_eq!(file_key(&codex), file_key(&codex));
        assert!(
            filename_session_id(&make("/home/agent/.codex/sessions/rollout-test.jsonl")).is_none()
        );
    }

    #[test]
    fn paths_and_identity_are_scoped() {
        assert!(valid_path(
            "/home/agent/.codex/sessions/2026/01/rollout-test.jsonl"
        ));
        assert!(valid_path(
            "/home/agent/.claude/projects/-workspace/00000000-0000-0000-0000-000000000001.jsonl"
        ));
        for path in [
            "/home/agent/.codex/auth.json",
            "/home/agent/.claude/projects/../settings.jsonl",
            "/home/agent/.codex/sessions/evil.jsonl",
            "/etc/passwd",
        ] {
            assert!(!valid_path(path));
        }
        assert_eq!(agent_name("/opt/agent-cli/bin/codex"), Some(Agent::Codex));
        assert_eq!(
            image_agent("registry.example/fishbowl-claude:2.1"),
            Some(Agent::Claude)
        );
        assert_eq!(image_agent("sha256:abcd"), None);
    }
    #[test]
    fn selects_newest_valid_file_and_marks_run() {
        let input = b"10.0\t8\t/home/agent/.codex/sessions/rollout-a.jsonl\n20.0\t10\t/home/agent/.codex/sessions/rollout-b.jsonl\n30\t2\t/etc/passwd\n";
        let files = parse_files(input, Agent::Codex, Some(15000));
        assert_eq!(files.len(), 2);
        assert!(files[0].path.ends_with("rollout-b.jsonl") && files[0].during_run);
        assert!(!files[1].during_run);
    }
    #[test]
    fn rejects_links_and_mismatched_entries() {
        let mut h = [0; 512];
        h[..6].copy_from_slice(b"x.json");
        h[124..135].copy_from_slice(b"00000000012");
        h[156] = b'0';
        assert_eq!(entry_size(&h, "x.json"), Some(10));
        assert_eq!(entry_size(&h, "other"), None);
        h[156] = b'2';
        assert_eq!(entry_size(&h, "x.json"), None);
    }
}
