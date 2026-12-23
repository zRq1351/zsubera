use agent_core::audit::{verify_chain, AuditRecord, Consent};
use agent_core::hashing::zero_prev_hash;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

/// Input for one append. The sink fills `seq`, `prev_hash` and `hash`.
#[derive(Debug, Clone)]
pub struct NewAudit {
    pub task_id: String,
    pub action_id: String,
    pub action_type: String,
    pub target: String,
    pub risk: String,
    pub decision: String,
    pub consent: Option<Consent>,
    pub result: String,
    pub recorded_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuditError {
    WriteFailed(String),
    ChainBroken(String),
}

impl fmt::Display for AuditError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AuditError::WriteFailed(m) => write!(f, "audit write failed: {m}"),
            AuditError::ChainBroken(m) => write!(f, "audit chain broken: {m}"),
        }
    }
}

impl std::error::Error for AuditError {}

pub trait AuditSink: Send {
    fn append(&mut self, entry: NewAudit) -> Result<AuditRecord, AuditError>;
    fn records(&self, task_id: &str) -> Vec<AuditRecord>;
    fn verify(&self) -> Result<(), AuditError>;
}

/// In-memory append-only audit log used for M1 tests and local dev runs.
#[derive(Debug)]
pub struct MemoryAudit {
    next_seq: u64,
    records: Vec<AuditRecord>,
}

impl MemoryAudit {
    pub fn new() -> Self {
        Self {
            next_seq: 1,
            records: Vec::new(),
        }
    }

    pub fn all_records(&self) -> &[AuditRecord] {
        &self.records
    }
}

impl Default for MemoryAudit {
    fn default() -> Self {
        Self::new()
    }
}

impl AuditSink for MemoryAudit {
    fn append(&mut self, entry: NewAudit) -> Result<AuditRecord, AuditError> {
        let seq = self.next_seq;
        let prev_hash = self
            .records
            .last()
            .map(|r| r.hash.clone())
            .unwrap_or_else(zero_prev_hash);
        let mut record = AuditRecord {
            seq,
            task_id: entry.task_id,
            action_id: entry.action_id,
            action_type: entry.action_type,
            target: entry.target,
            risk: entry.risk,
            decision: entry.decision,
            consent: entry.consent,
            result: entry.result,
            prev_hash,
            hash: String::new(),
            recorded_at: entry.recorded_at,
        };
        record.hash = record.compute_hash();
        self.next_seq = seq + 1;
        self.records.push(record.clone());
        Ok(record)
    }

    fn records(&self, task_id: &str) -> Vec<AuditRecord> {
        self.records
            .iter()
            .filter(|r| r.task_id == task_id)
            .cloned()
            .collect()
    }

    fn verify(&self) -> Result<(), AuditError> {
        verify_chain(&self.records).map_err(AuditError::ChainBroken)
    }
}

/// Append-only newline-delimited JSON audit log backed by the filesystem.
/// Every append is flushed and synced before it is considered committed.
/// On open, the existing chain is verified; a broken chain fails closed.
#[derive(Debug)]
pub struct FileAudit {
    path: PathBuf,
    next_seq: u64,
    records: Vec<AuditRecord>,
}

impl FileAudit {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, AuditError> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| {
                    AuditError::WriteFailed(format!("create {}: {e}", parent.display()))
                })?;
            }
        }
        let mut records = Vec::new();
        if path.exists() {
            let content = fs::read_to_string(&path)
                .map_err(|e| AuditError::WriteFailed(format!("read {}: {e}", path.display())))?;
            for (idx, line) in content.lines().enumerate() {
                if line.trim().is_empty() {
                    continue;
                }
                let rec: AuditRecord = serde_json::from_str(line).map_err(|e| {
                    AuditError::ChainBroken(format!("line {} invalid JSON: {e}", idx + 1))
                })?;
                records.push(rec);
            }
            verify_chain(&records).map_err(AuditError::ChainBroken)?;
        } else {
            OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
                .map_err(|e| AuditError::WriteFailed(format!("create {}: {e}", path.display())))?;
        }
        let next_seq = records.last().map(|r| r.seq + 1).unwrap_or(1);
        Ok(Self {
            path,
            next_seq,
            records,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn all_records(&self) -> &[AuditRecord] {
        &self.records
    }
}

impl AuditSink for FileAudit {
    fn append(&mut self, entry: NewAudit) -> Result<AuditRecord, AuditError> {
        let seq = self.next_seq;
        let prev_hash = self
            .records
            .last()
            .map(|r| r.hash.clone())
            .unwrap_or_else(zero_prev_hash);
        let mut record = AuditRecord {
            seq,
            task_id: entry.task_id,
            action_id: entry.action_id,
            action_type: entry.action_type,
            target: entry.target,
            risk: entry.risk,
            decision: entry.decision,
            consent: entry.consent,
            result: entry.result,
            prev_hash,
            hash: String::new(),
            recorded_at: entry.recorded_at,
        };
        record.hash = record.compute_hash();
        let mut line = serde_json::to_vec(&record)
            .map_err(|e| AuditError::WriteFailed(format!("serialize: {e}")))?;
        line.push(b'\n');
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
            .map_err(|e| AuditError::WriteFailed(format!("open {}: {e}", self.path.display())))?;
        file.write_all(&line)
            .and_then(|_| file.sync_data())
            .map_err(|e| AuditError::WriteFailed(format!("write {}: {e}", self.path.display())))?;
        self.next_seq = seq + 1;
        self.records.push(record.clone());
        Ok(record)
    }

    fn records(&self, task_id: &str) -> Vec<AuditRecord> {
        self.records
            .iter()
            .filter(|r| r.task_id == task_id)
            .cloned()
            .collect()
    }

    fn verify(&self) -> Result<(), AuditError> {
        verify_chain(&self.records).map_err(AuditError::ChainBroken)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(task_id: &str, action_id: &str) -> NewAudit {
        NewAudit {
            task_id: task_id.to_string(),
            action_id: action_id.to_string(),
            action_type: "read_page".to_string(),
            target: "https://example.com".to_string(),
            risk: "read".to_string(),
            decision: "allow".to_string(),
            consent: None,
            result: "committed".to_string(),
            recorded_at: "2026-12-23T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn file_audit_persists_and_reopens_with_intact_chain() {
        let dir = std::env::temp_dir().join(format!("zsubera-audit-{}", std::process::id()));
        let path = dir.join("nested").join("audit.jsonl");
        let _ = fs::remove_dir_all(&dir);
        {
            let mut sink = FileAudit::open(&path).unwrap();
            sink.append(entry("t1", "act-0001")).unwrap();
            sink.append(entry("t1", "act-0002")).unwrap();
            sink.append(entry("t2", "act-0003")).unwrap();
            assert!(sink.verify().is_ok());
        }
        let reopened = FileAudit::open(&path).unwrap();
        assert_eq!(reopened.all_records().len(), 3);
        assert_eq!(reopened.records("t1").len(), 2);
        assert_eq!(reopened.all_records()[2].seq, 3);
        assert!(reopened.verify().is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn file_audit_refuses_to_open_tampered_chain() {
        let dir = std::env::temp_dir().join(format!("zsubera-audit-tamper-{}", std::process::id()));
        let path = dir.join("audit.jsonl");
        let _ = fs::remove_dir_all(&dir);
        {
            let mut sink = FileAudit::open(&path).unwrap();
            sink.append(entry("t1", "act-0001")).unwrap();
        }
        let mut content = fs::read_to_string(&path).unwrap();
        content = content.replace("committed", "rejected");
        fs::write(&path, content).unwrap();
        assert!(matches!(
            FileAudit::open(&path),
            Err(AuditError::ChainBroken(_))
        ));
        let _ = fs::remove_dir_all(&dir);
    }
}
