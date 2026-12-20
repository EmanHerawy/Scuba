mod approval_capture;
mod observe;
mod passport;
mod passport_settings;
mod session_memory;
mod tanks;
use axum::{
    Json, Router,
    extract::{Path, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::get,
};
use bollard::{Docker, errors::Error, query_parameters::ListContainersOptionsBuilder};
use serde::{Deserialize, Serialize};
use std::{
    env,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
enum Failure {
    Denied,
    Unsupported,
    Unavailable,
    Removed,
    EngineChanged,
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        let status = match self {
            Self::Denied => StatusCode::FORBIDDEN,
            Self::Unsupported => StatusCode::BAD_REQUEST,
            Self::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
            Self::Removed => StatusCode::NOT_FOUND,
            Self::EngineChanged => StatusCode::CONFLICT,
        };
        (status, Json(self)).into_response()
    }
}

#[derive(Clone)]
struct App {
    host: String,
    origin: String,
    token: String,
    endpoint: Result<String, Failure>,
}

#[derive(Serialize)]
struct Container {
    id: String,
    name: String,
    image: String,
    state: String,
}

#[derive(Serialize)]
struct Inventory {
    engine_id: Option<String>,
    observed_ms: u128,
    containers: Vec<Container>,
}

#[derive(Serialize)]
struct Runtime {
    started_at: Option<String>,
}

async fn endpoint() -> Result<String, Failure> {
    // Match Docker CLI precedence. Resolve the selected context once per launch.
    if env::var_os("DOCKER_CONTEXT").is_none()
        && let Ok(host) = env::var("DOCKER_HOST")
        && !host.is_empty()
    {
        return Ok(host);
    }
    let mut command = tokio::process::Command::new("docker");
    command
        .args([
            "context",
            "inspect",
            "--format",
            "{{.Endpoints.docker.Host}}",
        ])
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(3), command.output())
        .await
        .map_err(|_| Failure::Unavailable)?
        .map_err(|_| Failure::Unavailable)?;
    if !output.status.success() {
        return Err(Failure::Unavailable);
    }
    Ok(String::from_utf8(output.stdout)
        .map_err(|_| Failure::Unavailable)?
        .trim()
        .to_owned())
}

fn failure(error: Error) -> Failure {
    match error {
        Error::DockerResponseServerError {
            status_code: 401 | 403,
            ..
        } => Failure::Denied,
        Error::DockerResponseServerError {
            status_code: 404, ..
        } => Failure::Removed,
        other => {
            let mut cause: Option<&(dyn std::error::Error + 'static)> = Some(&other);
            while let Some(error) = cause {
                if error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|io| io.kind() == std::io::ErrorKind::PermissionDenied)
                {
                    return Failure::Denied;
                }
                cause = error.source();
            }
            Failure::Unavailable
        }
    }
}

fn local_socket(endpoint: &str) -> Result<&str, Failure> {
    endpoint
        .strip_prefix("unix://")
        .filter(|path| path.starts_with('/'))
        .ok_or(Failure::Unsupported)
}

fn connect(endpoint: &str) -> Result<Docker, Failure> {
    let path = local_socket(endpoint)?;
    std::fs::metadata(path).map_err(|error| match error.kind() {
        std::io::ErrorKind::PermissionDenied => Failure::Denied,
        _ => Failure::Unavailable,
    })?;
    Docker::connect_with_unix(path, 5, bollard::API_DEFAULT_VERSION).map_err(failure)
}

async fn inventory(State(app): State<Arc<App>>) -> Result<Json<Inventory>, Failure> {
    let docker = connect(app.endpoint.as_deref().map_err(|error| *error)?)?;
    let (containers, engine_id) = tokio::time::timeout(Duration::from_secs(8), async {
        let docker = docker.negotiate_version().await?;
        let containers = docker
            .list_containers(Some(
                ListContainersOptionsBuilder::default().all(true).build(),
            ))
            .await?;
        let engine_id = tokio::time::timeout(Duration::from_secs(2), engine_identity(&docker))
            .await
            .ok()
            .flatten();
        Ok::<_, Error>((containers, engine_id))
    })
    .await
    .map_err(|_| Failure::Unavailable)?
    .map_err(|error| match failure(error) {
        Failure::Removed => Failure::Unavailable,
        failure => failure,
    })?;
    let mut result = Vec::with_capacity(containers.len());
    for entry in containers {
        let id = entry
            .id
            .filter(|id| valid_id(id))
            .ok_or(Failure::Unavailable)?;
        let name = entry
            .names
            .and_then(|names| names.into_iter().next())
            .map(|name| name.trim_start_matches('/').to_owned())
            .unwrap_or_else(|| id[..12].to_owned());
        result.push(Container {
            id,
            name,
            image: entry.image.unwrap_or_else(|| "Unavailable".into()),
            state: entry
                .state
                .map(|state| state.to_string())
                .unwrap_or_else(|| "unknown".into()),
        });
    }
    result.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    Ok(Json(Inventory {
        engine_id,
        observed_ms: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
        containers: result,
    }))
}

async fn engine_identity(docker: &Docker) -> Option<String> {
    docker.info().await.ok()?.id.filter(|id| {
        !id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b":_-".contains(&b))
    })
}

#[derive(Default, Deserialize)]
struct EngineQuery {
    engine: Option<String>,
}

async fn verify_engine(docker: &Docker, expected: Option<&str>) -> Result<(), Failure> {
    if let Some(expected) = expected {
        let actual = tokio::time::timeout(Duration::from_secs(2), engine_identity(docker))
            .await
            .map_err(|_| Failure::Unavailable)?
            .ok_or(Failure::Unavailable)?;
        if actual != expected {
            return Err(Failure::EngineChanged);
        }
    }
    Ok(())
}

fn valid_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

async fn runtime(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    axum::extract::Query(query): axum::extract::Query<EngineQuery>,
) -> Result<Json<Runtime>, Failure> {
    if !valid_id(&id) {
        return Err(Failure::Removed);
    }
    let docker = connect(app.endpoint.as_deref().map_err(|error| *error)?)?;
    let docker = tokio::time::timeout(Duration::from_secs(3), docker.negotiate_version())
        .await
        .map_err(|_| Failure::Unavailable)?
        .map_err(failure)?;
    verify_engine(&docker, query.engine.as_deref()).await?;
    let detail = tokio::time::timeout(Duration::from_secs(8), async {
        docker
            .inspect_container(
                &id,
                None::<bollard::query_parameters::InspectContainerOptions>,
            )
            .await
    })
    .await
    .map_err(|_| Failure::Unavailable)?
    .map_err(failure)?;
    if detail.id.as_deref() != Some(&id) {
        return Err(Failure::Removed);
    }
    Ok(Json(Runtime {
        started_at: detail
            .state
            .and_then(|state| state.started_at)
            .filter(|time| !time.starts_with("0001-01-01")),
    }))
}

fn same_browser(headers: &HeaderMap, app: &App) -> bool {
    headers.get_all(header::HOST).iter().count() == 1
        && headers
            .get(header::HOST)
            .is_some_and(|host| host == app.host.as_str())
        && headers
            .get_all(header::ORIGIN)
            .iter()
            .all(|origin| origin == app.origin.as_str())
        && headers
            .get_all("sec-fetch-site")
            .iter()
            .all(|site| matches!(site.to_str(), Ok("same-origin" | "none")))
}

async fn boundary(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    let path = request.uri().path();
    let authenticated = request
        .headers()
        .get("x-scuba-session")
        .is_some_and(|token| token == app.token.as_str());
    if !same_browser(request.headers(), &app) || (path.starts_with("/api/") && !authenticated) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    ));
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

async fn index(State(app): State<Arc<App>>) -> impl IntoResponse {
    Html(include_str!("../dist/index.html").replace("SCUBA_SESSION_TOKEN", &app.token))
}

fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/", get(index))
        .route(
            "/assets/scuba.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript")],
                    include_str!("../dist/assets/scuba.js"),
                )
            }),
        )
        .route(
            "/assets/scuba.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css")],
                    include_str!("../dist/assets/scuba.css"),
                )
            }),
        )
        .route(
            "/assets/agent-portrait.png",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "image/png")],
                    include_bytes!("../dist/assets/agent-portrait.png").as_slice(),
                )
            }),
        )
        .route(
            "/assets/tank-fish.png",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "image/png")],
                    include_bytes!("../dist/assets/tank-fish.png").as_slice(),
                )
            }),
        )
        .route(
            "/assets/tank-water.png",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "image/png")],
                    include_bytes!("../dist/assets/tank-water.png").as_slice(),
                )
            }),
        )
        .route(
            "/assets/aquarium-scene.webp",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "image/webp")],
                    include_bytes!("../dist/assets/aquarium-scene.webp").as_slice(),
                )
            }),
        )
        .route(
            "/assets/aquarium-objects.webp",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "image/webp")],
                    include_bytes!("../dist/assets/aquarium-objects.webp").as_slice(),
                )
            }),
        )
        .route("/api/inventory", get(inventory))
        .route("/api/runtime/{id}", get(runtime))
        .route("/api/tanks/{id}/discovery", get(tanks::discover))
        .route("/api/tanks/{id}/check", get(tanks::check))
        .route("/api/tanks/{id}/details", get(tanks::details))
        .route("/api/tanks/{id}/mount/{key}", get(tanks::mount_path))
        .route("/api/observe/{id}", get(observe::sample))
        .route("/api/passport/{id}/session", get(passport::session))
        .route("/api/passport/{id}/auto", get(passport::auto))
        .route("/api/passport/{id}/memory", get(passport::memory))
        .layer(middleware::from_fn_with_state(app.clone(), boundary))
        .with_state(app)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let port = match env::var("SCUBA_PORT") {
        Ok(value) => value
            .parse::<u16>()
            .map_err(|_| "SCUBA_PORT must be an integer between 0 and 65535")?,
        Err(env::VarError::NotPresent) => 4000,
        Err(error) => return Err(error.into()),
    };
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|error| {
            std::io::Error::new(
                error.kind(),
                format!("Cannot bind 127.0.0.1:{port}: {error}"),
            )
        })?;
    let endpoint = endpoint().await;
    let host = listener.local_addr()?.to_string();
    let origin = format!("http://{host}");
    let mut random = [0_u8; 32];
    getrandom::fill(&mut random).map_err(|error| std::io::Error::other(error.to_string()))?;
    let token: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let app = Arc::new(App {
        host,
        origin: origin.clone(),
        token,
        endpoint,
    });
    println!("Open {origin} in your browser. Press Ctrl-C to stop Scuba.");
    axum::serve(listener, router(app))
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}

#[cfg(test)]
mod boundary_tests {
    use super::*;

    #[test]
    fn container_identity_requires_full_hex_id() {
        assert!(valid_id(&"a".repeat(64)));
        assert!(!valid_id("abc123"));
        assert!(!valid_id(&"z".repeat(64)));
    }

    #[test]
    fn rejects_non_unix_endpoints_before_connecting() {
        assert!(matches!(
            connect("tcp://127.0.0.1:2375"),
            Err(Failure::Unsupported)
        ));
        assert!(matches!(
            connect("unix://relative"),
            Err(Failure::Unsupported)
        ));
    }

    #[test]
    fn browser_boundary_rejects_foreign_context() {
        let app = App {
            host: "127.0.0.1:4000".into(),
            origin: "http://127.0.0.1:4000".into(),
            token: "synthetic".into(),
            endpoint: Err(Failure::Unavailable),
        };
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:4000"));
        assert!(same_browser(&headers, &app));
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:4001"),
        );
        assert!(!same_browser(&headers, &app));
        headers.remove(header::ORIGIN);
        headers.insert("sec-fetch-site", HeaderValue::from_static("cross-site"));
        assert!(!same_browser(&headers, &app));
    }
}
