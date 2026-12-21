use super::passport::{Agent, entry_size, exec_bytes};
use super::{Failure, failure};
use bollard::{Docker, query_parameters::DownloadFromContainerOptionsBuilder};
use futures_util::{StreamExt, stream};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const MAX_FILE: usize = 512 * 1024;
const MAX_ITEMS: usize = 96;

#[derive(Clone, Debug, Serialize)]
pub(crate) struct Profile {
    pub user: Option<String>,
    pub home: Option<String>,
    pub config_home: Option<String>,
    pub verified: bool,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct Item {
    pub name: String,
    pub kind: String,
    pub description: Option<String>,
    pub source: String,
    pub field: String,
    pub state: String,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct Section {
    pub key: String,
    pub label: String,
    pub status: String,
    pub value: Option<String>,
    pub source: String,
    pub field: String,
    pub note: Option<String>,
    pub items: Vec<Item>,
}

impl Section {
    fn new(key: &str, label: &str, source: &str, field: &str) -> Self {
        Self {
            key: key.into(),
            label: label.into(),
            status: "ready".into(),
            value: None,
            source: source.into(),
            field: field.into(),
            note: None,
            items: vec![],
        }
    }
    fn failed(mut self, status: &str, note: &str) -> Self {
        self.status = status.into();
        self.note = Some(note.into());
        self
    }
    fn item(&mut self, name: String, kind: &str, description: Option<String>, state: &str) {
        self.items.push(Item {
            name,
            kind: kind.into(),
            description,
            source: self.source.clone(),
            field: self.field.clone(),
            state: state.into(),
        });
    }
    fn value(&mut self, value: Option<String>) {
        if value.is_none() {
            self.status = "unset".into();
        }
        self.value = value;
    }
}

fn safe_path(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= 512
        && path.len() > 1
        && path.split('/').skip(1).all(|p| {
            !p.is_empty()
                && p != "."
                && p != ".."
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
}
fn within(path: &str, home: &str) -> bool {
    safe_path(path) && (path == home || path.strip_prefix(home).is_some_and(|s| s.starts_with('/')))
}
fn name(value: &str) -> Option<String> {
    (!value.is_empty()
        && value.len() <= 100
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._@-".contains(&b)))
    .then(|| value.to_owned())
}
fn display_text(value: &str) -> Option<String> {
    let lower = value.to_ascii_lowercase();
    if value.len() > 240
        || value.chars().any(char::is_control)
        || [
            "token",
            "secret",
            "password",
            "credential",
            "api_key",
            "bearer",
            "sk-",
            "ghp_",
        ]
        .iter()
        .any(|s| lower.contains(s))
    {
        None
    } else {
        Some(value.into())
    }
}

// Docker returns a tar archive. Only accept a regular file with the expected
// basename, and stop reading as soon as the bounded payload is available.
async fn download(docker: &Docker, id: &str, path: &str) -> Result<String, Failure> {
    if !safe_path(path) {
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
        if bytes.len() + chunk.len() > MAX_FILE + 1536 {
            return Err(Failure::Unsupported);
        }
        bytes.extend_from_slice(&chunk);
        if size.is_none() && bytes.len() >= 512 {
            let length = entry_size(&bytes, expected).ok_or(Failure::Unsupported)?;
            if length > MAX_FILE {
                return Err(Failure::Unsupported);
            }
            size = Some(length);
        }
        if let Some(length) = size
            && bytes.len() >= 512 + length
        {
            return String::from_utf8(bytes[512..512 + length].to_vec())
                .map_err(|_| Failure::Unsupported);
        }
    }
    Err(Failure::Unavailable)
}

// Container images may set HOME to a directory different from the account's
// passwd home. Verify ownership before using such a configured directory.
async fn owned_directory(docker: &Docker, id: &str, path: &str, uid: &str) -> bool {
    if !safe_path(path) || !uid.bytes().all(|b| b.is_ascii_digit()) || uid.is_empty() {
        return false;
    }
    let cmd = ["/usr/bin/stat", "-c", "%u %F", "--", path]
        .into_iter()
        .map(str::to_owned)
        .collect();
    let Ok(output) = exec_bytes(docker, id, cmd, 256).await else {
        return false;
    };
    std::str::from_utf8(&output).is_ok_and(|text| text.trim() == format!("{uid} directory"))
}

// Some containers run with a numeric UID that has no passwd entry.
// Use their configured paths only after checking directory ownership.
async fn numeric_profile(
    docker: &Docker,
    id: &str,
    agent: Agent,
    user: &str,
    configured_user: Option<&str>,
    env: Option<&Vec<String>>,
) -> Option<Profile> {
    let parse_uid = |value: &str| {
        (!value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()))
            .then(|| value.parse::<u32>().ok())
            .flatten()
    };
    let uid = parse_uid(user)?;
    let configured = configured_user?.split(':').next()?;
    if parse_uid(configured)? != uid {
        return None;
    }
    let variable = |key: &str| {
        env.and_then(|entries| {
            entries
                .iter()
                .find_map(|s| s.strip_prefix(key)?.strip_prefix('='))
        })
    };
    let (override_key, default_dir) = match agent {
        Agent::Codex => ("CODEX_HOME", ".codex"),
        Agent::Claude => ("CLAUDE_CONFIG_DIR", ".claude"),
        Agent::Kimi => return None,
    };
    let home = variable("HOME")?;
    let uid = uid.to_string();
    if !owned_directory(docker, id, home, &uid).await {
        return None;
    }
    let config_home = match variable(override_key) {
        Some(path) if owned_directory(docker, id, path, &uid).await => path.to_owned(),
        Some(_) => return None,
        None => format!("{home}/{default_dir}"),
    };
    Some(Profile {
        user: Some(uid),
        home: Some(home.to_owned()),
        config_home: Some(config_home),
        verified: true,
    })
}

pub(crate) async fn resolve_profile(
    docker: &Docker,
    id: &str,
    agent: Agent,
    user: Option<&str>,
    configured_user: Option<&str>,
    env: Option<&Vec<String>>,
) -> Profile {
    let mut profile = Profile {
        user: user.map(str::to_owned),
        home: None,
        config_home: None,
        verified: false,
    };
    let Some(user) = user else { return profile };
    let passwd = download(docker, id, "/etc/passwd").await.ok();
    let account = passwd.as_deref().and_then(|passwd| {
        passwd.lines().find_map(|line| {
            let fields: Vec<_> = line.split(':').collect();
            (fields.len() >= 7
                && (fields[0] == user || fields[2] == user)
                && fields[2].bytes().all(|b| b.is_ascii_digit())
                && safe_path(fields[5])
                && fields[5] != "/")
                .then(|| {
                    (
                        fields[0].to_owned(),
                        fields[2].to_owned(),
                        fields[5].to_owned(),
                    )
                })
        })
    });
    let Some((account, uid, home)) = account else {
        return numeric_profile(docker, id, agent, user, configured_user, env)
            .await
            .unwrap_or(profile);
    };
    let passwd = passwd.as_deref().unwrap_or_default();
    let configured = configured_user.and_then(|s| s.split(':').next());
    let same_user = configured.is_some_and(|s| {
        s == user
            || s == account
            || passwd.lines().any(|line| {
                let f: Vec<_> = line.split(':').collect();
                f.len() >= 3 && f[0] == account && (f[0] == s || f[2] == s)
            })
    });
    let variable = |key: &str| {
        env.and_then(|entries| {
            entries
                .iter()
                .find_map(|s| s.strip_prefix(key)?.strip_prefix('='))
        })
    };
    let actual_home = if same_user {
        match variable("HOME") {
            Some(p) if within(p, &home) => p.to_owned(),
            Some(p) if owned_directory(docker, id, p, &uid).await => p.to_owned(),
            Some(_) => return profile,
            None => home.clone(),
        }
    } else {
        home.clone()
    };
    let override_key = match agent {
        Agent::Claude => "CLAUDE_CONFIG_DIR",
        Agent::Codex => "CODEX_HOME",
        Agent::Kimi => return profile,
    };
    let default_dir = match agent {
        Agent::Claude => ".claude",
        _ => ".codex",
    };
    let config = if same_user {
        variable(override_key)
    } else {
        None
    };
    let config_home = match config {
        Some(path) if within(path, &actual_home) => path.to_owned(),
        Some(path) if owned_directory(docker, id, path, &uid).await => path.to_owned(),
        Some(_) => return profile,
        None => format!("{actual_home}/{default_dir}"),
    };
    profile.user = Some(account);
    profile.home = Some(actual_home);
    profile.config_home = Some(config_home);
    profile.verified = true;
    profile
}

fn failure_section(section: Section, failure: Failure) -> Section {
    match failure {
        Failure::Unsupported => {
            section.failed("unsupported", "The source format or size is unsupported.")
        }
        Failure::Removed => section.failed("unavailable", "The source file was not found."),
        _ => section.failed(
            "unavailable",
            "The source could not be checked. Retry the profile refresh.",
        ),
    }
}

fn safe_rule(value: &str) -> (String, Option<String>) {
    let Some((tool, rest)) = value.split_once('(') else {
        return if name(value).is_some() {
            (value.into(), Some("Use the named tool".into()))
        } else {
            ("Unrecognized rule".into(), None)
        };
    };
    let Some(arg) = rest.strip_suffix(')') else {
        return ("Unrecognized rule".into(), None);
    };
    if name(tool).is_none() {
        return ("Unrecognized rule".into(), None);
    }
    let lower = arg.to_ascii_lowercase();
    let sensitive = [
        "token",
        "secret",
        "password",
        "credential",
        "key=",
        "bearer",
        ".env",
        ".ssh",
        ".aws",
        ".gnupg",
        ".npmrc",
        ".netrc",
        "auth.json",
        "id_rsa",
        "id_ed25519",
        ".pem",
        ".p12",
        ".pfx",
        "sk-",
        "ghp_",
    ]
    .iter()
    .any(|s| lower.contains(s));
    let safe_chars = arg.len() <= 120
        && arg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b" /._~*:-".contains(&b));
    let shell = tool.eq_ignore_ascii_case("bash");
    let shell_ok = !shell
        || arg.split_whitespace().all(|p| {
            matches!(
                p,
                "git"
                    | "status"
                    | "diff"
                    | "log"
                    | "show"
                    | "branch"
                    | "push"
                    | "npm"
                    | "run"
                    | "test"
                    | "build"
                    | "cargo"
                    | "check"
                    | "node"
                    | "ls"
                    | "pwd"
                    | "cat"
                    | "*"
                    | "--short"
                    | "--version"
            )
        });
    let known_tool = matches!(tool, "Bash" | "Read" | "Edit" | "Write");
    if sensitive || !safe_chars || !shell_ok || !known_tool {
        return (format!("{tool}([arguments hidden])"), None);
    }
    let description = match tool {
        "Bash" => Some(format!("Run {arg}")),
        "Read" => Some(format!("Read matching files under {arg}")),
        "Edit" => Some(format!("Edit matching files under {arg}")),
        "Write" => Some(format!("Write matching files under {arg}")),
        _ => None,
    };
    (value.into(), description)
}

fn json_rules(root: &Value, key: &str, label: &str, path: &str) -> Section {
    let field = format!("permissions.{key}");
    let mut section = Section::new(key, label, path, &field);
    if root.get("permissions").is_some_and(|p| !p.is_object()) {
        return section.failed(
            "unsupported",
            "The permission settings have an unsupported format.",
        );
    }
    let Some(value) = root.get("permissions").and_then(|p| p.get(key)) else {
        return section;
    };
    let Some(entries) = value.as_array() else {
        return section.failed(
            "unsupported",
            "The rule collection has an unsupported format.",
        );
    };
    if entries.len() > MAX_ITEMS {
        return section.failed("partial", "The rule collection exceeds the display limit.");
    }
    for entry in entries {
        let (rule, description) = entry
            .as_str()
            .map(safe_rule)
            .unwrap_or(("Unrecognized rule".into(), None));
        let kind = if rule.starts_with("Bash(") {
            "Shell"
        } else if rule.starts_with("Read(")
            || rule.starts_with("Edit(")
            || rule.starts_with("Write(")
        {
            "Files"
        } else if rule.starts_with("mcp__") {
            "MCP"
        } else {
            "Tool"
        };
        let state = if rule.contains("[arguments hidden]") || rule == "Unrecognized rule" {
            "Unrecognized or masked"
        } else {
            "Saved rule"
        };
        section.item(rule, kind, description, state);
    }
    section
}

fn json_string_section(root: &Value, key: &str, label: &str, source: &str, field: &str) -> Section {
    let mut section = Section::new(key, label, source, field);
    let mut value = root;
    for part in field.split('.') {
        if !value.is_object() && !value.is_null() {
            return section.failed("unsupported", "The setting has an unsupported format.");
        }
        value = &value[part];
    }
    let value = match value {
        Value::String(s) => match name(s) {
            Some(s) => Some(s),
            None => {
                return section.failed("unsupported", "The setting could not be displayed safely.");
            }
        },
        Value::Bool(b) => Some(if *b { "Enabled" } else { "Disabled" }.into()),
        Value::Null => None,
        _ => return section.failed("unsupported", "The setting has an unsupported format."),
    };
    section.value(value);
    section
}

fn json_hooks(root: &Value, path: &str) -> Section {
    let mut hooks = Section::new("hooks", "Hooks", path, "hooks");
    match root.get("hooks") {
        None => (),
        Some(Value::Object(events)) => {
            for (event, groups) in events {
                let Some(event) = name(event) else {
                    hooks.status = "partial".into();
                    continue;
                };
                let Some(groups) = groups.as_array() else {
                    hooks.status = "partial".into();
                    continue;
                };
                for group in groups {
                    let Some(entries) = group.get("hooks").and_then(Value::as_array) else {
                        hooks.status = "partial".into();
                        continue;
                    };
                    for hook in entries {
                        if hooks.items.len() >= MAX_ITEMS {
                            hooks.status = "partial".into();
                            break;
                        }
                        let kind = hook
                            .get("type")
                            .and_then(Value::as_str)
                            .and_then(name)
                            .unwrap_or_else(|| "Unknown".into());
                        hooks.item(event.clone(), &kind, None, "Declared");
                    }
                }
            }
        }
        _ => hooks = hooks.failed("unsupported", "Hook declarations could not be interpreted."),
    }
    hooks
}

fn claude_settings(root: &Value, path: &str) -> Vec<Section> {
    let mut sections = vec![
        json_string_section(
            root,
            "mode",
            "Default mode",
            path,
            "permissions.defaultMode",
        ),
        json_string_section(root, "sandbox", "Sandbox", path, "sandbox.enabled"),
        json_rules(root, "allow", "Allow rules", path),
        json_rules(root, "ask", "Ask rules", path),
        json_rules(root, "deny", "Deny rules", path),
    ];
    let mut plugins = Section::new("plugins", "Plugins", path, "enabledPlugins");
    match root.get("enabledPlugins") {
        None => (),
        Some(Value::Object(values)) if values.len() <= MAX_ITEMS => {
            for (key, value) in values {
                let Some(key) = name(key) else {
                    plugins.status = "partial".into();
                    continue;
                };
                let state = match value.as_bool() {
                    Some(true) => "Enabled in settings",
                    Some(false) => "Disabled in settings",
                    None => "Unknown",
                };
                plugins.item(key, "Plugin", None, state);
            }
        }
        _ => plugins = plugins.failed("unsupported", "Plugin settings could not be interpreted."),
    }
    plugins.note =
        Some("Enablement is recorded in user settings. Installation is not verified.".into());
    sections.push(plugins);
    sections.push(json_hooks(root, path));
    sections
}

fn claude_mcp(root: &Value, path: &str) -> Section {
    let mut section = Section::new("mcp", "MCP servers", path, "mcpServers");
    match root.get("mcpServers") {
        None => (),
        Some(Value::Object(servers)) if servers.len() <= MAX_ITEMS => {
            for (server, config) in servers {
                let Some(server) = name(server) else {
                    section.status = "partial".into();
                    continue;
                };
                let transport = config
                    .get("type")
                    .and_then(Value::as_str)
                    .and_then(name)
                    .or_else(|| config.get("command").map(|_| "stdio".into()))
                    .unwrap_or_else(|| "Unknown transport".into());
                section.item(server, &transport, None, "Configured");
            }
        }
        _ => section = section.failed("unsupported", "MCP configuration could not be interpreted."),
    }
    section.note = Some("User-scoped configuration only. Connection status is unknown.".into());
    section
}

// A deliberately small TOML reader for the fields displayed here. Unsupported
// syntax is reported as such. No configuration is executed or returned verbatim.
#[derive(Clone, Debug)]
enum TomlScalar {
    Text(String),
    Boolean(bool),
}
impl TomlScalar {
    fn text(&self) -> Option<&str> {
        match self {
            Self::Text(value) => Some(value),
            _ => None,
        }
    }
}
type TomlFields = BTreeMap<Vec<String>, Option<TomlScalar>>;

fn quoted(s: &str) -> Option<(String, usize)> {
    let bytes = s.as_bytes();
    let quote = *bytes.first()?;
    if quote != b'"' && quote != b'\'' {
        return None;
    }
    let mut i = 1;
    while i < bytes.len() {
        if quote == b'"' && bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        if bytes[i] == quote {
            let raw = &s[..=i];
            let value = if quote == b'"' {
                serde_json::from_str::<String>(raw).ok()?
            } else {
                s[1..i].to_owned()
            };
            return Some((value, i + 1));
        }
        i += 1;
    }
    None
}
fn dotted(s: &str) -> Option<Vec<String>> {
    let mut rest = s.trim();
    let mut result = vec![];
    loop {
        if rest.is_empty() {
            return None;
        }
        let (part, used) = if rest.starts_with(['"', '\'']) {
            quoted(rest)?
        } else {
            let n = rest
                .bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || b"_-".contains(b))
                .count();
            if n == 0 {
                return None;
            }
            (rest[..n].to_owned(), n)
        };
        result.push(part);
        rest = rest[used..].trim_start();
        if rest.is_empty() {
            return Some(result);
        }
        rest = rest.strip_prefix('.')?.trim_start();
    }
}
fn clean_line(line: &str) -> Option<&str> {
    let mut quote = None;
    let mut escape = false;
    for (i, b) in line.bytes().enumerate() {
        if escape {
            escape = false;
            continue;
        }
        match quote {
            Some(b'"') if b == b'\\' => escape = true,
            Some(q) if q == b => quote = None,
            Some(_) => (),
            None if b == b'"' || b == b'\'' => quote = Some(b),
            None if b == b'#' => return Some(line[..i].trim()),
            None => (),
        }
    }
    if quote.is_some() {
        None
    } else {
        Some(line.trim())
    }
}
fn collection_depth(text: &str) -> Option<usize> {
    let mut rest = text;
    let mut stack = Vec::new();
    while !rest.is_empty() {
        if rest.starts_with(['"', '\'']) {
            let (_, n) = quoted(rest)?;
            rest = &rest[n..];
            continue;
        }
        let ch = rest.chars().next()?;
        match ch {
            '[' => stack.push(']'),
            '{' => stack.push('}'),
            ']' | '}' if stack.pop() != Some(ch) => return None,
            _ => (),
        }
        rest = &rest[ch.len_utf8()..];
    }
    Some(stack.len())
}
fn parse_toml(text: &str) -> Option<TomlFields> {
    let mut table = vec![];
    let mut fields = BTreeMap::new();
    let mut lines = Vec::new();
    let mut pending = String::new();
    let mut continuation = 0;
    for line in text.lines() {
        if line.contains("\"\"\"") || line.contains("'''") {
            return None;
        }
        let line = clean_line(line)?;
        if line.is_empty() {
            continue;
        }
        if !pending.is_empty() {
            continuation += 1;
            if continuation > 256 || pending.len() > 32 * 1024 {
                return None;
            }
            pending.push('\n');
        }
        pending.push_str(line);
        if collection_depth(&pending)? == 0 {
            lines.push(std::mem::take(&mut pending));
            continuation = 0;
        }
    }
    if !pending.is_empty() {
        return None;
    }
    for line in &lines {
        if line.starts_with('[') {
            if line.starts_with("[[") {
                let parts = dotted(line.strip_prefix("[[")?.strip_suffix("]]")?)?;
                if parts.first().map(String::as_str) != Some("hooks") {
                    return None;
                }
                fields.entry(vec!["hooks".into()]).or_insert(None);
                table = parts;
                continue;
            }
            table = dotted(line.strip_prefix('[')?.strip_suffix(']')?)?;
            if table.first().map(String::as_str) == Some("hooks") {
                fields.entry(vec!["hooks".into()]).or_insert(None);
            }
            if table
                .first()
                .is_some_and(|s| s == "mcp_servers" || s == "plugins")
                && table.len() == 2
            {
                fields.entry(table.clone()).or_insert(None);
            }
            continue;
        }
        // Hook commands can contain arbitrary strings. Record the declaration
        // without retaining its contents in the settings view.
        if table.first().map(String::as_str) == Some("hooks") {
            continue;
        }
        let (key, value) = line.split_once('=')?;
        let mut path = table.clone();
        path.extend(dotted(key)?);
        let value = value.trim();
        if value.is_empty() {
            return None;
        }
        // Reject unbalanced collections instead of guessing.
        let mut depth = 0i32;
        let mut rest = value;
        while !rest.is_empty() {
            if rest.starts_with(['"', '\'']) {
                let (_, n) = quoted(rest)?;
                rest = &rest[n..];
            } else {
                let ch = rest.chars().next()?;
                if ch == '[' || ch == '{' {
                    depth += 1;
                }
                if ch == ']' || ch == '}' {
                    depth -= 1;
                }
                if depth < 0 {
                    return None;
                }
                rest = &rest[ch.len_utf8()..];
            }
        }
        if depth != 0 {
            return None;
        }
        let scalar = if value.starts_with(['"', '\'']) {
            let (s, n) = quoted(value)?;
            if !value[n..].trim().is_empty() {
                return None;
            }
            Some(TomlScalar::Text(s))
        } else if value == "true" || value == "false" {
            Some(TomlScalar::Boolean(value == "true"))
        } else {
            None
        };
        if fields.insert(path, scalar).is_some() {
            return None;
        }
    }
    Some(fields)
}
fn field<'a>(fields: &'a TomlFields, parts: &[&str]) -> Option<&'a Option<TomlScalar>> {
    fields.get(&parts.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>())
}
fn codex_value(
    fields: &TomlFields,
    profile: Option<&str>,
    key: &str,
) -> Result<Option<String>, ()> {
    let value = profile
        .and_then(|p| field(fields, &["profiles", p, key]))
        .or_else(|| field(fields, &[key]));
    match value {
        None => Ok(None),
        Some(Some(TomlScalar::Text(s))) => name(s).map(Some).ok_or(()),
        _ => Err(()),
    }
}
fn codex_config(fields: &TomlFields, path: &str) -> Vec<Section> {
    let profile = field(fields, &["profile"])
        .and_then(Option::as_ref)
        .and_then(TomlScalar::text)
        .and_then(name);
    let mut result = vec![];
    for (key, label, field_name) in [
        ("approval", "Approval policy", "approval_policy"),
        ("sandbox", "Sandbox mode", "sandbox_mode"),
    ] {
        let mut section = Section::new(key, label, path, field_name);
        if let Some(p) = &profile {
            section.note = Some(format!("User profile {p} is selected in this file."));
        }
        match codex_value(fields, profile.as_deref(), field_name) {
            Ok(value) => section.value(value),
            Err(()) => {
                section = section.failed("unsupported", "The setting has an unsupported format.")
            }
        }
        result.push(section);
    }
    let mut mcp = Section::new("mcp", "MCP servers", path, "mcp_servers");
    if field(fields, &["mcp_servers"]).is_some() {
        mcp = mcp.failed(
            "unsupported",
            "Inline MCP server configuration could not be interpreted.",
        );
    }
    let mut servers = BTreeMap::<String, String>::new();
    for (key, value) in fields {
        if key.first().map(String::as_str) != Some("mcp_servers") || key.len() < 2 {
            continue;
        }
        let Some(server) = name(&key[1]) else {
            continue;
        };
        let transport = if key.get(2).is_some_and(|k| k == "url") {
            "HTTP"
        } else if key.get(2).is_some_and(|k| k == "command") {
            "stdio"
        } else if key.len() == 2 && value.is_none() {
            "Unknown transport"
        } else {
            "Unknown transport"
        };
        let slot = servers
            .entry(server)
            .or_insert_with(|| "Unknown transport".into());
        if transport != "Unknown transport" {
            *slot = transport.into();
        }
    }
    if servers.len() > MAX_ITEMS {
        mcp = mcp.failed("partial", "The server list exceeds the display limit.");
    } else {
        for (server, transport) in servers {
            mcp.item(server, &transport, None, "Configured");
        }
    }
    mcp.note = Some("User configuration only. Connection status is unknown.".into());
    result.push(mcp);
    let mut plugins = Section::new("plugins", "Plugins", path, "plugins");
    if field(fields, &["plugins"]).is_some() {
        plugins = plugins.failed(
            "unsupported",
            "Inline plugin configuration could not be interpreted.",
        );
    }
    let mut entries = BTreeMap::<String, Option<bool>>::new();
    for (key, value) in fields {
        if key.first().map(String::as_str) != Some("plugins") || key.len() < 2 {
            continue;
        }
        let Some(plugin) = name(&key[1]) else {
            plugins.status = "partial".into();
            continue;
        };
        let enabled = if key.len() == 3 && key[2] == "enabled" {
            match value {
                Some(TomlScalar::Boolean(enabled)) => Some(*enabled),
                _ => None,
            }
        } else {
            None
        };
        let entry = entries.entry(plugin).or_insert(None);
        if enabled.is_some() {
            *entry = enabled;
        }
    }
    if entries.len() > MAX_ITEMS {
        plugins = plugins.failed("partial", "The plugin list exceeds the display limit.");
    } else {
        for (plugin, enabled) in entries {
            plugins.item(
                plugin,
                "Plugin",
                None,
                match enabled {
                    Some(true) => "Enabled in settings",
                    Some(false) => "Disabled in settings",
                    None => "Enablement unknown",
                },
            );
        }
    }
    plugins.note =
        Some("User configuration only. Installation and runtime use are unverified.".into());
    result.push(plugins);
    result
}

struct RuleParser<'a> {
    rest: &'a str,
}
impl<'a> RuleParser<'a> {
    fn space(&mut self) {
        loop {
            self.rest = self.rest.trim_start();
            if self.rest.starts_with('#') {
                self.rest = self.rest.split_once('\n').map_or("", |(_, r)| r);
            } else {
                break;
            }
        }
    }
    fn token(&mut self, token: &str) -> Option<()> {
        self.space();
        self.rest = self.rest.strip_prefix(token)?;
        Some(())
    }
    fn ident(&mut self) -> Option<&'a str> {
        self.space();
        let n = self
            .rest
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
            .count();
        if n == 0 {
            return None;
        }
        let (s, rest) = self.rest.split_at(n);
        self.rest = rest;
        Some(s)
    }
    fn string(&mut self) -> Option<String> {
        self.space();
        let (s, n) = quoted(self.rest)?;
        self.rest = &self.rest[n..];
        Some(s)
    }
    fn list(&mut self) -> Option<Vec<String>> {
        self.token("[")?;
        let mut result = vec![];
        loop {
            self.space();
            if let Some(rest) = self.rest.strip_prefix(']') {
                self.rest = rest;
                return Some(result);
            }
            if result.len() >= 64 {
                return None;
            }
            result.push(self.string()?);
            self.space();
            if self.rest.starts_with(']') {
                continue;
            }
            self.token(",")?;
        }
    }
}
fn safe_prefix(tokens: &[String]) -> String {
    let allowed = [
        "git",
        "status",
        "diff",
        "log",
        "show",
        "branch",
        "push",
        "pull",
        "fetch",
        "npm",
        "run",
        "test",
        "build",
        "cargo",
        "check",
        "node",
        "ls",
        "pwd",
        "cat",
        "docker",
        "ps",
        "inspect",
        "logs",
        "rm",
        "-rf",
        "--short",
        "--version",
    ];
    tokens
        .iter()
        .map(|s| {
            if allowed.contains(&s.as_str()) {
                s.as_str()
            } else {
                "[argument hidden]"
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}
fn parse_rules(text: &str) -> Option<Vec<(String, String)>> {
    let mut parser = RuleParser { rest: text };
    let mut result = vec![];
    loop {
        parser.space();
        if parser.rest.is_empty() {
            return Some(result);
        }
        if result.len() >= MAX_ITEMS {
            return None;
        }
        if parser.ident()? != "prefix_rule" {
            return None;
        }
        parser.token("(")?;
        let mut pattern = None;
        let mut decision = None;
        let mut keys = BTreeSet::new();
        loop {
            parser.space();
            if let Some(rest) = parser.rest.strip_prefix(')') {
                parser.rest = rest;
                break;
            }
            let key = parser.ident()?;
            if !keys.insert(key) {
                return None;
            }
            parser.token("=")?;
            match key {
                "pattern" => pattern = Some(parser.list()?),
                "decision" => decision = Some(parser.string()?),
                "justification" => {
                    parser.string()?;
                }
                "match" | "not_match" => {
                    parser.list()?;
                }
                _ => return None,
            }
            parser.space();
            if parser.rest.starts_with(')') {
                continue;
            }
            parser.token(",")?;
        }
        let pattern = pattern.filter(|p| !p.is_empty())?;
        let decision =
            decision.filter(|d| matches!(d.as_str(), "allow" | "prompt" | "forbidden"))?;
        result.push((safe_prefix(&pattern), decision));
    }
}

// List names and sizes only. Paths are scoped to a resolved user directory.
async fn find_files(
    docker: &Docker,
    id: &str,
    root: &str,
    pattern: &str,
    depth: &str,
) -> Result<Vec<(u64, String)>, Failure> {
    if !safe_path(root) {
        return Err(Failure::Unsupported);
    }
    let args = [
        "/usr/bin/find",
        root,
        "-maxdepth",
        depth,
        "-type",
        "f",
        "-name",
        pattern,
        "-printf",
        "%s\t%p\n",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    let bytes = exec_bytes(docker, id, args, 128 * 1024).await?;
    let text = std::str::from_utf8(&bytes).map_err(|_| Failure::Unsupported)?;
    let mut files = vec![];
    for line in text.lines() {
        let (size, path) = line.split_once('\t').ok_or(Failure::Unsupported)?;
        if !within(path, root) {
            return Err(Failure::Unsupported);
        }
        files.push((
            size.parse().map_err(|_| Failure::Unsupported)?,
            path.to_owned(),
        ));
    }
    files.sort_by(|a, b| a.1.cmp(&b.1));
    Ok(files)
}

fn skill_description(text: &str) -> (Option<String>, Option<String>) {
    let Some(front) = text
        .strip_prefix("---\n")
        .and_then(|s| s.split_once("\n---").map(|(f, _)| f))
    else {
        return (None, None);
    };
    let mut title = None;
    let mut description = None;
    for line in front.lines() {
        if let Some(v) = line.strip_prefix("name:") {
            title = name(v.trim().trim_matches(['"', '\'']));
        }
        if let Some(v) = line.strip_prefix("description:") {
            let v = v.trim().trim_matches(['"', '\'']);
            if !v.is_empty() && !matches!(v, "|" | ">") {
                description = display_text(v);
            }
        }
    }
    (title, description)
}
// Check only the first archive header. A missing optional directory is distinct
// from a source that Docker could not inspect.
async fn directory_present(docker: &Docker, id: &str, root: &str) -> Result<bool, Failure> {
    if !safe_path(root) {
        return Err(Failure::Unsupported);
    }
    let options = DownloadFromContainerOptionsBuilder::default()
        .path(root)
        .build();
    let stream = docker.download_from_container(id, Some(options));
    futures_util::pin_mut!(stream);
    let mut header = Vec::new();
    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(chunk) => {
                let n = (512 - header.len()).min(chunk.len());
                header.extend_from_slice(&chunk[..n]);
                if header.len() == 512 {
                    return if header[156] == b'5' {
                        Ok(true)
                    } else {
                        Err(Failure::Unsupported)
                    };
                }
            }
            Err(error) => {
                return match failure(error) {
                    Failure::Removed => Ok(false),
                    other => Err(other),
                };
            }
        }
    }
    Err(Failure::Unavailable)
}

async fn skills(docker: &Docker, id: &str, root: &str) -> Section {
    let section = Section::new("skills", "Personal skills", root, "SKILL.md");
    let files = match find_files(docker, id, root, "SKILL.md", "4").await {
        Ok(files) => files,
        Err(e) => {
            if matches!(directory_present(docker, id, root).await, Ok(false)) {
                let mut missing = section;
                missing.status = "unset".into();
                return missing;
            }
            return failure_section(section, e);
        }
    };
    let partial = files.len() > MAX_ITEMS;
    let records = stream::iter(
        files
            .into_iter()
            .take(MAX_ITEMS)
            .map(|(_, path)| async move {
                let fallback = path.rsplit('/').nth(1).and_then(name);
                let data = download(docker, id, &path).await.ok();
                let (title, description) = data
                    .as_deref()
                    .map(skill_description)
                    .unwrap_or((None, None));
                (title.or(fallback), description, path, data.is_some())
            }),
    )
    .buffer_unordered(8)
    .collect::<Vec<_>>()
    .await;
    let mut section = section;
    for (title, description, path, read) in records {
        let Some(title) = title else {
            section.status = "partial".into();
            continue;
        };
        section.item(
            title,
            "Skill",
            description,
            if read {
                "Found"
            } else {
                "Metadata unavailable"
            },
        );
        if let Some(item) = section.items.last_mut() {
            item.source = path;
        }
        if !read {
            section.status = "partial".into();
        }
    }
    section.items.sort_by(|a, b| a.name.cmp(&b.name));
    if partial {
        section.status = "partial".into();
    }
    if section.status == "partial" {
        section.note = Some("Some skill sources could not be inspected.".into());
    }
    section
}

async fn codex_hooks(docker: &Docker, id: &str, config: &str, inline: Option<bool>) -> Section {
    let path = format!("{config}/hooks.json");
    let mut section = match download(docker, id, &path).await {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(root) if root.is_object() => json_hooks(&root, &path),
            _ => Section::new("hooks", "Hooks", &path, "hooks")
                .failed("unsupported", "Hook declarations could not be interpreted."),
        },
        Err(Failure::Removed) => {
            let mut section = Section::new("hooks", "Hooks", &path, "hooks");
            section.status = "unset".into();
            section
        }
        Err(e) => failure_section(Section::new("hooks", "Hooks", &path, "hooks"), e),
    };
    if inline == Some(true) {
        if section.status == "unset" {
            section.status = "ready".into();
        }
        section.item("Inline hooks".into(), "Configuration", None, "Declared");
        if let Some(item) = section.items.last_mut() {
            item.source = format!("{config}/config.toml");
        }
    } else if inline.is_none() && matches!(section.status.as_str(), "ready" | "unset") {
        section.status = "partial".into();
    }
    section.note = Some("User hooks.json and base config.toml only. Trust, project hooks and runtime execution are unverified.".into());
    section
}

async fn codex_skills(docker: &Docker, id: &str, home: &str, config: &str) -> Section {
    let config_root = format!("{config}/skills");
    let agents_root = format!("{home}/.agents/skills");
    let (mut result, other) = tokio::join!(
        skills(docker, id, &config_root),
        skills(docker, id, &agents_root)
    );
    result.label = "Skills".into();
    for item in &mut result.items {
        if item.source.starts_with(&format!("{config_root}/.system/")) {
            item.kind = "System skill".into();
        }
    }
    let incomplete = |s: &Section| !matches!(s.status.as_str(), "ready" | "unset");
    let any_available = result.status == "ready" || other.status == "ready";
    let failed = incomplete(&result) || incomplete(&other);
    let both_missing = result.status == "unset" && other.status == "unset";
    result.items.extend(other.items);
    result
        .items
        .sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.source.cmp(&b.source)));
    let overflow = result.items.len() > MAX_ITEMS;
    result.items.truncate(MAX_ITEMS);
    result.status = if failed && !any_available {
        "unavailable"
    } else if failed || overflow {
        "partial"
    } else if both_missing {
        "unset"
    } else {
        "ready"
    }
    .into();
    result.note = Some(format!(
        "Skill files checked in {config_root} and {agents_root}. Enablement and runtime use are unverified."
    ));
    result
}

async fn instructions(docker: &Docker, id: &str, root: &str, agent: Agent) -> Section {
    let mut section = Section::new("instructions", "Instructions", root, "User instructions");
    let names: &[&str] = if agent == Agent::Codex {
        &["AGENTS.override.md", "AGENTS.md"]
    } else {
        &["CLAUDE.md"]
    };
    for filename in names {
        let files = match find_files(docker, id, root, filename, "1").await {
            Ok(files) => files,
            Err(e) => return failure_section(section, e),
        };
        if let Some((size, path)) = files
            .into_iter()
            .find(|(size, _)| *size > 0 || agent == Agent::Claude)
        {
            let _ = size;
            section.source = path;
            section.item((*filename).into(), "File", None, "Found");
            return section;
        }
    }
    section.status = "unset".into();
    section.note = Some("No applicable user instruction file was found in this directory.".into());
    section
}
async fn command_rules(docker: &Docker, id: &str, root: &str) -> Section {
    let section = Section::new("rules", "Command rules", root, "prefix_rule");
    let files = match find_files(docker, id, root, "*.rules", "1").await {
        Ok(files) => files,
        Err(e) => return failure_section(section, e),
    };
    if files.len() > MAX_ITEMS {
        return section.failed("unsupported", "Too many rule files to account for safely.");
    }
    let mut section = section;
    for (_, path) in files {
        let Ok(text) = download(docker, id, &path).await else {
            return section.failed(
                "unsupported",
                "A rule file could not be read. Its total is unknown.",
            );
        };
        let Some(rules) = parse_rules(&text) else {
            section.source = path;
            return section.failed(
                "unsupported",
                "Unsupported format. Command rule total is unknown.",
            );
        };
        for (prefix, decision) in rules {
            if section.items.len() >= MAX_ITEMS {
                return section.failed(
                    "unsupported",
                    "Command rule total exceeds the display limit.",
                );
            }
            section.item(prefix, "Command prefix", None, &decision);
            if let Some(item) = section.items.last_mut() {
                item.source = path.clone();
            }
        }
    }
    section.note = Some(
        "Rules apply to commands outside the sandbox. A prefix can match further arguments.".into(),
    );
    section
}

pub(crate) fn timed_out(agent: Agent, profile: &Profile) -> Vec<Section> {
    let source = profile
        .config_home
        .as_deref()
        .unwrap_or("User configuration");
    let fields: &[(&str, &str, &str)] = match agent {
        Agent::Claude => &[
            ("mcp", "MCP servers", "mcpServers"),
            ("skills", "Personal skills", "skills"),
            ("plugins", "Plugins", "enabledPlugins"),
            ("instructions", "Instructions", "CLAUDE.md"),
            ("hooks", "Hooks", "hooks"),
            ("mode", "Default mode", "permissions.defaultMode"),
            ("sandbox", "Sandbox", "sandbox.enabled"),
            ("allow", "Allow rules", "permissions.allow"),
            ("ask", "Ask rules", "permissions.ask"),
            ("deny", "Deny rules", "permissions.deny"),
        ],
        Agent::Codex => &[
            ("mcp", "MCP servers", "mcp_servers"),
            ("plugins", "Plugins", "plugins"),
            ("hooks", "Hooks", "hooks"),
            ("skills", "Skills", "SKILL.md"),
            ("instructions", "Instructions", "AGENTS.md"),
            ("approval", "Approval policy", "approval_policy"),
            ("sandbox", "Sandbox mode", "sandbox_mode"),
            ("rules", "Command rules", "prefix_rule"),
        ],
        Agent::Kimi => &[],
    };
    fields
        .iter()
        .map(|(key, label, field)| {
            Section::new(key, label, source, field).failed(
                "unavailable",
                "The profile check timed out. Retry the refresh.",
            )
        })
        .collect()
}

pub(crate) async fn read_settings(
    docker: &Docker,
    id: &str,
    agent: Agent,
    profile: &Profile,
) -> Vec<Section> {
    let (Some(home), Some(config)) = (profile.home.as_deref(), profile.config_home.as_deref())
    else {
        return vec![];
    };
    if !profile.verified {
        return vec![];
    }
    let mut sections = vec![];
    match agent {
        Agent::Claude => {
            let path = format!("{config}/settings.json");
            let result = download(docker, id, &path)
                .await
                .and_then(|s| serde_json::from_str::<Value>(&s).map_err(|_| Failure::Unsupported));
            match result {
                Ok(root) if root.is_object() => sections.extend(claude_settings(&root, &path)),
                other => {
                    let e = other.err().unwrap_or(Failure::Unsupported);
                    for (key, label, field) in [
                        ("mode", "Default mode", "permissions.defaultMode"),
                        ("sandbox", "Sandbox", "sandbox.enabled"),
                        ("allow", "Allow rules", "permissions.allow"),
                        ("ask", "Ask rules", "permissions.ask"),
                        ("deny", "Deny rules", "permissions.deny"),
                        ("plugins", "Plugins", "enabledPlugins"),
                        ("hooks", "Hooks", "hooks"),
                    ] {
                        sections.push(failure_section(Section::new(key, label, &path, field), e));
                    }
                }
            }
            let mcp_path = format!("{home}/.claude.json");
            sections.push(
                match download(docker, id, &mcp_path).await.and_then(|s| {
                    serde_json::from_str::<Value>(&s).map_err(|_| Failure::Unsupported)
                }) {
                    Ok(root) if root.is_object() => claude_mcp(&root, &mcp_path),
                    other => failure_section(
                        Section::new("mcp", "MCP servers", &mcp_path, "mcpServers"),
                        other.err().unwrap_or(Failure::Unsupported),
                    ),
                },
            );
            let installed_path = format!("{config}/plugins/installed_plugins.json");
            if let Ok(text) = download(docker, id, &installed_path).await
                && let Ok(root) = serde_json::from_str::<Value>(&text)
                && let Some(installed) = root.get("plugins").and_then(Value::as_object)
                && let Some(plugins) = sections.iter_mut().find(|s| s.key == "plugins")
            {
                for item in &mut plugins.items {
                    if installed
                        .get(&item.name)
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty())
                    {
                        item.state.push_str(" · Installation recorded");
                    }
                }
                plugins.note = Some(format!(
                    "Enablement comes from user settings. Installation checked separately in {installed_path}."
                ));
            }
            sections.push(skills(docker, id, &format!("{config}/skills")).await);
            sections.push(instructions(docker, id, config, agent).await);
        }
        Agent::Codex => {
            let path = format!("{config}/config.toml");
            let result = download(docker, id, &path)
                .await
                .and_then(|s| parse_toml(&s).ok_or(Failure::Unsupported));
            let inline_hooks = result
                .as_ref()
                .ok()
                .map(|fields| field(fields, &["hooks"]).is_some());
            match result {
                Ok(fields) => {
                    let mut values = codex_config(&fields, &path);
                    if let Some(selected) = field(&fields, &["profile"]) {
                        let profile_name =
                            selected.as_ref().and_then(TomlScalar::text).filter(|s| {
                                !s.is_empty()
                                    && s.len() <= 64
                                    && !s.contains("..")
                                    && s.bytes()
                                        .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
                            });
                        if let Some(profile_name) = profile_name {
                            let profile_path = format!("{config}/{profile_name}.config.toml");
                            let inline = fields.keys().any(|k| {
                                k.len() >= 2 && k[0] == "profiles" && k[1] == profile_name
                            });
                            match download(docker, id, &profile_path).await {
                                Ok(text) => match parse_toml(&text) {
                                    Some(extra) => {
                                        let overrides = codex_config(&extra, &profile_path);
                                        for section in &mut values {
                                            let field = match section.key.as_str() {
                                                "approval" => "approval_policy",
                                                "sandbox" => "sandbox_mode",
                                                "mcp" => "mcp_servers",
                                                "plugins" => "plugins",
                                                _ => continue,
                                            };
                                            if extra
                                                .keys()
                                                .any(|k| k.first().is_some_and(|s| s == field))
                                            {
                                                if let Some(override_value) =
                                                    overrides.iter().find(|s| s.key == section.key)
                                                {
                                                    *section = override_value.clone();
                                                    section.note = Some(format!(
                                                        "User profile {profile_name}."
                                                    ));
                                                }
                                            }
                                        }
                                    }
                                    None => {
                                        for section in values.iter_mut().filter(|s| s.key != "mcp")
                                        {
                                            section.status = "unsupported".into();
                                            section.value = None;
                                            section.source = profile_path.clone();
                                            section.note = Some("The selected profile format could not be interpreted.".into());
                                        }
                                    }
                                },
                                Err(Failure::Removed) if inline => (),
                                Err(_) => {
                                    for section in values.iter_mut().filter(|s| s.key != "mcp") {
                                        section.status = "unavailable".into();
                                        section.value = None;
                                        section.source = profile_path.clone();
                                        section.note = Some(
                                            "The selected profile could not be checked.".into(),
                                        );
                                    }
                                }
                            }
                        } else {
                            for section in values.iter_mut().filter(|s| s.key != "mcp") {
                                section.status = "unsupported".into();
                                section.value = None;
                                section.note =
                                    Some("The selected profile name could not be resolved.".into());
                            }
                        }
                    }
                    sections.extend(values);
                }
                Err(e) => {
                    for (key, label, field) in [
                        ("approval", "Approval policy", "approval_policy"),
                        ("sandbox", "Sandbox mode", "sandbox_mode"),
                        ("mcp", "MCP servers", "mcp_servers"),
                        ("plugins", "Plugins", "plugins"),
                    ] {
                        sections.push(failure_section(Section::new(key, label, &path, field), e));
                    }
                }
            }
            sections.push(codex_hooks(docker, id, config, inline_hooks).await);
            sections.push(command_rules(docker, id, &format!("{config}/rules")).await);
            sections.push(codex_skills(docker, id, home, config).await);
            sections.push(instructions(docker, id, config, agent).await);
        }
        Agent::Kimi => (),
    }
    sections
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn claude_scopes_rules_and_redaction() {
        let root: Value = serde_json::from_str(r#"{"permissions":{"defaultMode":"default","allow":["Bash(git status)","Read(~/Documents/**)","Bash(echo secret)"],"deny":["Write(*)"]},"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"secret"}]}]},"enabledPlugins":{"example@market":true}}"#).unwrap();
        let sections = claude_settings(&root, "/home/agent/.claude/settings.json");
        let allow = sections.iter().find(|s| s.key == "allow").unwrap();
        assert_eq!(allow.items.len(), 3);
        assert_eq!(allow.items[0].name, "Bash(git status)");
        assert_eq!(allow.items[2].name, "Bash([arguments hidden])");
        assert!(
            !serde_json::to_string(&sections)
                .unwrap()
                .contains("echo secret")
        );
        assert_eq!(
            sections.iter().find(|s| s.key == "hooks").unwrap().items[0].kind,
            "command"
        );
        let mcp = claude_mcp(
            &serde_json::json!({"mcpServers":{"one":{"command":"private","env":{"TOKEN":"secret"}}},
            "projects":{"x":{"mcpServers":{"two":{}}}}}),
            "/home/agent/.claude.json",
        );
        assert_eq!(mcp.items.len(), 1);
        assert_eq!(mcp.items[0].kind, "stdio");
    }
    #[test]
    fn codex_native_settings_and_rules() {
        let fields = parse_toml("approval_policy = 'on-request'\nsandbox_mode = \"workspace-write\"\n[mcp_servers.github]\ncommand = \"private\"\n[mcp_servers.remote]\nurl = \"https://example.com\"\n").unwrap();
        let sections = codex_config(&fields, "/home/agent/.codex/config.toml");
        assert_eq!(sections[0].value.as_deref(), Some("on-request"));
        assert_eq!(sections[2].items.len(), 2);
        let hooks = parse_toml("[[hooks.SessionStart]]\nmatcher = \"startup\"\n[[hooks.SessionStart.hooks]]\ntype = \"command\"\ncommand = \"private-canary\"\n[features]\nhooks = true\n").unwrap();
        assert!(field(&hooks, &["hooks"]).is_some());
        assert!(!format!("{hooks:?}").contains("private-canary"));
        let hook_json: Value = serde_json::from_str(r#"{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"private-canary"}]}]}}"#).unwrap();
        let declared = json_hooks(&hook_json, "hooks.json");
        assert_eq!(declared.items.len(), 1);
        assert_eq!(declared.items[0].name, "PreToolUse");
        assert!(!format!("{declared:?}").contains("private-canary"));
        let plugins = parse_toml("[plugins.\"example@market\"]\nenabled = true\n[plugins.\"other@market\"]\nenabled = false\n").unwrap();
        let sections = codex_config(&plugins, "config.toml");
        let plugins = sections.iter().find(|s| s.key == "plugins").unwrap();
        assert_eq!(plugins.items.len(), 2);
        assert_eq!(plugins.items[0].state, "Enabled in settings");
        assert_eq!(plugins.items[1].state, "Disabled in settings");
        let rules = parse_rules("prefix_rule(pattern=[\"git\", \"status\"], decision=\"allow\")\n# next\nprefix_rule(pattern=['git','push','--token','abc'], decision='prompt', justification='private')").unwrap();
        assert_eq!(rules[0], ("git status".into(), "allow".into()));
        assert!(!rules[1].0.contains("abc"));
        let multiline = parse_toml("[mcp_servers.docs]\nargs = [\n  \"one\", # comment\n  \"two\",\n]\ncommand = \"example\"\n").unwrap();
        assert_eq!(
            codex_config(&multiline, "config.toml")[2].items[0].kind,
            "stdio"
        );
        assert!(parse_toml("args = [}\n").is_none());
        assert!(parse_rules("load('evil')").is_none());
        assert!(parse_toml("approval_policy = \"\"\"complex\"\"\"").is_none());
        assert!(!safe_path("/home/agent/../root"));
    }
}
