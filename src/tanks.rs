use super::{App, EngineQuery, Failure, connect, failure, valid_id, verify_engine};
use axum::{
    Json,
    extract::{Path, Query, State},
};
use bollard::{
    Docker, models::ContainerInspectResponse, query_parameters::InspectContainerOptions,
};
use serde::Serialize;
use std::{
    collections::{BTreeSet, hash_map::DefaultHasher},
    hash::{Hash, Hasher},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use super::passport::{Agent, agent_name, image_agent};

fn now() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn text(value: &str, max: usize) -> Option<String> {
    (!value.is_empty() && value.len() <= max && !value.chars().any(char::is_control))
        .then(|| value.to_owned())
}

async fn inspect(
    app: &App,
    id: &str,
    engine: Option<&str>,
) -> Result<(Docker, ContainerInspectResponse), Failure> {
    if !valid_id(id) {
        return Err(Failure::Removed);
    }
    let docker = connect(app.endpoint.as_deref().map_err(|error| *error)?)?;
    let docker = docker.negotiate_version().await.map_err(failure)?;
    verify_engine(&docker, engine).await?;
    let detail = docker
        .inspect_container(id, None::<InspectContainerOptions>)
        .await
        .map_err(failure)?;
    if detail.id.as_deref() != Some(id) {
        return Err(Failure::Removed);
    }
    Ok((docker, detail))
}

fn running(detail: &ContainerInspectResponse) -> bool {
    detail.state.as_ref().and_then(|s| s.running) == Some(true)
        && detail.state.as_ref().and_then(|s| s.paused) != Some(true)
}

fn entry_agent(detail: &ContainerInspectResponse) -> Option<Agent> {
    detail
        .config
        .as_ref()
        .and_then(|c| c.entrypoint.as_ref())
        .and_then(|entry| entry.first())
        .and_then(|s| agent_name(s))
}

#[derive(Clone, Serialize)]
pub(crate) struct Target {
    agent: Agent,
    evidence: &'static str,
}

#[derive(Serialize)]
pub(crate) struct Discovery {
    id: String,
    checked_ms: u128,
    outcome: &'static str,
    targets: Vec<Target>,
    image_hint: Option<Agent>,
}

fn supported(agent: Agent) -> bool {
    matches!(agent, Agent::Codex | Agent::Claude)
}

fn discovery(id: &str, detail: &ContainerInspectResponse) -> Discovery {
    let entry = entry_agent(detail);
    let hint = detail
        .config
        .as_ref()
        .and_then(|c| c.image.as_deref())
        .and_then(image_agent);
    let targets = entry
        .filter(|a| supported(*a))
        .map(|agent| Target {
            agent,
            evidence: "Entrypoint",
        })
        .into_iter()
        .collect::<Vec<_>>();
    let outcome = if !running(detail) {
        "stopped"
    } else if !targets.is_empty() {
        "confirmed"
    } else if entry.is_some() {
        "unsupported"
    } else if hint.is_some() {
        "hint"
    } else {
        "unknown"
    };
    Discovery {
        id: id.into(),
        checked_ms: now(),
        outcome,
        targets,
        image_hint: hint,
    }
}

pub(crate) async fn discover(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    Query(query): Query<EngineQuery>,
) -> Result<Json<Discovery>, Failure> {
    tokio::time::timeout(Duration::from_secs(8), async {
        let (_, detail) = inspect(&app, &id, query.engine.as_deref()).await?;
        Ok(Json(discovery(&id, &detail)))
    })
    .await
    .map_err(|_| Failure::Unavailable)?
}

// Process inspection is only performed on request. Names come from Docker top's
// command-name column and never from process arguments.
async fn process_agents(docker: &Docker, id: &str) -> Option<Vec<Agent>> {
    use super::observe::{Source, processes};
    let Source::Available(rows) = processes(docker, id).await else {
        return None;
    };
    let mut agents = Vec::new();
    for row in rows {
        if let Some(agent) = agent_name(&row.name).filter(|a| supported(*a)) {
            if !agents.contains(&agent) {
                agents.push(agent);
            }
        }
    }
    Some(agents)
}

// Associate a harness with the accounts observed in Docker's process list.
pub(crate) async fn profile_users(docker: &Docker, id: &str, agent: Agent) -> Option<Vec<String>> {
    use super::observe::{Source, processes};
    let Source::Available(rows) = processes(docker, id).await else {
        return None;
    };
    let mut users = BTreeSet::new();
    for row in rows {
        if agent_name(&row.name) == Some(agent) {
            if let Some(user) = row.user {
                users.insert(user);
            }
        }
    }
    Some(users.into_iter().collect())
}

pub(crate) async fn checked_process_agent(docker: &Docker, id: &str, agent: Agent) -> bool {
    process_agents(docker, id)
        .await
        .is_some_and(|agents| agents.contains(&agent))
}

pub(crate) async fn check(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    Query(query): Query<EngineQuery>,
) -> Result<Json<Discovery>, Failure> {
    tokio::time::timeout(Duration::from_secs(8), async {
        let (docker, detail) = inspect(&app, &id, query.engine.as_deref()).await?;
        let mut result = discovery(&id, &detail);
        if !running(&detail) {
            return Ok(Json(result));
        }
        let agents = process_agents(&docker, &id)
            .await
            .ok_or(Failure::Unavailable)?;
        let after = docker
            .inspect_container(&id, None::<InspectContainerOptions>)
            .await
            .map_err(failure)?;
        if after.id.as_deref() != Some(&id)
            || after.state.as_ref().and_then(|s| s.started_at.as_ref())
                != detail.state.as_ref().and_then(|s| s.started_at.as_ref())
            || !running(&after)
        {
            return Err(Failure::Unavailable);
        }
        for agent in agents {
            if !result.targets.iter().any(|target| target.agent == agent) {
                result.targets.push(Target {
                    agent,
                    evidence: "Process seen",
                });
            }
        }
        if !result.targets.is_empty() {
            result.outcome = "confirmed";
        }
        result.checked_ms = now();
        Ok(Json(result))
    })
    .await
    .map_err(|_| Failure::Unavailable)?
}

#[derive(Serialize)]
struct Mount {
    key: String,
    kind: Option<String>,
    destination: Option<String>,
    writable: Option<bool>,
    volume: Option<String>,
}
#[derive(Serialize)]
struct Network {
    name: String,
    ipv4: Option<String>,
    ipv6: Option<String>,
}
#[derive(Serialize)]
struct Binding {
    host: Option<String>,
    host_port: Option<String>,
    container_port: String,
    protocol: String,
}
#[derive(Serialize)]
pub(crate) struct Details {
    id: String,
    checked_ms: u128,
    overview: super::observe::Overview,
    platform: Option<String>,
    working_dir: Option<String>,
    pids_limit: Option<i64>,
    cap_add: Option<Vec<String>>,
    cap_drop: Option<Vec<String>>,
    security_options: Option<Vec<String>>,
    env_names: Option<Vec<String>>,
    env_count: Option<usize>,
    mounts: Option<Vec<Mount>>,
    mount_count: Option<usize>,
    networks: Option<Vec<Network>>,
    network_count: Option<usize>,
    bindings: Option<Vec<Binding>>,
    binding_count: Option<usize>,
}

fn mount_key(m: &bollard::models::MountPoint) -> String {
    let mut hash = DefaultHasher::new();
    m.destination.hash(&mut hash);
    m.typ.as_ref().map(ToString::to_string).hash(&mut hash);
    format!("{:016x}", hash.finish())
}

fn capabilities(values: &Option<Vec<String>>) -> Option<Vec<String>> {
    const KNOWN: &[&str] = &[
        "ALL",
        "AUDIT_CONTROL",
        "AUDIT_READ",
        "AUDIT_WRITE",
        "BLOCK_SUSPEND",
        "BPF",
        "CHECKPOINT_RESTORE",
        "CHOWN",
        "DAC_OVERRIDE",
        "DAC_READ_SEARCH",
        "FOWNER",
        "FSETID",
        "IPC_LOCK",
        "IPC_OWNER",
        "KILL",
        "LEASE",
        "LINUX_IMMUTABLE",
        "MAC_ADMIN",
        "MAC_OVERRIDE",
        "MKNOD",
        "NET_ADMIN",
        "NET_BIND_SERVICE",
        "NET_BROADCAST",
        "NET_RAW",
        "PERFMON",
        "SETFCAP",
        "SETGID",
        "SETPCAP",
        "SETUID",
        "SYS_ADMIN",
        "SYS_BOOT",
        "SYS_CHROOT",
        "SYS_MODULE",
        "SYS_NICE",
        "SYS_PACCT",
        "SYS_PTRACE",
        "SYS_RAWIO",
        "SYS_RESOURCE",
        "SYS_TIME",
        "SYS_TTY_CONFIG",
        "SYSLOG",
        "WAKE_ALARM",
    ];
    values.as_ref().map(|values| {
        let mut out = BTreeSet::new();
        for value in values {
            let normalized = value.to_ascii_uppercase();
            let name = normalized.strip_prefix("CAP_").unwrap_or(&normalized);
            if KNOWN.contains(&name) {
                out.insert(name.to_owned());
            }
        }
        out.into_iter().collect()
    })
}

pub(crate) async fn details(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    Query(query): Query<EngineQuery>,
) -> Result<Json<Details>, Failure> {
    tokio::time::timeout(Duration::from_secs(8), async {
        let (docker, detail) = inspect(&app, &id, query.engine.as_deref()).await?;
        let platform = if let Some(image_id) = detail.image.as_deref().filter(|id| {
            id.strip_prefix("sha256:")
                .is_some_and(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
        }) {
            tokio::time::timeout(Duration::from_secs(2), docker.inspect_image(image_id))
                .await
                .ok()
                .and_then(Result::ok)
                .and_then(|image| {
                    image
                        .os
                        .as_deref()
                        .and_then(|os| text(os, 64))
                        .zip(
                            image
                                .architecture
                                .as_deref()
                                .and_then(|arch| text(arch, 64)),
                        )
                        .map(|(os, arch)| format!("{os} / {arch}"))
                })
        } else {
            None
        };
        let config = detail.config.as_ref();
        let host = detail.host_config.as_ref();
        let working_dir = config
            .and_then(|c| c.working_dir.as_deref())
            .and_then(|s| text(s, 1024));
        let env_all = config.and_then(|c| c.env.as_ref()).map(|env| {
            env.iter()
                .filter_map(|v| {
                    let name = v.split('=').next()?;
                    (name.len() <= 128
                        && !name.is_empty()
                        && name.bytes().enumerate().all(|(i, b)| {
                            b == b'_' || b.is_ascii_alphabetic() || (i > 0 && b.is_ascii_digit())
                        }))
                    .then(|| name.to_owned())
                })
                .collect::<BTreeSet<_>>()
        });
        let env_count = env_all.as_ref().map(BTreeSet::len);
        let env_names = env_all.map(|names| names.into_iter().take(256).collect());
        let mount_count = detail.mounts.as_ref().map(Vec::len);
        let mounts = detail.mounts.as_ref().map(|mounts| {
            mounts
                .iter()
                .take(128)
                .map(|m| Mount {
                    key: mount_key(m),
                    kind: m.typ.as_ref().map(ToString::to_string),
                    destination: m.destination.as_deref().and_then(|s| text(s, 1024)),
                    writable: m.rw,
                    volume: m.name.as_deref().and_then(|s| text(s, 256)),
                })
                .collect()
        });
        let network_map = detail
            .network_settings
            .as_ref()
            .and_then(|n| n.networks.as_ref());
        let network_count = network_map.map(|n| n.len());
        let networks = network_map.map(|map| {
            let mut rows: Vec<_> = map
                .iter()
                .filter_map(|(name, n)| {
                    Some(Network {
                        name: text(name, 256)?,
                        ipv4: n.ip_address.as_deref().and_then(|s| text(s, 128)),
                        ipv6: n.global_ipv6_address.as_deref().and_then(|s| text(s, 128)),
                    })
                })
                .collect();
            rows.sort_by(|a, b| a.name.cmp(&b.name));
            rows.truncate(64);
            rows
        });
        let port_map = detail
            .network_settings
            .as_ref()
            .and_then(|n| n.ports.as_ref());
        let mut all_bindings = Vec::new();
        if let Some(map) = port_map {
            for (port, entries) in map {
                let Some((number, protocol)) = port.split_once('/') else {
                    continue;
                };
                if number.parse::<u16>().is_err() || !matches!(protocol, "tcp" | "udp" | "sctp") {
                    continue;
                }
                for entry in entries.iter().flatten() {
                    all_bindings.push(Binding {
                        host: entry.host_ip.as_deref().and_then(|s| text(s, 128)),
                        host_port: entry.host_port.as_deref().and_then(|s| text(s, 16)),
                        container_port: number.into(),
                        protocol: protocol.into(),
                    });
                }
            }
        }
        all_bindings.sort_by(|a, b| {
            (&a.container_port, &a.host, &a.host_port, &a.protocol).cmp(&(
                &b.container_port,
                &b.host,
                &b.host_port,
                &b.protocol,
            ))
        });
        let binding_count = port_map.map(|_| all_bindings.len());
        all_bindings.truncate(128);
        let security_options = host.and_then(|h| h.security_opt.as_ref()).map(|opts| {
            let mut out = BTreeSet::new();
            for opt in opts {
                let name = opt.split([':', '=']).next().unwrap_or_default();
                if matches!(
                    name,
                    "no-new-privileges" | "seccomp" | "apparmor" | "label" | "systempaths"
                ) {
                    out.insert(name.to_owned());
                }
            }
            out.into_iter().collect()
        });
        Ok(Json(Details {
            id,
            checked_ms: now(),
            overview: detail.clone().into(),
            platform,
            working_dir,
            pids_limit: host.and_then(|h| h.pids_limit).filter(|n| *n > 0),
            cap_add: capabilities(&host.and_then(|h| h.cap_add.clone())),
            cap_drop: capabilities(&host.and_then(|h| h.cap_drop.clone())),
            security_options,
            env_names,
            env_count,
            mounts,
            mount_count,
            networks,
            network_count,
            bindings: port_map.map(|_| all_bindings),
            binding_count,
        }))
    })
    .await
    .map_err(|_| Failure::Unavailable)?
}

#[derive(Serialize)]
pub(crate) struct MountPath {
    path: String,
}

pub(crate) async fn mount_path(
    State(app): State<Arc<App>>,
    Path((id, key)): Path<(String, String)>,
    Query(query): Query<EngineQuery>,
) -> Result<Json<MountPath>, Failure> {
    if key.len() != 16 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(Failure::Unsupported);
    }
    tokio::time::timeout(Duration::from_secs(8), async {
        let (_, detail) = inspect(&app, &id, query.engine.as_deref()).await?;
        let source = detail
            .mounts
            .as_ref()
            .and_then(|mounts| {
                mounts.iter().find(|m| {
                    m.typ.as_ref().is_some_and(|t| t.to_string() == "bind") && mount_key(m) == key
                })
            })
            .and_then(|m| m.source.as_deref())
            .and_then(|s| text(s, 4096))
            .ok_or(Failure::Removed)?;
        Ok(Json(MountPath { path: source }))
    })
    .await
    .map_err(|_| Failure::Unavailable)?
}
