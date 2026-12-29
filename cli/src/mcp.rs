use crate::auth::{http_agent, now_ms, refresh_auth, AuthState};
use crate::config::{user_agent, CliError};
use serde_json::{json, Value};
use std::time::Duration;

pub struct McpClient {
    auth: AuthState,
    agent: ureq::Agent,
    next_id: u64,
}

impl McpClient {
    pub fn new(auth: AuthState) -> Self {
        Self {
            auth,
            agent: http_agent(),
            next_id: 0,
        }
    }

    pub fn call(&mut self, name: &str, args: Value) -> Result<Value, CliError> {
        let mut attempt = 0u32;
        loop {
            if self.auth.access_token.is_empty() || now_ms() > self.auth.expires_at {
                refresh_auth(&self.agent, &mut self.auth)?;
            }
            self.next_id += 1;
            let payload = json!({
                "jsonrpc": "2.0",
                "id": self.next_id,
                "method": "tools/call",
                "params": {
                    "name": name,
                    "arguments": args,
                }
            });
            let url = format!("{}/mcp", self.auth.origin);
            let resp = self
                .agent
                .post(&url)
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .header("authorization", &format!("Bearer {}", self.auth.access_token))
                .header("user-agent", &user_agent())
                .send_json(&payload);

            match resp {
                Ok(mut r) => {
                    let status = r.status().as_u16();
                    if status == 401 && attempt == 0 {
                        self.auth.expires_at = 0;
                        attempt += 1;
                        continue;
                    }
                    if status >= 500 && attempt < 3 {
                        std::thread::sleep(Duration::from_millis(1000 * (1u64 << attempt)));
                        attempt += 1;
                        continue;
                    }
                    let body = r.body_mut().read_to_string().unwrap_or_default();
                    if !(200..300).contains(&status) {
                        let snippet: String = body.chars().take(400).collect();
                        return Err(CliError::new(format!(
                            "{name} failed ({status}): {snippet}"
                        )));
                    }
                    let j: Value = serde_json::from_str(&body)
                        .map_err(|e| CliError::new(format!("{name}: invalid JSON response: {e}")))?;
                    if let Some(err) = j.get("error") {
                        let msg = err
                            .get("message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("unknown MCP error");
                        return Err(CliError::new(format!("{name}: {msg}")));
                    }
                    let text = j
                        .pointer("/result/content")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter(|c| c.get("type").and_then(|t| t.as_str()) == Some("text"))
                                .filter_map(|c| c.get("text").and_then(|t| t.as_str()))
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                        .unwrap_or_default();
                    if j.pointer("/result/isError").and_then(|v| v.as_bool()) == Some(true) {
                        return Err(CliError::new(text));
                    }
                    return Ok(serde_json::from_str(&text).unwrap_or_else(|_| json!({ "text": text })));
                }
                Err(e) => {
                    if attempt < 3 {
                        std::thread::sleep(Duration::from_millis(1000 * (1u64 << attempt)));
                        attempt += 1;
                        continue;
                    }
                    return Err(CliError::new(format!("{name} failed (0): {e}")));
                }
            }
        }
    }
}
