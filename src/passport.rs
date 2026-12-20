use super::passport_settings;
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
const GAP_MARKER: &[u8] = b"{\"type\":\"scuba_window_gap\"}\n";
const TAIL_LIMIT: usize = LIMIT - HEAD_LIMIT - GAP_MARKER.len();

#[derive(Deserialize)]
pub(crate) struct SessionPath {
    path: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Agent {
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
    title: Option<String>,
    workspace: Option<String>,
    metadata_checked: bool,
}

#[derive(Default, Deserialize)]
pub(crate) struct AutoQuery {
    selection: Option<String>,
    agent: Option<Agent>,
    engine: Option<String>,
    profile: Option<String>,
    catalog: Option<bool>,
    settings: Option<bool>,
}

#[derive(Serialize)]
pub(crate) struct Passport {
    container: super::observe::Overview,
    configured_image: Option<String>,
    agent: Option<Agent>,
    identity_source: Option<&'static str>,
    profile: Option<passport_settings::Profile>,
    profile_options: Vec<String>,
    settings: Vec<passport_settings::Section>,
    settings_checked: bool,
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

// Read command names and users without collecting process arguments.
async fn observed_agents(docker: &Docker, id: &str) -> Option<Vec<(Agent, Option<String>)>> {
    use bollard::query_parameters::TopOptionsBuilder;
    let options = TopOptionsBuilder::default()
        .ps_args("-eo pid,user,comm")
        .build();
    let top = docker.top_processes(id, Some(options)).await.ok()?;
    let titles = top.titles?;
    let command = titles.iter().position(|s| s == "COMMAND" || s == "COMM")?;
    let user = titles.iter().position(|s| s == "USER" || s == "UID")?;
    let rows = top.processes?;
    if rows.len() > 512 {
        return None;
    }
    Some(
        rows.into_iter()
            .filter_map(|row| {
                let agent = agent_name(row.get(command)?)?;
                let user = row
                    .get(user)
                    .filter(|s| {
                        !s.is_empty()
                            && s.len() <= 64
                            && s.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
                    })
                    .cloned();
                Some((agent, user))
            })
            .collect(),
    )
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

pub(crate) fn agent_name(name: &str) -> Option<Agent> {
    match name.rsplit('/').next()?.to_ascii_lowercase().as_str() {
        "codex" => Some(Agent::Codex),
        "claude" => Some(Agent::Claude),
        "kimi" | "kimi-code" => Some(Agent::Kimi),
        _ => None,
    }
}

pub(crate) fn image_agent(image: &str) -> Option<Agent> {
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
pub(crate) async fn exec_bytes(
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

fn parse_files(
    bytes: &[u8],
    agent: Agent,
    started_ms: Option<u64>,
    prefix: &str,
) -> Vec<SessionFile> {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return vec![];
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
                || !scoped_session_path(path, prefix, agent)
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

fn scoped_session_path(path: &str, root: &str, agent: Agent) -> bool {
    let Some(relative) = path.strip_prefix(root) else {
        return false;
    };
    relative.starts_with('/')
        && path.len() <= 1024
        && path.ends_with(".jsonl")
        && path.split('/').skip(1).all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
        && !path.contains("/subagents/")
        && (agent != Agent::Codex
            || path
                .rsplit('/')
                .next()
                .is_some_and(|n| n.starts_with("rollout-")))
}

async fn discover_files(
    docker: &Docker,
    id: &str,
    agent: Agent,
    started_ms: Option<u64>,
    config_home: &str,
) -> Result<Vec<SessionFile>, Failure> {
    let (root, pattern) = match agent {
        Agent::Codex => (format!("{config_home}/sessions"), "rollout-*.jsonl"),
        Agent::Claude => (format!("{config_home}/projects"), "*.jsonl"),
        Agent::Kimi => return Err(Failure::Unsupported),
    };
    let cmd = [
        "/usr/bin/find",
        &root,
        "-maxdepth",
        "8",
        "-type",
        "f",
        "-name",
        pattern,
        "-printf",
        "%T@\\t%s\\t%p\\n",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    let bytes = exec_bytes(docker, id, cmd, DISCOVERY_LIMIT).await?;
    Ok(parse_files(&bytes, agent, started_ms, &root))
}

// Docker returns a tar archive for a single file. Reject directories, links
// and unexpected names before reading its contents.
pub(crate) fn entry_size(header: &[u8], expected: &str) -> Option<usize> {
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
    if path.len() > 1024
        || !path.ends_with(".jsonl")
        || !path.split('/').skip(1).all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
    {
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
                window.extend_from_slice(GAP_MARKER);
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

// Read a bounded header only after a profile has been selected. No transcript
// text is returned to the inventory or session catalog.
async fn session_header(
    docker: &Docker,
    id: &str,
    path: &str,
    agent: Agent,
    session_id: Option<&str>,
) -> Result<(Option<String>, Option<String>), Failure> {
    let expected = path.rsplit('/').next().ok_or(Failure::Unsupported)?;
    let options = DownloadFromContainerOptionsBuilder::default()
        .path(path)
        .build();
    let stream = docker.download_from_container(id, Some(options));
    futures_util::pin_mut!(stream);
    let mut bytes = Vec::new();
    const HEADER: usize = 64 * 1024;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(failure)?;
        let take = (HEADER + 512).saturating_sub(bytes.len()).min(chunk.len());
        bytes.extend_from_slice(&chunk[..take]);
        if bytes.len() >= 512 {
            let size = entry_size(&bytes, expected).ok_or(Failure::Unsupported)?;
            if bytes.len() >= size.min(HEADER) + 512 {
                break;
            }
        }
    }
    if bytes.len() < 512 {
        return Err(Failure::Unavailable);
    }
    let size = entry_size(&bytes, expected).ok_or(Failure::Unsupported)?;
    let body = &bytes[512..bytes.len().min(512 + size)];
    let valid = std::str::from_utf8(body)
        .map(|s| s.len())
        .unwrap_or_else(|e| e.valid_up_to());
    let text = std::str::from_utf8(&body[..valid]).map_err(|_| Failure::Unsupported)?;
    let mut title = None;
    let mut cwd = None;
    for line in text.lines().take(150) {
        let Ok(row) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let payload = &row["payload"];
        let recorded_id = match agent {
            Agent::Codex if row["type"] == "session_meta" => payload["id"].as_str(),
            Agent::Claude => row["sessionId"].as_str(),
            _ => None,
        };
        if let (Some(expected), Some(actual)) = (session_id, recorded_id)
            && !expected.eq_ignore_ascii_case(actual)
        {
            return Err(Failure::Unsupported);
        }
        let (candidate_title, candidate_cwd) = match agent {
            Agent::Codex => (
                if row["type"] == "session_meta" {
                    payload["title"].as_str()
                } else if payload["type"] == "thread_name_updated" {
                    payload["thread_name"].as_str()
                } else {
                    None
                },
                if row["type"] == "session_meta" {
                    payload["cwd"].as_str()
                } else {
                    None
                },
            ),
            Agent::Claude => (
                if row["type"] == "custom-title" {
                    row["customTitle"].as_str()
                } else if row["type"] == "summary" {
                    row["summary"].as_str()
                } else {
                    None
                },
                row["cwd"].as_str(),
            ),
            Agent::Kimi => (None, None),
        };
        let safe = |s: &str, max: usize| {
            let lower = s.to_ascii_lowercase();
            (!s.is_empty()
                && s.len() <= max
                && !s.chars().any(char::is_control)
                && ![
                    "token",
                    "password",
                    "secret",
                    "credential",
                    "api_key",
                    "sk-",
                    "ghp_",
                ]
                .iter()
                .any(|p| lower.contains(p)))
            .then(|| s.to_owned())
        };
        if let Some(value) = candidate_title.and_then(|s| safe(s, 100)) {
            title = Some(value);
        }
        if cwd.is_none() {
            cwd = candidate_cwd.and_then(|s| safe(s, 512));
        }
    }
    Ok((title, cwd))
}

type HeaderKey = (String, String, Option<String>, String, u64, u64);
type HeaderData = (Option<String>, Option<String>);
static HEADER_CACHE: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<HeaderKey, HeaderData>>,
> = std::sync::OnceLock::new();

async fn cached_header(
    docker: &Docker,
    engine: &str,
    id: &str,
    started: Option<&str>,
    file: &SessionFile,
    agent: Agent,
) -> Option<HeaderData> {
    let key = (
        engine.to_owned(),
        id.to_owned(),
        started.map(str::to_owned),
        file.path.clone(),
        file.modified_ms,
        file.size,
    );
    let cache = HEADER_CACHE.get_or_init(Default::default);
    if let Some(value) = cache.lock().ok().and_then(|c| c.get(&key).cloned()) {
        return Some(value);
    }
    let session_id = filename_session_id(file);
    let value = session_header(docker, id, &file.path, agent, session_id.as_deref())
        .await
        .ok()?;
    if let Ok(mut cache) = cache.lock() {
        if cache.len() >= 4096 {
            cache.clear();
        }
        cache.insert(key, value.clone());
    }
    Some(value)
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
    serde_json::to_string(&passport.profile)
        .unwrap_or_default()
        .hash(&mut hash);
    serde_json::to_string(&passport.settings)
        .unwrap_or_default()
        .hash(&mut hash);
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
        if let Some(expected) = query.engine.as_deref() {
            let info = docker.info().await.map_err(failure)?;
            if info.id.as_deref() != Some(expected) {
                return Err(Failure::Unavailable);
            }
        }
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
        let processes = observed_agents(&docker, &id).await.unwrap_or_default();
        if query
            .agent
            .is_some_and(|a| Some(a) != entry && !processes.iter().any(|(seen, _)| *seen == a))
        {
            return Err(Failure::Unavailable);
        }
        let agent = query.agent.or(entry);
        let source = if agent.is_some() && agent == entry {
            Some("Container entrypoint")
        } else if agent.is_some() {
            Some("Process seen")
        } else if hint.is_some() {
            Some("Configured image")
        } else {
            None
        };
        let _image_hint = hint;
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
            profile: None,
            profile_options: vec![],
            settings: vec![],
            settings_checked: false,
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
        let users = Some(
            processes
                .iter()
                .filter(|(seen, _)| *seen == agent)
                .filter_map(|(_, user)| user.clone())
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .collect::<Vec<_>>(),
        );
        let configured = config
            .and_then(|c| c.user.as_deref())
            .and_then(|s| s.split(':').next())
            .filter(|s| !s.is_empty());
        let mut options = users.unwrap_or_default();
        if options.is_empty() {
            if let Some(user) = configured {
                options.push(user.to_owned());
            }
        }
        result.profile_options = options.clone();
        let user = match query.profile.as_deref() {
            Some(user) if options.iter().any(|u| u == user) => Some(user),
            Some(_) => return Err(Failure::Unsupported),
            None if options.len() > 1 => {
                result.session_status = "selection_required";
                return Ok(Json(result).into_response());
            }
            None => options.first().map(String::as_str),
        };
        let profile = passport_settings::resolve_profile(
            &docker,
            &id,
            agent,
            user,
            configured,
            config.and_then(|c| c.env.as_ref()),
        )
        .await;
        if query.settings != Some(false) {
            result.settings = tokio::time::timeout(
                Duration::from_secs(8),
                passport_settings::read_settings(&docker, &id, agent, &profile),
            )
            .await
            .unwrap_or_else(|_| passport_settings::timed_out(agent, &profile));
            result.settings_checked = true;
        }
        if !profile.verified && user.is_some_and(|u| u != "agent") {
            result.profile = Some(profile);
            result.session_status = "discovery_unavailable";
            return Ok(Json(result).into_response());
        }
        let config_home = profile.config_home.clone().unwrap_or_else(|| match agent {
            Agent::Codex => "/home/agent/.codex".into(),
            _ => "/home/agent/.claude".into(),
        });
        result.profile = Some(profile);
        let files = match discover_files(&docker, &id, agent, started_ms, &config_home).await {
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
                title: None,
                workspace: None,
                metadata_checked: false,
            });
        }
        result.session_count = session_ids.len() + unidentified;
        if query.catalog == Some(true) {
            use futures_util::{StreamExt, stream};
            let paths: Vec<_> = files
                .iter()
                .take(96)
                .map(|file| SessionFile {
                    path: file.path.clone(),
                    modified_ms: file.modified_ms,
                    size: file.size,
                    during_run: file.during_run,
                })
                .collect();
            let docker_ref = &docker;
            let engine_ref = query.engine.as_deref().unwrap_or("");
            let id_ref = &id;
            let start_owned = result.started_at.clone();
            let start_ref = start_owned.as_deref();
            let work = stream::iter(paths.into_iter().map(|file| async move {
                let data = tokio::time::timeout(
                    Duration::from_secs(2),
                    cached_header(docker_ref, engine_ref, id_ref, start_ref, &file, agent),
                )
                .await
                .ok()
                .flatten();
                (file_key(&file), data)
            }))
            .buffer_unordered(8);
            futures_util::pin_mut!(work);
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            let mut headers = vec![];
            while let Ok(Some(row)) = tokio::time::timeout_at(deadline, work.next()).await {
                headers.push(row);
            }
            for (key, data) in headers {
                if let Some(entry) = result.session_files.iter_mut().find(|e| e.key == key) {
                    if let Some((title, workspace)) = data {
                        entry.title = title;
                        entry.workspace = workspace;
                        entry.metadata_checked = true;
                    }
                }
            }
            result.session_status = if files.is_empty() {
                "no_session"
            } else {
                "catalog"
            };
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
            return Ok(Json(result).into_response());
        }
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
        let files = parse_files(
            input,
            Agent::Codex,
            Some(15000),
            "/home/agent/.codex/sessions",
        );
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

#[derive(Deserialize)]
pub(crate) struct MemoryQuery {
    selection: String,
    agent: Agent,
    engine: String,
    profile: Option<String>,
    action: String,
    key: Option<String>,
    revision: Option<String>,
}

// Resolve the selected session and verified profile again for every request.
// File paths and revision expressions are never accepted from the browser.
pub(crate) async fn memory(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    Query(query): Query<MemoryQuery>,
) -> Result<Json<super::session_memory::MemoryResponse>, Failure> {
    if !valid_id(&id)
        || !matches!(query.agent, Agent::Codex | Agent::Claude)
        || query.engine.is_empty()
        || query.selection.len() != 16
        || !query
            .selection
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || !matches!(query.action.as_str(), "list" | "content" | "history")
    {
        return Err(Failure::Unsupported);
    }
    let docker = connect(app.endpoint.as_deref().map_err(|e| *e)?)?;
    tokio::time::timeout(Duration::from_secs(25), async {
        let docker = docker.negotiate_version().await.map_err(failure)?;
        super::verify_engine(&docker, Some(&query.engine)).await?;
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
        let state = detail.state.as_ref();
        if state.and_then(|s| s.running) != Some(true) || state.and_then(|s| s.paused) == Some(true)
        {
            return Err(Failure::Unavailable);
        }
        let config = detail.config.as_ref();
        let entry = config
            .and_then(|c| c.entrypoint.as_ref())
            .and_then(|e| e.first())
            .and_then(|s| agent_name(s));
        let processes = observed_agents(&docker, &id).await.unwrap_or_default();
        if entry != Some(query.agent) && !processes.iter().any(|(agent, _)| *agent == query.agent) {
            return Err(Failure::Unavailable);
        }
        let configured = config
            .and_then(|c| c.user.as_deref())
            .and_then(|s| s.split(':').next())
            .filter(|s| !s.is_empty());
        let mut users: Vec<String> = processes
            .iter()
            .filter(|(agent, _)| *agent == query.agent)
            .filter_map(|(_, user)| user.clone())
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect();
        if users.is_empty() {
            if let Some(user) = configured {
                users.push(user.to_owned());
            }
        }
        let user = match query.profile.as_deref() {
            Some(user) if users.iter().any(|u| u == user) => Some(user),
            Some(_) => return Err(Failure::Unsupported),
            None if users.len() > 1 => return Err(Failure::Unsupported),
            None => users.first().map(String::as_str),
        };
        let profile = passport_settings::resolve_profile(
            &docker,
            &id,
            query.agent,
            user,
            configured,
            config.and_then(|c| c.env.as_ref()),
        )
        .await;
        if !profile.verified {
            return Err(Failure::Denied);
        }
        let started_ms = state
            .and_then(|s| s.started_at.as_deref())
            .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
            .and_then(|t| u64::try_from(t.timestamp_millis()).ok());
        let config_home = profile.config_home.as_deref().ok_or(Failure::Unsupported)?;
        let files = discover_files(&docker, &id, query.agent, started_ms, config_home).await?;
        let mut selected = files
            .iter()
            .filter(|file| file_key(file) == query.selection);
        let file = selected.next().ok_or(Failure::Removed)?;
        if selected.next().is_some() {
            return Err(Failure::Unsupported);
        }
        let session_id = filename_session_id(file).ok_or(Failure::Unsupported)?;
        let (_, cwd) =
            session_header(&docker, &id, &file.path, query.agent, Some(&session_id)).await?;
        let cwd = cwd.ok_or(Failure::Unsupported)?;
        super::session_memory::respond(
            &docker,
            &id,
            query.agent,
            &profile,
            &cwd,
            &file.path,
            &query.action,
            query.key.as_deref(),
            query.revision.as_deref(),
        )
        .await
        .map(Json)
    })
    .await
    .map_err(|_| Failure::Unavailable)?
}
