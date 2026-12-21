mod log_tail;

use super::{App, Failure, connect, failure, local_socket, valid_id};
use axum::{
    Json,
    extract::{Path, Query, State},
};
use bollard::{Docker, models::ContainerInspectResponse, query_parameters::*};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::{
    sync::{Arc, LazyLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const LOG_BYTES: usize = 64 * 1024;
const RECORD_BYTES: usize = 2048;

fn timestamp(text: Option<String>) -> Option<String> {
    text.filter(|value| {
        !value.starts_with("0001-") && chrono::DateTime::parse_from_rfc3339(value).is_ok()
    })
}

fn now() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn clipped(text: &str, limit: usize) -> &str {
    &text[..text.floor_char_boundary(limit.min(text.len()))]
}

static SECRET: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
    r#"(?i)(authorization|bearer|password|passwd|api[_-]?key|access[_-]?token|token|secret|credential|cookie|private[_-]?key|synthetic[_-]?sensitive)[^\r\n]*|(?:sk-|ghp_|github_pat_|AKIA)[A-Za-z0-9_-]+|https?://[^\s/@]+:[^\s/@]+@"#
).unwrap()
});

fn sanitize(input: &[u8]) -> (String, bool) {
    // Withhold the complete record on control sequences or encoding ambiguity.
    // This also prevents controls from splitting a sensitive marker.
    let content = input.strip_suffix(b"\r\n").unwrap_or(input);
    if content
        .iter()
        .any(|byte| *byte < 32 && !matches!(*byte, b'\t' | b'\n') || *byte == 127)
    {
        return ("[control sequence withheld]".into(), false);
    }
    let Ok(text) = std::str::from_utf8(input) else {
        return ("[invalid UTF-8 withheld]".into(), false);
    };
    if text.chars().any(|c| {
        c.is_control() && !matches!(c, '\t' | '\r' | '\n')
            || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    }) {
        return ("[control sequence withheld]".into(), false);
    }
    if text.len() > RECORD_BYTES {
        return ("[oversized record withheld]".into(), true);
    }
    (
        SECRET
            .replace_all(text.trim_end_matches(['\n', '\r']), "[redacted]")
            .into_owned(),
        false,
    )
}

#[derive(Deserialize)]
pub(crate) struct Sources {
    logs: Option<bool>,
    processes: Option<bool>,
    metrics: Option<bool>,
    engine: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct Sample {
    observed_ms: u128,
    overview: Overview,
    logs: Option<Source<Logs>>,
    processes: Option<Source<Vec<Process>>>,
    metrics: Option<Source<Metrics>>,
}

#[derive(Serialize)]
#[serde(tag = "status", content = "data", rename_all = "snake_case")]
pub(crate) enum Source<T> {
    Available(T),
    Unavailable,
    Interrupted,
}

#[derive(Serialize)]
pub(crate) struct Overview {
    created_at: Option<String>,
    started_at: Option<String>,
    finished_at: Option<String>,
    state: Option<String>,
    restart_count: Option<i64>,
    memory_limit: Option<i64>,
    cpu_limit: Option<f64>,
    logging_driver: Option<String>,
    tty: Option<bool>,
    network_mode: Option<String>,
    networks: Option<Vec<String>>,
    mounts: Option<Vec<Mount>>,
    runtime_user: Option<String>,
    privileged: Option<bool>,
    readonly_root: Option<bool>,
    no_new_privileges: Option<bool>,
    drop_all_capabilities: Option<bool>,
    workspace_mounted: Option<bool>,
    workspace_writable: Option<bool>,
}

#[derive(Serialize)]
struct Mount {
    kind: Option<String>,
    writable: Option<bool>,
}

impl From<ContainerInspectResponse> for Overview {
    fn from(detail: ContainerInspectResponse) -> Self {
        let host = detail.host_config.as_ref();
        let workspace_mount = detail.mounts.as_ref().and_then(|mounts| {
            mounts
                .iter()
                .find(|mount| mount.destination.as_deref() == Some("/workspace"))
        });
        Self {
            runtime_user: detail
                .config
                .as_ref()
                .and_then(|config| config.user.as_ref())
                .filter(|user| {
                    user.len() <= 64
                        && user
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b":_-".contains(&b))
                })
                .cloned(),
            privileged: host.and_then(|h| h.privileged),
            readonly_root: host.and_then(|h| h.readonly_rootfs),
            no_new_privileges: host.and_then(|h| h.security_opt.as_ref()).map(|opts| {
                opts.iter()
                    .any(|opt| opt == "no-new-privileges" || opt == "no-new-privileges:true")
            }),
            drop_all_capabilities: host
                .and_then(|h| h.cap_drop.as_ref())
                .map(|caps| caps.iter().any(|cap| cap.eq_ignore_ascii_case("all"))),
            workspace_mounted: detail.mounts.as_ref().map(|_| workspace_mount.is_some()),
            workspace_writable: workspace_mount.and_then(|mount| mount.rw),
            created_at: timestamp(detail.created),
            started_at: timestamp(
                detail
                    .state
                    .as_ref()
                    .and_then(|state| state.started_at.clone()),
            ),
            finished_at: timestamp(
                detail
                    .state
                    .as_ref()
                    .and_then(|state| state.finished_at.clone()),
            ),
            state: detail
                .state
                .and_then(|state| state.status)
                .map(|state| state.to_string()),
            restart_count: detail.restart_count,
            memory_limit: host.and_then(|h| h.memory).filter(|n| *n > 0),
            cpu_limit: host.and_then(|h| {
                h.nano_cpus
                    .filter(|n| *n > 0)
                    .map(|n| n as f64 / 1e9)
                    .or_else(|| {
                        h.cpu_quota
                            .filter(|n| *n > 0)
                            .zip(h.cpu_period.filter(|n| *n > 0))
                            .map(|(quota, period)| quota as f64 / period as f64)
                    })
            }),
            logging_driver: host
                .and_then(|h| h.log_config.as_ref())
                .and_then(|log| log.typ.clone()),
            tty: detail.config.and_then(|config| config.tty),
            network_mode: host.and_then(|h| h.network_mode.as_ref()).map(|mode| {
                if mode.starts_with("container:") {
                    "shared container network".into()
                } else {
                    clipped(mode, 256).into()
                }
            }),
            networks: detail
                .network_settings
                .and_then(|n| n.networks)
                .map(|networks| {
                    let mut names: Vec<_> = networks
                        .keys()
                        .map(|name| clipped(name, 256).to_owned())
                        .collect();
                    names.sort();
                    names.truncate(64);
                    names
                }),
            mounts: detail.mounts.map(|mounts| {
                mounts
                    .into_iter()
                    .take(128)
                    .map(|m| Mount {
                        kind: m.typ.map(|t| t.to_string()),
                        writable: m.rw,
                    })
                    .collect()
            }),
        }
    }
}

#[derive(Serialize)]
struct Logs {
    records: Vec<Log>,
    limited: bool,
}

#[derive(Serialize)]
struct Log {
    stream: &'static str,
    source_at: Option<String>,
    text: String,
    truncated: bool,
}

fn log_record(bytes: &[u8], stream: &'static str) -> Log {
    let (source_at, payload) = bytes
        .iter()
        .position(|b| *b == b' ')
        .filter(|i| *i <= 40)
        .and_then(|i| {
            timestamp(std::str::from_utf8(&bytes[..i]).ok().map(str::to_owned))
                .map(|t| (t, &bytes[i + 1..]))
        })
        .map_or((None, bytes), |(t, payload)| (Some(t), payload));
    // A partial Docker frame can divide a sensitive key from its value.
    let (text, truncated) = if source_at.is_some() && payload.ends_with(b"\n") {
        sanitize(payload)
    } else {
        ("[partial record withheld]".into(), true)
    };
    Log {
        stream,
        source_at,
        text,
        truncated,
    }
}

async fn logs(socket: &str, id: &str, overview: &Overview) -> Source<Logs> {
    if overview.logging_driver.as_deref() == Some("none") {
        return Source::Unavailable;
    }
    match log_tail::read(socket, id, overview.tty).await {
        Ok(logs) => Source::Available(logs),
        Err(_) => Source::Unavailable,
    }
}

#[derive(Serialize)]
pub(crate) struct Process {
    pid: u32,
    parent: Option<u32>,
    pub(crate) name: String,
    state: Option<String>,
    started: Option<String>,
    pub(crate) user: Option<String>,
}

fn parse_processes(titles: &[String], rows: Vec<Vec<String>>) -> Option<Vec<Process>> {
    // Linux procps columns requested explicitly. Never fall back to full arguments.
    let column = |title| titles.iter().position(|candidate| candidate == title);
    let (pid, command) = (
        column("PID")?,
        column("COMMAND").or_else(|| column("COMM"))?,
    );
    if rows.len() > 512 {
        return None;
    }
    rows.into_iter()
        .map(|row| {
            let value = |column: Option<usize>| column.and_then(|i| row.get(i));
            Some(Process {
                pid: row.get(pid)?.parse().ok()?,
                parent: value(column("PPID")).and_then(|v| v.parse().ok()),
                name: sanitize(clipped(row.get(command)?, 128).as_bytes()).0,
                state: value(column("STAT"))
                    .or_else(|| value(column("S")))
                    .map(|v| clipped(v, 16).into()),
                started: value(column("STARTED")).map(|v| clipped(v, 40).into()),
                user: value(column("USER"))
                    .or_else(|| value(column("UID")))
                    .filter(|v| {
                        v.len() <= 64
                            && v.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b":_-".contains(&b))
                    })
                    .cloned(),
            })
        })
        .collect()
}

pub(crate) async fn processes(docker: &Docker, id: &str) -> Source<Vec<Process>> {
    // Docker splits top rows on whitespace, keeping the rest in the last column.
    // Keep lstart last because its date contains spaces.
    let options = TopOptionsBuilder::default()
        .ps_args("-eo pid,ppid,stat,user,comm,lstart")
        .build();
    match docker.top_processes(id, Some(options)).await {
        Ok(top) => parse_processes(
            &top.titles.unwrap_or_default(),
            top.processes.unwrap_or_default(),
        )
        .map_or(Source::Unavailable, Source::Available),
        Err(_) => {
            let fallback = TopOptionsBuilder::default()
                .ps_args("-eo pid,ppid,stat,comm,lstart")
                .build();
            match docker.top_processes(id, Some(fallback)).await {
                Ok(top) => parse_processes(
                    &top.titles.unwrap_or_default(),
                    top.processes.unwrap_or_default(),
                )
                .map_or(Source::Unavailable, Source::Available),
                Err(_) => Source::Unavailable,
            }
        }
    }
}

#[derive(Serialize)]
struct Metrics {
    source_at: Option<String>,
    cpu_percent: Option<f64>,
    memory: Option<u64>,
    memory_limit: Option<u64>,
    rx: Option<u64>,
    tx: Option<u64>,
    block_read: Option<u64>,
    block_write: Option<u64>,
    pids: Option<u64>,
}

fn cpu_percent(used: u64, previous: u64, system: u64, old_system: u64, cores: u32) -> Option<f64> {
    let elapsed = system.checked_sub(old_system)?;
    let used = used.checked_sub(previous)?;
    (elapsed > 0 && cores > 0).then(|| used as f64 / elapsed as f64 * f64::from(cores) * 100.0)
}

async fn metrics(docker: &Docker, id: &str) -> Source<Metrics> {
    let mut stream = docker.stats(
        id,
        Some(StatsOptionsBuilder::default().stream(false).build()),
    );
    let Some(Ok(stats)) = stream.next().await else {
        return Source::Unavailable;
    };
    let cpu = stats.cpu_stats.as_ref();
    let previous = stats.precpu_stats.as_ref();
    let percent = || {
        let (cpu, previous) = (cpu?, previous?);
        cpu_percent(
            cpu.cpu_usage.as_ref()?.total_usage?,
            previous.cpu_usage.as_ref()?.total_usage?,
            cpu.system_cpu_usage?,
            previous.system_cpu_usage?,
            cpu.online_cpus?,
        )
    };
    let network = |read: bool| {
        stats
            .networks
            .as_ref()?
            .values()
            .try_fold(0_u64, |sum, value| {
                sum.checked_add(if read {
                    value.rx_bytes?
                } else {
                    value.tx_bytes?
                })
            })
    };
    let block = |direction: &str| {
        let mut values = stats
            .blkio_stats
            .as_ref()?
            .io_service_bytes_recursive
            .as_ref()?
            .iter()
            .filter(|entry| {
                entry
                    .op
                    .as_deref()
                    .is_some_and(|op| op.eq_ignore_ascii_case(direction))
            })
            .peekable();
        values.peek()?;
        values.try_fold(0_u64, |sum, entry| sum.checked_add(entry.value?))
    };
    Source::Available(Metrics {
        source_at: timestamp(stats.read),
        cpu_percent: percent(),
        memory: stats.memory_stats.as_ref().and_then(|m| m.usage),
        memory_limit: stats
            .memory_stats
            .and_then(|m| m.limit)
            .filter(|limit| *limit > 0),
        rx: network(true),
        tx: network(false),
        block_read: block("read"),
        block_write: block("write"),
        pids: stats.pids_stats.and_then(|p| p.current),
    })
}

async fn overview(docker: &Docker, id: &str) -> Result<Overview, Failure> {
    let detail = docker
        .inspect_container(id, None::<InspectContainerOptions>)
        .await
        .map_err(failure)?;
    if detail.id.as_deref() != Some(id) {
        return Err(Failure::Removed);
    }
    Ok(detail.into())
}

async fn collect<T>(enabled: bool, read: impl Future<Output = Source<T>>) -> Option<Source<T>> {
    if !enabled {
        return None;
    }
    Some(
        tokio::time::timeout(Duration::from_secs(4), read)
            .await
            .unwrap_or(Source::Interrupted),
    )
}

pub(crate) async fn sample(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    Query(sources): Query<Sources>,
) -> Result<Json<Sample>, Failure> {
    if !valid_id(&id) {
        return Err(Failure::Removed);
    }
    let endpoint = app.endpoint.as_deref().map_err(|error| *error)?;
    let docker = connect(endpoint)?;
    let socket = local_socket(endpoint)?;
    let docker = tokio::time::timeout(Duration::from_secs(4), docker.negotiate_version())
        .await
        .map_err(|_| Failure::Unavailable)?
        .map_err(failure)?;
    super::verify_engine(&docker, sources.engine.as_deref()).await?;
    let before = overview(&docker, &id).await?;
    let running = before.state.as_deref() == Some("running");
    let (mut logs, mut processes, mut metrics) = tokio::join!(
        collect(sources.logs == Some(true), logs(socket, &id, &before)),
        collect(sources.processes == Some(true), async {
            if running {
                processes(&docker, &id).await
            } else {
                Source::Unavailable
            }
        }),
        collect(sources.metrics == Some(true), async {
            if running {
                metrics(&docker, &id).await
            } else {
                Source::Unavailable
            }
        }),
    );
    let interval = (before.started_at.clone(), before.state.clone());
    let after = if logs.is_some() || processes.is_some() || metrics.is_some() {
        overview(&docker, &id).await?
    } else {
        before
    };
    if (after.started_at.clone(), after.state.clone()) != interval {
        logs = logs.map(|_| Source::Interrupted);
        processes = processes.map(|_| Source::Interrupted);
        metrics = metrics.map(|_| Source::Interrupted);
    }
    Ok(Json(Sample {
        observed_ms: now(),
        overview: after,
        logs,
        processes,
        metrics,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_masks_sensitive_values() {
        let (text, truncated) = sanitize(b"password=SYNTHETIC_CANARY\n");
        assert_eq!(text, "[redacted]");
        assert!(!truncated);
    }

    #[test]
    fn log_withholds_ansi_and_invalid_utf8() {
        assert_eq!(sanitize(b"\x1b[31mhello").0, "[control sequence withheld]");
        assert_eq!(sanitize(&[255]).0, "[invalid UTF-8 withheld]");
    }

    #[test]
    fn log_withholds_partial_and_oversized_output() {
        assert!(log_record(b"incomplete secret fragment", "stdout").truncated);
        assert!(sanitize(&vec![b'a'; RECORD_BYTES + 1]).1);
    }

    #[test]
    fn log_preserves_valid_timestamp_and_stream() {
        let row = log_record(b"2026-01-01T00:00:00.123Z hello\n", "stderr");
        assert_eq!(row.source_at.as_deref(), Some("2026-01-01T00:00:00.123Z"));
        assert_eq!(row.stream, "stderr");
        assert_eq!(row.text, "hello");
        assert!(timestamp(Some("0001-01-01T00:00:00Z".into())).is_none());
        assert!(timestamp(Some("invalid".into())).is_none());
    }

    #[test]
    fn process_columns_preserve_missing_parent() {
        let titles = ["COMMAND".into(), "PID".into(), "PPID".into(), "STAT".into()];
        let rows = vec![vec!["worker".into(), "17".into(), "".into(), "S".into()]];
        let entries = parse_processes(&titles, rows).unwrap();
        assert_eq!(entries[0].pid, 17);
        assert_eq!(entries[0].parent, None);
        assert_eq!(entries[0].state.as_deref(), Some("S"));
    }

    #[test]
    fn cpu_requires_forward_counters_and_nonzero_time() {
        assert_eq!(cpu_percent(20, 10, 200, 100, 4), Some(40.0));
        assert_eq!(cpu_percent(8, 10, 200, 100, 4), None);
        assert_eq!(cpu_percent(20, 10, 90, 100, 4), None);
        assert_eq!(cpu_percent(20, 10, 100, 100, 4), None);
        assert_eq!(cpu_percent(20, 10, 200, 100, 0), None);
    }

    #[tokio::test]
    async fn disabled_source_is_never_polled() {
        let value = collect::<()>(false, async { panic!("disabled source was polled") }).await;
        assert!(value.is_none());
    }
}
