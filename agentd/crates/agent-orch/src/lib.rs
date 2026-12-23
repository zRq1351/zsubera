//! agent-orch: task planning, prompt assembly and model provider adapters.
//! It only produces action suggestions; it has no authorization rights.

pub const CRATE_ROLE: &str = "planning suggestions only; authorization belongs to agent-policy";
