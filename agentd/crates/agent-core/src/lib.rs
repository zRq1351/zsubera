//! agent-core: pure data models, validation, canonical JSON and hashing.
//! No I/O, no network, no model providers.

pub mod action;
pub mod audit;
pub mod hashing;

/// Wire protocol version, must match `protocol.version` and `session.start.protocol_version`.
pub const PROTOCOL_VERSION: &str = "0.1";
