use super::passport::{entry_size, exec_bytes};
use bollard::{Docker, query_parameters::DownloadFromContainerOptionsBuilder};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};

const LIMIT: usize = 256 * 1024;
const HEAD: usize = 64 * 1024;
const TAIL: usize = LIMIT - HEAD;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApprovalCapture {
    capture_id: String,
    thread_id: String,
    method: String,
    requested_at: u64,
    turn_id: Option<String>,
    item_id: Option<String>,
    decision: String,
    responded_at: Option<u64>,
    wait_ms: Option<u64>,
}

fn uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn valid(c: &ApprovalCapture, session: &str) -> bool {
    uuid(&c.capture_id)
        && c.thread_id.eq_ignore_ascii_case(session)
        && c.turn_id.as_deref().is_none_or(uuid)
        && c.item_id.as_deref().is_none_or(|s| {
            !s.is_empty()
                && s.len() <= 256
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
        })
        && matches!(
            c.method.as_str(),
            "item/commandExecution/requestApproval"
                | "item/fileChange/requestApproval"
                | "item/permissions/requestApproval"
                | "mcpServer/elicitation/request"
        )
        && matches!(
            c.decision.as_str(),
            "pending"
                | "accept"
                | "acceptForSession"
                | "acceptForTurn"
                | "acceptWithRule"
                | "decline"
                | "cancel"
                | "noGrant"
                | "unknown"
                | "cleared"
                | "clientError"
        )
        && c.requested_at >= 1_000_000_000_000
        && c.requested_at < 10_000_000_000_000
        && c.responded_at
            .is_none_or(|v| v >= 1_000_000_000_000 && v < 10_000_000_000_000)
        && c.wait_ms.is_none_or(|v| v <= 604_800_000)
        && if matches!(c.decision.as_str(), "pending" | "cleared") {
            c.responded_at.is_none() && c.wait_ms.is_none()
        } else {
            c.responded_at.is_some() && c.wait_ms.is_some()
        }
}

fn parse(text: &[u8], session: &str) -> (Vec<ApprovalCapture>, bool) {
    let mut captures: Vec<ApprovalCapture> = Vec::new();
    let mut indexes = std::collections::HashMap::<String, usize>::new();
    let mut partial = false;
    for line in text.split(|b| *b == b'\n').filter(|line| !line.is_empty()) {
        let Ok(c) = serde_json::from_slice::<ApprovalCapture>(line) else {
            partial = true;
            continue;
        };
        if !valid(&c, session) {
            partial = true;
            continue;
        }
        if let Some(&index) = indexes.get(&c.capture_id) {
            // A capture can transition from pending to a final state once.
            if captures[index].decision == "pending" && c.decision != "pending" {
                captures[index] = c;
            }
        } else if captures.len() < 4096 {
            indexes.insert(c.capture_id.clone(), captures.len());
            captures.push(c);
        } else {
            partial = true;
        }
    }
    if captures.len() > 1024 {
        captures.drain(..captures.len() - 1024);
        partial = true;
    }
    (captures, partial)
}

pub(crate) async fn read(
    docker: &Docker,
    container: &str,
    home: &str,
    session: &str,
) -> (Vec<ApprovalCapture>, &'static str) {
    if !uuid(session)
        || !home.starts_with('/')
        || home.len() > 768
        || !home.split('/').skip(1).all(|s| {
            !s.is_empty()
                && s != "."
                && s != ".."
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
    {
        return (vec![], "unavailable");
    }
    let name = format!("{session}.jsonl");
    let path = format!("{home}/scuba-approvals/{name}");
    let options = DownloadFromContainerOptionsBuilder::default()
        .path(&path)
        .build();
    let stream = docker.download_from_container(container, Some(options));
    futures_util::pin_mut!(stream);
    let mut bytes = Vec::new();
    let mut size = None;
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(chunk) => chunk,
            Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 404, ..
            }) => return (vec![], "not_recorded"),
            Err(_) => return (vec![], "unavailable"),
        };
        let target = size.map_or(512, |n: usize| 512 + if n > LIMIT { HEAD } else { n });
        let take = target.saturating_sub(bytes.len()).min(chunk.len());
        bytes.extend_from_slice(&chunk[..take]);
        if size.is_none() && bytes.len() >= 512 {
            let Some(n) = entry_size(&bytes[..512], &name) else {
                return (vec![], "unavailable");
            };
            size = Some(n);
            // The header and data may arrive in the same Docker chunk.
            let target = 512 + if n > LIMIT { HEAD } else { n };
            let extra = (target - bytes.len()).min(chunk.len() - take);
            bytes.extend_from_slice(&chunk[take..take + extra]);
        }
        if let Some(n) = size {
            if n <= LIMIT && bytes.len() >= 512 + n {
                let (records, partial) = parse(&bytes[512..512 + n], session);
                return (records, if partial { "partial" } else { "complete" });
            }
            if n > LIMIT && bytes.len() >= 512 + HEAD {
                let mut window = Vec::new();
                if let Some(end) = bytes[512..].iter().rposition(|b| *b == b'\n') {
                    window.extend_from_slice(&bytes[512..=512 + end]);
                }
                // Bound both Docker transfers. A missing tail still leaves the prefix usable.
                if let Ok(Ok(tail)) = tokio::time::timeout(
                    std::time::Duration::from_millis(1200),
                    exec_bytes(
                        docker,
                        container,
                        vec![
                            "/usr/bin/tail".into(),
                            "-c".into(),
                            TAIL.to_string(),
                            path.clone(),
                        ],
                        TAIL,
                    ),
                )
                .await
                {
                    if let Some(start) = tail.iter().position(|b| *b == b'\n') {
                        window.extend_from_slice(&tail[start + 1..]);
                    }
                }
                return (parse(&window, session).0, "partial");
            }
        }
    }
    (vec![], "unavailable")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_matching_valid_capture_and_final_state() {
        let id = "01a2931a-c745-7b40-8dc4-4a4eb89ab45b";
        let base = serde_json::json!({"captureId":id,"threadId":id,"method":"item/commandExecution/requestApproval",
            "requestedAt":1800000000000u64,"itemId":"call_123","decision":"pending"});
        let mut final_state = base.clone();
        final_state["decision"] = "accept".into();
        final_state["waitMs"] = 123.into();
        final_state["respondedAt"] = 1800000000123u64.into();
        let data = format!("{base}\n{final_state}\n");
        let (records, partial) = parse(data.as_bytes(), id);
        assert_eq!(records.len(), 1);
        assert!(!partial);
        assert_eq!(records[0].decision, "accept");
        assert!(
            parse(data.as_bytes(), "00000000-0000-0000-0000-000000000000")
                .0
                .is_empty()
        );
    }
}
