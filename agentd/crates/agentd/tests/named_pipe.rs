#![cfg(windows)]

use agent_audit::MemoryAudit;
use agent_policy::PolicyConfig;
use agentd::{serve_named_pipe, ServerState};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, ReadHalf, WriteHalf};
use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient};

type Reader = BufReader<ReadHalf<NamedPipeClient>>;
type Writer = WriteHalf<NamedPipeClient>;

async fn call(reader: &mut Reader, writer: &mut Writer, request: Value) -> Value {
    let mut line = serde_json::to_string(&request).unwrap();
    line.push('\n');
    writer.write_all(line.as_bytes()).await.unwrap();
    writer.flush().await.unwrap();
    let mut response = String::new();
    reader.read_line(&mut response).await.unwrap();
    serde_json::from_str(response.trim_end()).unwrap()
}

#[tokio::test]
async fn named_pipe_roundtrip_with_session_gate() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let pipe = format!(r"\\.\pipe\agentd-test-{}-{}", std::process::id(), nanos);
    let state = Arc::new(tokio::sync::Mutex::new(ServerState::new(
        "test-token",
        PolicyConfig::default_v0_1(),
        Box::new(MemoryAudit::new()),
    )));
    let pipe_for_server = pipe.clone();
    let server = tokio::spawn(async move { serve_named_pipe(&pipe_for_server, state).await });

    let client = {
        let mut connected = None;
        for _ in 0..100 {
            match ClientOptions::new().open(&pipe) {
                Ok(client) => {
                    connected = Some(client);
                    break;
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(20)).await,
            }
        }
        connected.expect("connect to named pipe")
    };
    let (read_half, mut writer) = tokio::io::split(client);
    let mut reader = BufReader::new(read_half);

    let unauthorized = call(
        &mut reader,
        &mut writer,
        json!({
            "jsonrpc": "2.0", "id": 1, "method": "action.authorize",
            "params": {"task_id": "task-pipe", "action": {
                "id": "act-0001", "type": "read_page", "risk": "read",
                "target": {"tab_id": 1, "frame_id": "main"}, "summary": "read"
            }}
        }),
    )
    .await;
    assert_eq!(unauthorized["error"]["code"], -32003);

    let started = call(
        &mut reader,
        &mut writer,
        json!({
            "jsonrpc": "2.0", "id": 2, "method": "session.start",
            "params": {
                "task_id": "task-pipe", "profile_id": "profile-pipe",
                "protocol_version": "0.1", "token": "test-token"
            }
        }),
    )
    .await;
    assert!(started["result"]["session_id"]
        .as_str()
        .unwrap()
        .starts_with("sess-"));

    let allowed = call(
        &mut reader,
        &mut writer,
        json!({
            "jsonrpc": "2.0", "id": 3, "method": "action.authorize",
            "params": {"task_id": "task-pipe", "action": {
                "id": "act-0002", "type": "read_page", "risk": "read",
                "target": {"tab_id": 1, "frame_id": "main"}, "summary": "read"
            }}
        }),
    )
    .await;
    assert_eq!(allowed["result"]["decision"], "allow");
    assert_eq!(allowed["result"]["reason"], "ok");

    let audited = call(
        &mut reader,
        &mut writer,
        json!({
            "jsonrpc": "2.0", "id": 4, "method": "audit.query",
            "params": {"task_id": "task-pipe"}
        }),
    )
    .await;
    assert_eq!(audited["result"]["records"].as_array().unwrap().len(), 1);

    server.abort();
}
