use crate::config::{auth_file, origin, user_agent, CliError};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthState {
    pub origin: String,
    pub client_id: String,
    #[serde(default)]
    pub access_token: String,
    pub refresh_token: String,
    #[serde(default)]
    pub expires_at: u64,
    #[serde(default, skip_serializing_if = "is_false")]
    pub ci: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn http_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_recv_response(Some(Duration::from_secs(120)))
        .build()
        .into()
}

fn post_form(agent: &ureq::Agent, url: &str, params: &[(&str, &str)]) -> (bool, u16, Value) {
    let body: String = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(params.iter().copied())
        .finish();
    let resp = agent
        .post(url)
        .header("content-type", "application/x-www-form-urlencoded")
        .header("user-agent", &user_agent())
        .send(body);
    match resp {
        Ok(mut r) => {
            let status = r.status().as_u16();
            let ok = (200..300).contains(&status);
            let txt = r.body_mut().read_to_string().unwrap_or_default();
            let json = serde_json::from_str::<Value>(&txt).unwrap_or(Value::Object(Default::default()));
            (ok, status, json)
        }
        Err(_) => (false, 0, Value::Object(Default::default())),
    }
}

/// Only a web address on the server being signed in to is handed to the system, and never through a shell.
pub fn browser_command(target_url: &str, os: &str, server: &str) -> Option<(String, Vec<String>)> {
    let u = Url::parse(target_url).ok()?;
    let srv = Url::parse(server).ok()?;
    if (u.scheme() != "https" && u.scheme() != "http") || u.origin() != srv.origin() {
        return None;
    }
    let href = u.to_string();
    match os {
        "macos" => Some(("open".to_string(), vec![href])),
        "windows" => Some((
            "rundll32".to_string(),
            vec!["url.dll,FileProtocolHandler".to_string(), href],
        )),
        _ => Some(("xdg-open".to_string(), vec![href])),
    }
}

fn open_browser(url: &str, server: &str) {
    if let Some((cmd, args)) = browser_command(url, std::env::consts::OS, server) {
        let _ = Command::new(cmd)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

pub fn device_login(client_name: &str, open: bool) -> Result<AuthState, CliError> {
    let o = origin();
    let agent = http_agent();
    let (ok, status, start) = post_form(
        &agent,
        &format!("{o}/oauth/device"),
        &[("client_name", client_name)],
    );
    if !ok {
        let desc = start
            .get("error_description")
            .or_else(|| start.get("error"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        return Err(CliError::new(format!(
            "Could not start the sign-in ({status}): {desc}"
        )));
    }

    let uri = start
        .get("verification_uri_complete")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let code = start
        .get("user_code")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let device_code = start
        .get("device_code")
        .and_then(|v| v.as_str())
        .ok_or_else(|| CliError::new("Invalid /oauth/device response: missing device_code"))?;

    println!("\nOpen this link in any browser, sign in and choose Allow:\n\n  {uri}\n\nThe code is {code}. Waiting for you to approve it…");
    if open && !uri.is_empty() {
        open_browser(uri, &o);
    }

    let mut interval_ms = start
        .get("interval")
        .and_then(|v| v.as_u64())
        .unwrap_or(5)
        * 1000;
    let expires_in_ms = start
        .get("expires_in")
        .and_then(|v| v.as_u64())
        .unwrap_or(900)
        * 1000;
    let until = now_ms() + expires_in_ms;

    while now_ms() < until {
        std::thread::sleep(Duration::from_millis(interval_ms));
        let (tok_ok, tok_status, t) = post_form(
            &agent,
            &format!("{o}/oauth/token"),
            &[
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                ("device_code", device_code),
            ],
        );
        if tok_ok {
            if let Some(access_token) = t.get("access_token").and_then(|v| v.as_str()) {
                let expires_in = t.get("expires_in").and_then(|v| v.as_u64()).unwrap_or(3600);
                return Ok(AuthState {
                    origin: o,
                    client_id: t
                        .get("client_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    access_token: access_token.to_string(),
                    refresh_token: t
                        .get("refresh_token")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    expires_at: now_ms() + expires_in * 1000 - 60_000,
                    ci: false,
                });
            }
        }
        let err_code = t.get("error").and_then(|v| v.as_str()).unwrap_or("");
        if err_code == "authorization_pending" {
            continue;
        }
        if err_code == "slow_down" {
            interval_ms += 5000;
            continue;
        }
        if err_code == "access_denied" {
            return Err(CliError::new("The sign-in was declined."));
        }
        let desc = t
            .get("error_description")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| if !err_code.is_empty() { err_code } else { "" });
        return Err(CliError::new(format!(
            "The sign-in did not finish: {}",
            if desc.is_empty() {
                tok_status.to_string()
            } else {
                desc.to_string()
            }
        )));
    }
    Err(CliError::new("The sign-in code expired. Run login again."))
}

#[derive(Serialize, Deserialize)]
struct CiPayload {
    o: Option<String>,
    c: Option<String>,
    r: Option<String>,
}

pub fn encode_ci_auth(a: &AuthState) -> String {
    let payload = serde_json::json!({
        "o": a.origin,
        "c": a.client_id,
        "r": a.refresh_token,
    });
    B64.encode(payload.to_string().as_bytes())
}

pub fn decode_ci_auth(s: &str) -> Result<AuthState, CliError> {
    if let Ok(bytes) = B64.decode(s.trim()) {
        if let Ok(j) = serde_json::from_slice::<CiPayload>(&bytes) {
            if let (Some(c), Some(r)) = (j.c.filter(|x| !x.is_empty()), j.r.filter(|x| !x.is_empty())) {
                return Ok(AuthState {
                    origin: j.o.filter(|x| !x.is_empty()).unwrap_or_else(origin),
                    client_id: c,
                    refresh_token: r,
                    access_token: String::new(),
                    expires_at: 0,
                    ci: true,
                });
            }
        }
    }
    Err(CliError::new(
        "HEARTHCADE_AUTH is not a value from \"hearthcade login --ci\". Run that and store what it prints as the secret.",
    ))
}

pub fn check_server(a: AuthState, wanted: Option<&str>) -> Result<AuthState, CliError> {
    let Some(w) = wanted.filter(|s| !s.trim().is_empty()) else {
        return Ok(a);
    };
    let same = match (Url::parse(&a.origin), Url::parse(w)) {
        (Ok(u1), Ok(u2)) => u1.origin() == u2.origin(),
        _ => false,
    };
    if !same {
        return Err(CliError::new(format!(
            "{} for {}, but HEARTHCADE_URL is {w}. {}, or unset HEARTHCADE_URL.",
            if a.ci {
                "HEARTHCADE_AUTH is"
            } else {
                "You are signed in"
            },
            a.origin,
            if a.ci {
                "Run \"hearthcade login --ci\" against that server and update the secret"
            } else {
                "Run: hearthcade login"
            }
        )));
    }
    Ok(a)
}

pub fn load_auth() -> Result<AuthState, CliError> {
    let wanted = std::env::var("HEARTHCADE_URL").ok();
    if let Ok(ci_val) = std::env::var("HEARTHCADE_AUTH") {
        if !ci_val.trim().is_empty() {
            return check_server(decode_ci_auth(&ci_val)?, wanted.as_deref());
        }
    }
    let path = auth_file();
    let raw = std::fs::read_to_string(&path)
        .map_err(|_| CliError::new("Not signed in. Run: hearthcade login"))?;
    let a: AuthState = serde_json::from_str(&raw)
        .map_err(|_| CliError::new("Not signed in. Run: hearthcade login"))?;
    check_server(a, wanted.as_deref())
}

pub fn save_auth(a: &AuthState) -> Result<(), CliError> {
    if a.ci {
        return Ok(());
    }
    let path = auth_file();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| CliError::new(format!("Could not create auth dir: {e}")))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
    }
    let json = serde_json::to_string_pretty(a)
        .map_err(|e| CliError::new(format!("Could not serialize auth: {e}")))?;
    std::fs::write(&path, json)
        .map_err(|e| CliError::new(format!("Could not write {}: {e}", path.display())))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub fn refresh_auth(agent: &ureq::Agent, a: &mut AuthState) -> Result<(), CliError> {
    let (ok, _status, t) = post_form(
        agent,
        &format!("{}/oauth/token", a.origin),
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", &a.refresh_token),
            ("client_id", &a.client_id),
        ],
    );
    let access = t.get("access_token").and_then(|v| v.as_str());
    if !ok || access.is_none() {
        return Err(CliError::new(if a.ci {
            "HEARTHCADE_AUTH was refused: the authorization ended (it lasts 30 days) or was revoked in the console. Run \"hearthcade login --ci\" again and update the secret."
        } else {
            "Your sign-in ended or was revoked. Run: hearthcade login"
        }));
    }
    a.access_token = access.unwrap().to_string();
    if !a.ci {
        if let Some(rt) = t.get("refresh_token").and_then(|v| v.as_str()) {
            if !rt.is_empty() {
                a.refresh_token = rt.to_string();
            }
        }
    }
    let expires_in = t.get("expires_in").and_then(|v| v.as_u64()).unwrap_or(3600);
    a.expires_at = now_ms() + expires_in * 1000 - 60_000;
    save_auth(a)?;
    Ok(())
}
