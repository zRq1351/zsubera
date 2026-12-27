use serde::{Deserialize, Serialize};
use std::fmt;

/// Risk tier from Appendix A.3 / A.6.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Risk {
    Read,
    WriteSameSite,
    WriteCrossSite,
    FundsIdentity,
}

impl Risk {
    pub fn as_str(self) -> &'static str {
        match self {
            Risk::Read => "read",
            Risk::WriteSameSite => "write_same_site",
            Risk::WriteCrossSite => "write_cross_site",
            Risk::FundsIdentity => "funds_identity",
        }
    }
}

/// Browser-side site policy attached to an action by the browser's settings
/// view (chrome://agent → 安全策略). It can only tighten the policy.toml risk
/// table; the policy engine still makes (and audits) the final decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SitePolicy {
    /// The page or target host is in the user's "禁止写入的站点" list: any
    /// non-read action is denied outright and never offered for confirmation.
    DenyWrite,
}

/// Whitelist of executable action types (Appendix A.3).
pub const ALLOWED_ACTION_TYPES: &[&str] = &[
    "navigate",
    "read_page",
    "query_ax",
    "query_dom",
    "click",
    "fill",
    "select_option",
    "press_key",
    "close_tab",
    "upload",
    "download",
    "call_api",
    "snapshot",
];

const LOCATOR_ACTION_TYPES: &[&str] = &["query_ax", "query_dom", "click", "fill", "select_option"];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Target {
    pub tab_id: u64,
    pub frame_id: String,
    #[serde(default)]
    pub ax_node_id: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
}

impl Target {
    /// Compact human-readable target used in audit records.
    pub fn to_audit_string(&self) -> String {
        let mut s = format!("tab:{}/frame:{}", self.tab_id, self.frame_id);
        if let Some(ax) = self.ax_node_id.as_deref() {
            if !ax.trim().is_empty() {
                s.push_str(&format!("/ax:{}", ax));
            }
        }
        if let Some(sel) = self.selector.as_deref() {
            if !sel.trim().is_empty() {
                s.push_str(&format!("/sel:{}", sel));
            }
        }
        s
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Preview {
    #[serde(default)]
    pub fields: Vec<String>,
    #[serde(default)]
    pub amount: Option<f64>,
    #[serde(default)]
    pub currency: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Action {
    pub id: String,
    #[serde(rename = "type")]
    pub action_type: String,
    pub risk: Risk,
    pub target: Target,
    pub summary: String,
    #[serde(default)]
    pub expected_effect: Option<String>,
    #[serde(default)]
    pub preview: Option<Preview>,
    /// Optional browser-side site policy (e.g. `deny_write` when the page or
    /// target host is in the settings view's "禁止写入的站点" list).
    #[serde(default)]
    pub site_policy: Option<SitePolicy>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ValidationError {
    UnknownActionType(String),
    SchemaInvalid(String),
}

impl ValidationError {
    /// Reason code per Appendix A.4.
    pub fn reason_code(&self) -> &'static str {
        match self {
            ValidationError::UnknownActionType(_) => "unknown_action_type",
            ValidationError::SchemaInvalid(_) => "schema_invalid",
        }
    }
}

impl fmt::Display for ValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ValidationError::UnknownActionType(t) => write!(f, "unknown action type: {t}"),
            ValidationError::SchemaInvalid(m) => write!(f, "invalid action schema: {m}"),
        }
    }
}

impl std::error::Error for ValidationError {}

/// Validate an action against the v0.1 contract (Appendix A.3).
pub fn validate_action(action: &Action) -> Result<(), ValidationError> {
    if !ALLOWED_ACTION_TYPES.contains(&action.action_type.as_str()) {
        return Err(ValidationError::UnknownActionType(
            action.action_type.clone(),
        ));
    }
    if action.id.trim().is_empty() {
        return Err(ValidationError::SchemaInvalid("id is empty".into()));
    }
    if action.summary.trim().is_empty() {
        return Err(ValidationError::SchemaInvalid("summary is empty".into()));
    }
    if action.target.frame_id.trim().is_empty() {
        return Err(ValidationError::SchemaInvalid(
            "target.frame_id is empty".into(),
        ));
    }

    let has_locator = action
        .target
        .ax_node_id
        .as_deref()
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
        || action
            .target
            .selector
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
    if LOCATOR_ACTION_TYPES.contains(&action.action_type.as_str()) && !has_locator {
        return Err(ValidationError::SchemaInvalid(
            "target requires ax_node_id or selector".into(),
        ));
    }

    if action.risk != Risk::Read {
        match action.expected_effect.as_deref() {
            Some(effect) if !effect.trim().is_empty() => {}
            _ => {
                return Err(ValidationError::SchemaInvalid(
                    "write action requires expected_effect".into(),
                ))
            }
        }
    }

    if action.risk != Risk::Read {
        let preview = match action.preview.as_ref() {
            Some(p) => p,
            None => {
                return Err(ValidationError::SchemaInvalid(
                    "write action requires preview".into(),
                ))
            }
        };
        if preview.fields.is_empty() || preview.fields.iter().any(|f| f.trim().is_empty()) {
            return Err(ValidationError::SchemaInvalid(
                "preview.fields must be non-empty".into(),
            ));
        }
    }

    if action.risk == Risk::FundsIdentity {
        let preview = action.preview.as_ref().expect("preview checked above");
        match preview.amount {
            Some(amount) if amount.is_finite() && amount > 0.0 => {}
            _ => {
                return Err(ValidationError::SchemaInvalid(
                    "funds action requires positive preview.amount".into(),
                ))
            }
        }
        match preview.currency.as_deref() {
            Some(currency) if !currency.trim().is_empty() => {}
            _ => {
                return Err(ValidationError::SchemaInvalid(
                    "funds action requires preview.currency".into(),
                ))
            }
        }
    }

    Ok(())
}
