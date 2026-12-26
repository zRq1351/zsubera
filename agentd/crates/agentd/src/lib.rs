//! agentd: JSON-RPC policy/audit sidecar implementing the v0.1 contract.
//! Policy decisions and audit writes are synchronous; any missing session,
//! confirmation or audit write failure maps to deny (fail-closed).

use agent_audit::{AuditSink, NewAudit};
use agent_core::action::{Action, Preview, Risk, Target};
use agent_core::audit::Consent;
use agent_core::hashing::sha256_json_hex;
use agent_policy::{DecisionKind, PolicyConfig};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const PROTOCOL_VERSION: &str = agent_core::PROTOCOL_VERSION;
pub const DEFAULT_CONFIRM_TTL_MS: u64 = 120_000;
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;
pub const MAX_AUDIT_LIMIT: usize = 200;

#[derive(Debug)]
struct Session {
    #[allow(dead_code)]
    profile_id: String,
}

#[derive(Debug)]
struct PendingConfirmation {
    task_id: String,
    action: Action,
    created_at: Instant,
}

pub struct ServerState {
    expected_token: String,
    policy: PolicyConfig,
    audit: Box<dyn AuditSink>,
    sessions: HashMap<String, Session>,
    pending: HashMap<String, PendingConfirmation>,
    next_id: u64,
    confirm_ttl: Duration,
}

impl ServerState {
    pub fn new(
        expected_token: impl Into<String>,
        policy: PolicyConfig,
        audit: Box<dyn AuditSink>,
    ) -> Self {
        Self {
            expected_token: expected_token.into(),
            policy,
            audit,
            sessions: HashMap::new(),
            pending: HashMap::new(),
            next_id: 0,
            confirm_ttl: Duration::from_millis(DEFAULT_CONFIRM_TTL_MS),
        }
    }

    pub fn with_confirm_ttl(mut self, ttl: Duration) -> Self {
        self.confirm_ttl = ttl;
        self
    }

    fn alloc_id(&mut self) -> u64 {
        self.next_id += 1;
        self.next_id
    }

    fn next_preview_id(&mut self) -> String {
        format!("pv-{:04}", self.alloc_id())
    }

    fn require_session(&self, task_id: &str) -> Result<&Session, (i64, String)> {
        self.sessions
            .get(task_id)
            .ok_or((-32003, "session invalid or task ended".to_string()))
    }

    fn record(
        &mut self,
        task_id: &str,
        action: &Action,
        decision: &str,
        consent: Option<Consent>,
        result: &str,
    ) -> Result<(), ()> {
        let entry = NewAudit {
            task_id: task_id.to_string(),
            action_id: action.id.clone(),
            action_type: action.action_type.clone(),
            target: action.target.to_audit_string(),
            risk: action.risk.as_str().to_string(),
            decision: decision.to_string(),
            consent,
            result: result.to_string(),
            recorded_at: now_iso8601(),
        };
        self.audit.append(entry).map(|_| ()).map_err(|_| ())
    }

    /// Handle one JSON-RPC request object and return one response object.
    pub fn handle_request(&mut self, request: Value) -> Value {
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let method = match request.get("method").and_then(Value::as_str) {
            Some(m) => m.to_string(),
            None => return rpc_error(id, -32602, "missing method"),
        };
        let params = request.get("params").cloned().unwrap_or_else(|| json!({}));

        let outcome: Result<Value, (i64, String)> = match method.as_str() {
            "session.start" => self.session_start(&params),
            "health.ping" => Ok(json!({"status": "ok", "version": PROTOCOL_VERSION})),
            "action.authorize" => self.action_authorize(&params),
            "confirmation.resolve" => self.confirmation_resolve(&params),
            "preview.get" => self.preview_get(&params),
            "audit.query" => self.audit_query(&params),
            "task.event" => self.task_event(&params),
            _ => Err((-32601, format!("method not found: {method}"))),
        };

        match outcome {
            Ok(result) => rpc_ok(id, result),
            Err((code, message)) => rpc_error(id, code, &message),
        }
    }

    fn session_start(&mut self, params: &Value) -> Result<Value, (i64, String)> {
        let task_id = params.get("task_id").and_then(Value::as_str).unwrap_or("");
        let profile_id = params
            .get("profile_id")
            .and_then(Value::as_str)
            .unwrap_or("");
        let version = params
            .get("protocol_version")
            .and_then(Value::as_str)
            .unwrap_or("");
        let token = params.get("token").and_then(Value::as_str).unwrap_or("");

        if task_id.is_empty()
            || profile_id.is_empty()
            || version != PROTOCOL_VERSION
            || token != self.expected_token
        {
            return Err((
                -32602,
                "invalid protocol_version, token or empty id".to_string(),
            ));
        }

        let session_id = format!("sess-{:04}", self.alloc_id());
        self.sessions.insert(
            task_id.to_string(),
            Session {
                profile_id: profile_id.to_string(),
            },
        );
        Ok(json!({"session_id": session_id}))
    }
    fn action_authorize(&mut self, params: &Value) -> Result<Value, (i64, String)> {
        let task_id = params
            .get("task_id")
            .and_then(Value::as_str)
            .ok_or((-32602, "params require task_id and action".to_string()))?
            .to_string();
        let Some(action_value) = params.get("action").cloned() else {
            return Err((-32602, "params require task_id and action".to_string()));
        };
        self.require_session(&task_id)?;

        let action: Action = match serde_json::from_value(action_value) {
            Ok(action) => action,
            Err(_) => return Ok(json!({"decision": "deny", "reason": "schema_invalid"})),
        };

        let decision = self.policy.evaluate(&action);
        match decision.decision {
            DecisionKind::Deny => {
                if self
                    .record(&task_id, &action, "deny", None, "rejected")
                    .is_err()
                {
                    return Ok(json!({"decision": "deny", "reason": "audit_write_failed"}));
                }
                Ok(json!({"decision": "deny", "reason": decision.reason}))
            }
            DecisionKind::Allow => {
                let consent = if decision.reason == "ok_with_preview" {
                    action.preview.as_ref().map(|preview| Consent {
                        by: "system".to_string(),
                        at: now_iso8601(),
                        preview_hash: Some(preview_hash(preview)),
                    })
                } else {
                    None
                };
                if self
                    .record(&task_id, &action, "allow", consent, "committed")
                    .is_err()
                {
                    return Ok(json!({"decision": "deny", "reason": "audit_write_failed"}));
                }
                Ok(json!({"decision": "allow", "reason": decision.reason}))
            }
            DecisionKind::Confirm => {
                let preview_id = self.next_preview_id();
                let ttl_ms = self.confirm_ttl.as_millis() as u64;
                self.pending.insert(
                    preview_id.clone(),
                    PendingConfirmation {
                        task_id,
                        action,
                        created_at: Instant::now(),
                    },
                );
                Ok(json!({
                    "decision": "confirm",
                    "reason": decision.reason,
                    "preview_id": preview_id,
                    "expires_in_ms": ttl_ms
                }))
            }
        }
    }
    fn confirmation_resolve(&mut self, params: &Value) -> Result<Value, (i64, String)> {
        let confirmation_id = params
            .get("confirmation_id")
            .and_then(Value::as_str)
            .ok_or((
                -32602,
                "params require confirmation_id and approved".to_string(),
            ))?
            .to_string();
        let approved = params.get("approved").and_then(Value::as_bool).ok_or((
            -32602,
            "params require confirmation_id and approved".to_string(),
        ))?;
        if let Some(task_id) = params.get("task_id").and_then(Value::as_str) {
            self.require_session(task_id)?;
        }

        let Some(pending) = self.pending.remove(&confirmation_id) else {
            return Ok(json!({"decision": "deny", "reason": "confirmation_expired"}));
        };
        if self.require_session(&pending.task_id).is_err() {
            self.pending.insert(confirmation_id, pending);
            return Err((-32003, "session invalid or task ended".to_string()));
        }

        if pending.created_at.elapsed() >= self.confirm_ttl {
            let reason = if self
                .record(&pending.task_id, &pending.action, "deny", None, "aborted")
                .is_err()
            {
                "audit_write_failed"
            } else {
                "confirmation_expired"
            };
            return Ok(json!({"decision": "deny", "reason": reason}));
        }

        let consent = Consent {
            by: "user".to_string(),
            at: now_iso8601(),
            preview_hash: pending.action.preview.as_ref().map(preview_hash),
        };

        if !approved {
            let reason = if self
                .record(
                    &pending.task_id,
                    &pending.action,
                    "deny",
                    Some(consent),
                    "rejected",
                )
                .is_err()
            {
                "audit_write_failed"
            } else {
                "user_rejected"
            };
            return Ok(json!({"decision": "deny", "reason": reason}));
        }

        match self.record(
            &pending.task_id,
            &pending.action,
            "allow",
            Some(consent),
            "committed",
        ) {
            Ok(()) => Ok(json!({
                "decision": "allow",
                "consent_id": format!("consent-{confirmation_id}")
            })),
            Err(()) => Ok(json!({"decision": "deny", "reason": "audit_write_failed"})),
        }
    }
    fn preview_get(&self, params: &Value) -> Result<Value, (i64, String)> {
        let preview_id = params
            .get("preview_id")
            .and_then(Value::as_str)
            .ok_or((-32602, "params require preview_id".to_string()))?;
        match self.pending.get(preview_id) {
            Some(pending) => {
                self.require_session(&pending.task_id)?;
                Ok(json!({"preview": pending.action.preview.clone()}))
            }
            None => Err((-32602, "preview not found".to_string())),
        }
    }

    fn audit_query(&self, params: &Value) -> Result<Value, (i64, String)> {
        let task_id = params
            .get("task_id")
            .and_then(Value::as_str)
            .ok_or((-32602, "params require task_id".to_string()))?
            .to_string();
        self.require_session(&task_id)?;
        let limit = params
            .get("limit")
            .and_then(Value::as_u64)
            .map(|value| value as usize)
            .unwrap_or(50)
            .clamp(1, MAX_AUDIT_LIMIT);
        let offset = params
            .get("cursor")
            .and_then(Value::as_str)
            .and_then(|value| value.parse::<usize>().ok())
            .unwrap_or(0);

        let all = self.audit.records(&task_id);
        let total = all.len();
        let page: Vec<_> = all.into_iter().skip(offset).take(limit).collect();
        let next_cursor = if offset + page.len() < total {
            Value::String((offset + page.len()).to_string())
        } else {
            Value::Null
        };
        let records: Vec<Value> = page
            .into_iter()
            .map(|record| serde_json::to_value(record).unwrap_or(Value::Null))
            .collect();
        Ok(json!({"records": records, "next_cursor": next_cursor}))
    }

    /// Record a terminal task event (cancel or error) through the same durable
    /// audit sink. Always a deny decision; never allows an action.
    fn task_event(&mut self, params: &Value) -> Result<Value, (i64, String)> {
        let task_id = params
            .get("task_id")
            .and_then(Value::as_str)
            .ok_or((-32602, "params require task_id and event".to_string()))?
            .to_string();
        let event = params
            .get("event")
            .and_then(Value::as_str)
            .ok_or((-32602, "params require task_id and event".to_string()))?
            .to_string();
        let reason = params
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        self.require_session(&task_id)?;
        if event != "cancel" && event != "error" {
            return Err((-32602, "event must be cancel or error".to_string()));
        }
        let action = Action {
            id: format!("task-{event}"),
            action_type: format!("task_{event}"),
            risk: Risk::Read,
            target: Target {
                tab_id: 0,
                frame_id: "task".into(),
                ax_node_id: None,
                selector: None,
            },
            summary: format!("task {event}: {reason}"),
            expected_effect: None,
            preview: None,
            site_policy: None,
        };
        let result = if event == "cancel" {
            "aborted"
        } else {
            "failed"
        };
        match self.record(&task_id, &action, "deny", None, result) {
            Ok(()) => Ok(json!({"recorded": true})),
            Err(()) => Ok(json!({"recorded": false, "reason": "audit_write_failed"})),
        }
    }
}

fn preview_hash(preview: &Preview) -> String {
    let value = serde_json::to_value(preview).unwrap_or(Value::Null);
    sha256_json_hex(&value)
}

fn now_iso8601() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn rpc_ok(id: Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}
/// Serve newline-delimited JSON-RPC over a Windows named pipe.
#[cfg(windows)]
pub async fn serve_named_pipe(
    pipe_name: &str,
    state: Arc<tokio::sync::Mutex<ServerState>>,
) -> std::io::Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let mut server = ServerOptions::new()
        .first_pipe_instance(true)
        .create(pipe_name)?;
    loop {
        server.connect().await?;
        let connected = server;
        server = ServerOptions::new().create(pipe_name)?;
        let state = Arc::clone(&state);
        tokio::spawn(async move {
            if let Err(err) = handle_pipe_connection(connected, state).await {
                eprintln!("agentd connection error: {err}");
            }
        });
    }
}

#[cfg(windows)]
async fn handle_pipe_connection<S>(
    stream: S,
    state: Arc<tokio::sync::Mutex<ServerState>>,
) -> std::io::Result<()>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let (reader, mut writer) = tokio::io::split(stream);
    let mut lines = BufReader::new(reader).lines();
    while let Some(line) = lines.next_line().await? {
        let too_large = line.len() > MAX_FRAME_BYTES;
        let response = if too_large {
            rpc_error(Value::Null, -32602, "frame too large")
        } else {
            match serde_json::from_str::<Value>(&line) {
                Ok(value) => {
                    let mut guard = state.lock().await;
                    guard.handle_request(value)
                }
                Err(err) => rpc_error(Value::Null, -32602, &format!("parse error: {err}")),
            }
        };
        let mut bytes = serde_json::to_vec(&response).unwrap_or_else(|_| {
            br#"{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"internal"}}"#.to_vec()
        });
        bytes.push(b'\n');
        writer.write_all(&bytes).await?;
        writer.flush().await?;
        if too_large {
            break;
        }
    }
    Ok(())
}
