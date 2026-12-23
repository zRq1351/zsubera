use agent_audit::{AuditError, AuditSink, MemoryAudit, NewAudit};
use agent_core::audit::{verify_chain, AuditRecord};
use agent_policy::PolicyConfig;
use agentd::ServerState;
use serde_json::{json, Value};
use std::time::Duration;

struct FailingAudit;

impl AuditSink for FailingAudit {
    fn append(&mut self, _entry: NewAudit) -> Result<AuditRecord, AuditError> {
        Err(AuditError::WriteFailed("disk full (simulated)".to_string()))
    }
    fn records(&self, _task_id: &str) -> Vec<AuditRecord> {
        Vec::new()
    }
    fn verify(&self) -> Result<(), AuditError> {
        Ok(())
    }
}

fn new_state() -> ServerState {
    ServerState::new(
        "test-token",
        PolicyConfig::default_v0_1(),
        Box::new(MemoryAudit::new()),
    )
}

fn call(state: &mut ServerState, method: &str, params: Value) -> Value {
    state.handle_request(json!({
        "jsonrpc": "2.0", "id": 1, "method": method, "params": params
    }))
}

fn start_session(state: &mut ServerState) {
    let resp = call(
        state,
        "session.start",
        json!({
            "task_id": "task-1", "profile_id": "prof-1",
            "protocol_version": "0.1", "token": "test-token"
        }),
    );
    assert!(resp.get("result").is_some(), "session.start failed: {resp}");
}

fn read_action() -> Value {
    json!({
        "id": "act-0001", "type": "read_page", "risk": "read",
        "target": {"tab_id": 12, "frame_id": "main"},
        "summary": "read page"
    })
}

fn write_action(risk: &str, amount: Option<f64>) -> Value {
    let preview = match amount {
        Some(value) => json!({"fields": ["address", "amount"], "amount": value, "currency": "CNY"}),
        None => json!({"fields": ["address"]}),
    };
    json!({
        "id": "act-0007", "type": "click", "risk": risk,
        "target": {"tab_id": 12, "frame_id": "main", "ax_node_id": "0x8a3f"},
        "summary": "submit order",
        "expected_effect": "create an order on site A",
        "preview": preview
    })
}

fn audit_records_unchecked(state: &mut ServerState, task_id: &str) -> Vec<AuditRecord> {
    let resp = call(
        state,
        "audit.query",
        json!({"task_id": task_id, "limit": 200}),
    );
    let values = resp["result"]["records"]
        .as_array()
        .unwrap_or_else(|| panic!("missing records: {resp}"));
    values
        .iter()
        .cloned()
        .map(|value| serde_json::from_value(value).expect("audit record shape"))
        .collect()
}

fn audit_records(state: &mut ServerState, task_id: &str) -> Vec<AuditRecord> {
    let records = audit_records_unchecked(state, task_id);
    verify_chain(&records).expect("audit chain must verify");
    records
}

#[test]
fn authorize_requires_session() {
    let mut state = new_state();
    let resp = call(
        &mut state,
        "action.authorize",
        json!({"task_id": "task-1", "action": read_action()}),
    );
    assert_eq!(resp["error"]["code"], -32003);
}

#[test]
fn session_start_rejects_bad_token() {
    let mut state = new_state();
    let resp = call(
        &mut state,
        "session.start",
        json!({
            "task_id": "task-1", "profile_id": "prof-1",
            "protocol_version": "0.1", "token": "wrong"
        }),
    );
    assert_eq!(resp["error"]["code"], -32602);
}

#[test]
fn read_action_is_allowed_and_audited() {
    let mut state = new_state();
    start_session(&mut state);
    let resp = call(
        &mut state,
        "action.authorize",
        json!({"task_id": "task-1", "action": read_action()}),
    );
    assert_eq!(resp["result"]["decision"], "allow");
    assert_eq!(resp["result"]["reason"], "ok");
    let records = audit_records(&mut state, "task-1");
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].decision, "allow");
    assert_eq!(records[0].result, "committed");
    assert!(records[0].consent.is_none());
}

#[test]
fn unknown_method_returns_32601() {
    let mut state = new_state();
    let resp = call(&mut state, "no.such.method", json!({}));
    assert_eq!(resp["error"]["code"], -32601);
}

#[test]
fn cross_site_write_needs_confirmation_then_allows() {
    let mut state = new_state();
    start_session(&mut state);
    let auth = call(
        &mut state,
        "action.authorize",
        json!({"task_id": "task-1", "action": write_action("write_cross_site", None)}),
    );
    assert_eq!(auth["result"]["decision"], "confirm");
    assert_eq!(auth["result"]["reason"], "write_cross_site_requires_human");
    let preview_id = auth["result"]["preview_id"].as_str().unwrap().to_string();

    let preview = call(&mut state, "preview.get", json!({"preview_id": preview_id}));
    assert!(preview["result"]["preview"]["fields"].is_array());

    let resolved = call(
        &mut state,
        "confirmation.resolve",
        json!({"confirmation_id": preview_id, "approved": true}),
    );
    assert_eq!(resolved["result"]["decision"], "allow");
    assert!(resolved["result"]["consent_id"]
        .as_str()
        .unwrap()
        .starts_with("consent-"));

    let records = audit_records(&mut state, "task-1");
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].decision, "allow");
    assert_eq!(records[0].result, "committed");
    let consent = records[0].consent.as_ref().expect("consent present");
    assert_eq!(consent.by, "user");
    assert_eq!(consent.preview_hash.as_deref().map(str::len), Some(64));
}

#[test]
fn rejected_confirmation_is_audited_and_denied() {
    let mut state = new_state();
    start_session(&mut state);
    let auth = call(
        &mut state,
        "action.authorize",
        json!({"task_id": "task-1", "action": write_action("write_cross_site", None)}),
    );
    let preview_id = auth["result"]["preview_id"].as_str().unwrap().to_string();
    let resolved = call(
        &mut state,
        "confirmation.resolve",
        json!({"confirmation_id": preview_id, "approved": false}),
    );
    assert_eq!(resolved["result"]["decision"], "deny");
    assert_eq!(resolved["result"]["reason"], "user_rejected");
    let records = audit_records(&mut state, "task-1");
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].decision, "deny");
    assert_eq!(records[0].result, "rejected");
}

#[test]
fn audit_failure_denies_even_read_actions() {
    let mut state = ServerState::new(
        "test-token",
        PolicyConfig::default_v0_1(),
        Box::new(FailingAudit),
    );
    start_session(&mut state);
    let resp = call(
        &mut state,
        "action.authorize",
        json!({"task_id": "task-1", "action": read_action()}),
    );
    assert_eq!(resp["result"]["decision"], "deny");
    assert_eq!(resp["result"]["reason"], "audit_write_failed");
}

#[test]
fn funds_over_limit_is_denied() {
    let mut state = new_state();
    start_session(&mut state);
    let resp = call(
        &mut state,
        "action.authorize",
        json!({"task_id": "task-1", "action": write_action("funds_identity", Some(2399.0))}),
    );
    assert_eq!(resp["result"]["decision"], "deny");
    assert_eq!(resp["result"]["reason"], "amount_exceeds_limit");
    let records = audit_records(&mut state, "task-1");
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].decision, "deny");
}

#[test]
fn schema_invalid_action_is_denied() {
    let mut state = new_state();
    start_session(&mut state);
    let action = json!({
        "id": "act-0008", "type": "click", "risk": "write_cross_site",
        "target": {"tab_id": 12, "frame_id": "main", "ax_node_id": "0x8a3f"},
        "summary": "submit order"
    });
    let resp = call(
        &mut state,
        "action.authorize",
        json!({"task_id": "task-1", "action": action}),
    );
    assert_eq!(resp["result"]["decision"], "deny");
    assert_eq!(resp["result"]["reason"], "schema_invalid");
}

#[test]
fn expired_confirmation_is_denied() {
    let mut state = new_state().with_confirm_ttl(Duration::from_millis(0));
    start_session(&mut state);
    let auth = call(
        &mut state,
        "action.authorize",
        json!({"task_id": "task-1", "action": write_action("write_cross_site", None)}),
    );
    let preview_id = auth["result"]["preview_id"].as_str().unwrap().to_string();
    let resolved = call(
        &mut state,
        "confirmation.resolve",
        json!({"confirmation_id": preview_id, "approved": true}),
    );
    assert_eq!(resolved["result"]["decision"], "deny");
    assert_eq!(resolved["result"]["reason"], "confirmation_expired");
}

#[test]
fn missing_confirmation_is_denied() {
    let mut state = new_state();
    start_session(&mut state);
    let resolved = call(
        &mut state,
        "confirmation.resolve",
        json!({"confirmation_id": "pv-9999", "approved": true}),
    );
    assert_eq!(resolved["result"]["decision"], "deny");
    assert_eq!(resolved["result"]["reason"], "confirmation_expired");
}

#[test]
fn audit_query_paginates() {
    let mut state = new_state();
    start_session(&mut state);
    for _ in 0..2 {
        call(
            &mut state,
            "action.authorize",
            json!({"task_id": "task-1", "action": read_action()}),
        );
    }
    let page1 = call(
        &mut state,
        "audit.query",
        json!({"task_id": "task-1", "limit": 1}),
    );
    assert_eq!(page1["result"]["records"].as_array().unwrap().len(), 1);
    assert_eq!(page1["result"]["next_cursor"], "1");

    let page2 = call(
        &mut state,
        "audit.query",
        json!({"task_id": "task-1", "limit": 1, "cursor": "1"}),
    );
    assert_eq!(page2["result"]["records"].as_array().unwrap().len(), 1);
    assert_eq!(page2["result"]["records"][0]["seq"], 2);
    assert!(page2["result"]["next_cursor"].is_null());
}

#[test]
fn multiple_sessions_are_isolated_and_share_one_audit_chain() {
    let mut state = new_state();
    for (task_id, profile_id) in [("task-1", "prof-1"), ("task-2", "prof-2")] {
        let resp = call(
            &mut state,
            "session.start",
            json!({
                "task_id": task_id, "profile_id": profile_id,
                "protocol_version": "0.1", "token": "test-token"
            }),
        );
        assert!(resp.get("result").is_some(), "session.start failed: {resp}");
    }
    for task_id in ["task-1", "task-2"] {
        let resp = call(
            &mut state,
            "action.authorize",
            json!({"task_id": task_id, "action": read_action()}),
        );
        assert_eq!(resp["result"]["decision"], "allow");
    }
    let resp = call(
        &mut state,
        "action.authorize",
        json!({"task_id": "task-3", "action": read_action()}),
    );
    assert_eq!(resp["error"]["code"], -32003);

    let mut merged = audit_records_unchecked(&mut state, "task-1");
    merged.extend(audit_records_unchecked(&mut state, "task-2"));
    merged.sort_by_key(|r| r.seq);
    assert_eq!(merged.len(), 2);
    verify_chain(&merged).expect("global audit chain must verify");
    assert_eq!(merged[0].task_id, "task-1");
    assert_eq!(merged[1].task_id, "task-2");
}

#[test]
fn confirmation_resolve_checks_task_binding() {
    let mut state = new_state();
    start_session(&mut state);
    let auth = call(
        &mut state,
        "action.authorize",
        json!({"task_id": "task-1", "action": write_action("write_cross_site", None)}),
    );
    let preview_id = auth["result"]["preview_id"].as_str().unwrap().to_string();
    let resp = call(
        &mut state,
        "confirmation.resolve",
        json!({"task_id": "task-2", "confirmation_id": preview_id, "approved": true}),
    );
    assert_eq!(resp["error"]["code"], -32003);
    let resp = call(
        &mut state,
        "confirmation.resolve",
        json!({"task_id": "task-1", "confirmation_id": preview_id, "approved": true}),
    );
    assert_eq!(resp["result"]["decision"], "allow");
}

#[test]
fn task_event_records_terminal_audit_and_fails_closed_on_write_error() {
    let mut state = new_state();
    start_session(&mut state);
    let resp = call(
        &mut state,
        "task.event",
        json!({"task_id": "task-1", "event": "cancel", "reason": "user_cancelled"}),
    );
    assert_eq!(resp["result"]["recorded"], true);
    let records = audit_records(&mut state, "task-1");
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].action_type, "task_cancel");
    assert_eq!(records[0].decision, "deny");
    assert_eq!(records[0].result, "aborted");

    let mut failing = ServerState::new(
        "test-token",
        PolicyConfig::default_v0_1(),
        Box::new(FailingAudit),
    );
    start_session(&mut failing);
    let resp = call(
        &mut failing,
        "task.event",
        json!({"task_id": "task-1", "event": "error", "reason": "disk_full"}),
    );
    assert_eq!(resp["result"]["recorded"], false);
    assert_eq!(resp["result"]["reason"], "audit_write_failed");
}
