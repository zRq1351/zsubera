use crate::hashing::{sha256_json_hex, zero_prev_hash};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Consent {
    pub by: String,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_hash: Option<String>,
}

/// One record in the hash-chained audit log (Appendix A.5).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuditRecord {
    pub seq: u64,
    pub task_id: String,
    pub action_id: String,
    #[serde(rename = "type")]
    pub action_type: String,
    pub target: String,
    pub risk: String,
    pub decision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consent: Option<Consent>,
    pub result: String,
    pub prev_hash: String,
    #[serde(default)]
    pub hash: String,
    pub recorded_at: String,
}

impl AuditRecord {
    /// SHA-256 over canonical JSON of this record without the `hash` field.
    pub fn compute_hash(&self) -> String {
        let mut value = serde_json::to_value(self).expect("AuditRecord serializes");
        if let Some(obj) = value.as_object_mut() {
            obj.remove("hash");
        }
        sha256_json_hex(&value)
    }
}

/// Verify continuity and recomputed hashes for a sequence of records.
pub fn verify_chain(records: &[AuditRecord]) -> Result<(), String> {
    let mut prev = zero_prev_hash();
    let mut last_seq: Option<u64> = None;
    for record in records {
        if record.prev_hash != prev {
            return Err(format!("prev_hash mismatch at seq {}", record.seq));
        }
        if let Some(last) = last_seq {
            if record.seq != last + 1 {
                return Err(format!(
                    "seq gap: expected {}, got {}",
                    last + 1,
                    record.seq
                ));
            }
        }
        let recomputed = record.compute_hash();
        if record.hash != recomputed {
            return Err(format!("hash mismatch at seq {}", record.seq));
        }
        prev = record.hash.clone();
        last_seq = Some(record.seq);
    }
    Ok(())
}
