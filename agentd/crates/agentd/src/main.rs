use agent_audit::FileAudit;
use agent_policy::PolicyConfig;
use agentd::ServerState;
use std::sync::Arc;

fn parse_args() -> (String, String, Option<String>, String) {
    let mut pipe = r"\\.\pipe\agentd-dev".to_string();
    let mut token = "dev-token".to_string();
    let mut policy_path: Option<String> = None;
    let mut audit_path = "agentd-audit.jsonl".to_string();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--pipe" => {
                if let Some(value) = args.next() {
                    pipe = value;
                }
            }
            "--token" => {
                if let Some(value) = args.next() {
                    token = value;
                }
            }
            "--policy" => {
                policy_path = args.next();
            }
            "--audit" => {
                if let Some(value) = args.next() {
                    audit_path = value;
                }
            }
            "--help" | "-h" => {
                println!("usage: agentd --pipe <name> --token <token> [--audit <path>] [--policy <path>]");
                std::process::exit(0);
            }
            other => {
                eprintln!("unknown argument: {other}");
                std::process::exit(2);
            }
        }
    }
    (pipe, token, policy_path, audit_path)
}

#[cfg(windows)]
#[tokio::main]
async fn main() {
    let (pipe, token, policy_path, audit_path) = parse_args();
    let policy = match policy_path {
        Some(path) => {
            let text = std::fs::read_to_string(&path).unwrap_or_else(|err| {
                eprintln!("failed to read policy {path}: {err}");
                std::process::exit(1);
            });
            PolicyConfig::from_toml_str(&text).unwrap_or_else(|err| {
                eprintln!("failed to parse policy {path}: {err}");
                std::process::exit(1);
            })
        }
        None => PolicyConfig::default_v0_1(),
    };
    if let Err(err) = policy.verify() {
        eprintln!("invalid policy: {err}");
        std::process::exit(1);
    }

    let audit = match FileAudit::open(&audit_path) {
        Ok(sink) => sink,
        Err(err) => {
            eprintln!("failed to open audit log {audit_path}: {err}");
            std::process::exit(1);
        }
    };
    let state = Arc::new(tokio::sync::Mutex::new(ServerState::new(
        token,
        policy,
        Box::new(audit),
    )));
    println!(
        "agentd listening on {pipe} (protocol {})",
        agentd::PROTOCOL_VERSION
    );
    if let Err(err) = agentd::serve_named_pipe(&pipe, state).await {
        eprintln!("agentd stopped: {err}");
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("agentd named pipe transport is Windows-only in v0.1");
    std::process::exit(1);
}
