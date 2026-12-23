/// Deterministic canonical JSON used as the pre-image of hashes (Appendix A.5).
pub fn canonical_json(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Null => "null".to_string(),
        serde_json::Value::Bool(b) => {
            if *b {
                "true".to_string()
            } else {
                "false".to_string()
            }
        }
        serde_json::Value::Number(n) => n.to_string(),
        serde_json::Value::String(s) => {
            serde_json::to_string(s).expect("string serializes to JSON string")
        }
        serde_json::Value::Array(items) => {
            let inner = items
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",");
            format!("[{inner}]")
        }
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let inner = keys
                .into_iter()
                .map(|k| {
                    let key = serde_json::to_string(k).expect("key serializes");
                    format!("{key}:{}", canonical_json(&map[k]))
                })
                .collect::<Vec<_>>()
                .join(",");
            format!("{{{inner}}}")
        }
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(bytes))
}

/// SHA-256 over the canonical JSON of `value`, lowercase hex.
pub fn sha256_json_hex(value: &serde_json::Value) -> String {
    sha256_hex(canonical_json(value).as_bytes())
}

/// First `prev_hash` in the audit chain: 64 zero characters (Appendix A.5).
pub fn zero_prev_hash() -> String {
    "0".repeat(64)
}
