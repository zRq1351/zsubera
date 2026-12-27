//! Deterministic policy engine (Appendix A.4 / A.6).
//! Pure functions: no I/O, no network, no model calls.

use agent_core::action::{validate_action, Action, Risk, SitePolicy};
use agent_core::PROTOCOL_VERSION;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionKind {
    Allow,
    Confirm,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Decision {
    pub decision: DecisionKind,
    pub reason: String,
}

impl Decision {
    pub fn allow(reason: &str) -> Self {
        Self {
            decision: DecisionKind::Allow,
            reason: reason.to_string(),
        }
    }

    pub fn confirm(reason: &str) -> Self {
        Self {
            decision: DecisionKind::Confirm,
            reason: reason.to_string(),
        }
    }

    pub fn deny(reason: &str) -> Self {
        Self {
            decision: DecisionKind::Deny,
            reason: reason.to_string(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct ProtocolConfig {
    #[serde(default = "default_protocol_version")]
    pub version: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Rule {
    pub decision: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct FundsRule {
    pub decision: String,
    #[serde(default)]
    pub max_single_amount_cny: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct PolicyTable {
    #[serde(default = "default_policy_default")]
    pub default: String,
    pub read: Rule,
    pub write_same_site: Rule,
    pub write_cross_site: Rule,
    pub funds_identity: FundsRule,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct PolicyConfig {
    pub protocol: ProtocolConfig,
    pub policy: PolicyTable,
}

fn default_protocol_version() -> String {
    PROTOCOL_VERSION.to_string()
}

fn default_policy_default() -> String {
    "deny".to_string()
}

/// Default v0.1 policy, identical to the TOML sample in Appendix A.6.
pub const DEFAULT_POLICY_TOML: &str = r#"
[protocol]
version = "0.1"

[policy]
default = "deny"

[policy.read]
decision = "allow"

[policy.write_same_site]
decision = "allow_with_preview"

[policy.write_cross_site]
decision = "require_human"

[policy.funds_identity]
decision = "require_human_hard"
max_single_amount_cny = 500
"#;

impl PolicyConfig {
    pub fn from_toml_str(text: &str) -> Result<Self, toml::de::Error> {
        toml::from_str(text)
    }

    pub fn default_v0_1() -> Self {
        Self::from_toml_str(DEFAULT_POLICY_TOML).expect("built-in default policy must parse")
    }

    /// Configuration sanity checks run when loading policy.toml.
    pub fn verify(&self) -> Result<(), String> {
        if self.protocol.version != PROTOCOL_VERSION {
            return Err(format!(
                "protocol.version {:?} does not match {:?}",
                self.protocol.version, PROTOCOL_VERSION
            ));
        }
        if self.policy.default != "deny" {
            return Err("policy.default must be \"deny\"".to_string());
        }
        if !matches!(self.policy.read.decision.as_str(), "allow" | "deny") {
            return Err("policy.read.decision must be allow or deny".to_string());
        }
        if !matches!(
            self.policy.write_same_site.decision.as_str(),
            "allow_with_preview" | "require_human" | "deny"
        ) {
            return Err(
                "policy.write_same_site.decision must be allow_with_preview, require_human or deny"
                    .to_string(),
            );
        }
        if !matches!(
            self.policy.write_cross_site.decision.as_str(),
            "require_human" | "deny"
        ) {
            return Err(
                "policy.write_cross_site.decision must be require_human or deny".to_string(),
            );
        }
        if !matches!(
            self.policy.funds_identity.decision.as_str(),
            "require_human_hard" | "require_human" | "deny"
        ) {
            return Err(
                "policy.funds_identity.decision must be require_human_hard, require_human or deny"
                    .to_string(),
            );
        }
        Ok(())
    }

    /// Decide one action. Validation failures map to deny with A.4 reason codes.
    pub fn evaluate(&self, action: &Action) -> Decision {
        if let Err(err) = validate_action(action) {
            return Decision::deny(err.reason_code());
        }

        // Browser settings deny-list ("禁止写入的站点"): deny any non-read
        // action outright, before the risk table is consulted (so a write on
        // such a site is never offered for human confirmation). Read actions
        // are unaffected.
        if action.site_policy == Some(SitePolicy::DenyWrite) && action.risk != Risk::Read {
            return Decision::deny("site_policy_denied");
        }

        match action.risk {
            Risk::Read => match self.policy.read.decision.as_str() {
                "allow" => Decision::allow("ok"),
                _ => Decision::deny("site_policy_denied"),
            },
            Risk::WriteSameSite => match self.policy.write_same_site.decision.as_str() {
                "allow_with_preview" => Decision::allow("ok_with_preview"),
                "require_human" => Decision::confirm("write_same_site_requires_human"),
                _ => Decision::deny("site_policy_denied"),
            },
            Risk::WriteCrossSite => match self.policy.write_cross_site.decision.as_str() {
                "require_human" => Decision::confirm("write_cross_site_requires_human"),
                _ => Decision::deny("site_policy_denied"),
            },
            Risk::FundsIdentity => {
                let rule = &self.policy.funds_identity;
                match rule.decision.as_str() {
                    "require_human_hard" | "require_human" => {
                        let amount = action.preview.as_ref().and_then(|p| p.amount);
                        if let (Some(amount), Some(limit)) = (amount, rule.max_single_amount_cny) {
                            if amount > limit as f64 {
                                return Decision::deny("amount_exceeds_limit");
                            }
                        }
                        Decision::confirm("funds_identity_requires_human")
                    }
                    _ => Decision::deny("site_policy_denied"),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_core::action::{Preview, Target};

    fn base_action(action_type: &str, risk: Risk) -> Action {
        Action {
            id: "act-0001".into(),
            action_type: action_type.into(),
            risk,
            target: Target {
                tab_id: 12,
                frame_id: "main".into(),
                ax_node_id: Some("0x8a3f".into()),
                selector: None,
            },
            summary: "提交订单".into(),
            expected_effect: Some("在站点 A 创建订单，金额 2399 元".into()),
            preview: Some(Preview {
                fields: vec!["收货地址".into(), "金额 2399 元".into()],
                amount: Some(2399.0),
                currency: Some("CNY".into()),
            }),
            site_policy: None,
        }
    }

    fn cfg() -> PolicyConfig {
        PolicyConfig::default_v0_1()
    }

    #[test]
    fn default_config_is_valid() {
        cfg().verify().unwrap();
    }

    #[test]
    fn default_policy_matches_formal_policy_toml() {
        let formal_text = include_str!("../../../../policy.toml");
        let formal = PolicyConfig::from_toml_str(formal_text).expect("root policy.toml must parse");
        formal.verify().unwrap();
        assert_eq!(cfg(), formal);
        assert_eq!(
            formal.policy.funds_identity.max_single_amount_cny,
            Some(500)
        );
    }

    #[test]
    fn read_is_allowed_silently() {
        let mut action = base_action("read_page", Risk::Read);
        action.expected_effect = None;
        action.preview = None;
        assert_eq!(cfg().evaluate(&action), Decision::allow("ok"));
    }

    #[test]
    fn same_site_write_allows_with_preview() {
        let action = base_action("click", Risk::WriteSameSite);
        assert_eq!(cfg().evaluate(&action), Decision::allow("ok_with_preview"));
    }

    #[test]
    fn same_site_can_require_human() {
        let text = DEFAULT_POLICY_TOML.replace("allow_with_preview", "require_human");
        let policy = PolicyConfig::from_toml_str(&text).unwrap();
        let action = base_action("click", Risk::WriteSameSite);
        assert_eq!(
            policy.evaluate(&action),
            Decision::confirm("write_same_site_requires_human")
        );
    }

    #[test]
    fn cross_site_write_requires_human() {
        let action = base_action("click", Risk::WriteCrossSite);
        assert_eq!(
            cfg().evaluate(&action),
            Decision::confirm("write_cross_site_requires_human")
        );
    }

    #[test]
    fn funds_over_limit_is_denied() {
        let action = base_action("click", Risk::FundsIdentity);
        assert_eq!(
            cfg().evaluate(&action),
            Decision::deny("amount_exceeds_limit")
        );
    }

    #[test]
    fn funds_within_limit_requires_human() {
        let mut action = base_action("click", Risk::FundsIdentity);
        action.preview.as_mut().unwrap().amount = Some(120.0);
        assert_eq!(
            cfg().evaluate(&action),
            Decision::confirm("funds_identity_requires_human")
        );
    }

    #[test]
    fn unknown_action_type_is_denied() {
        let mut action = base_action("run_script", Risk::Read);
        action.expected_effect = None;
        action.preview = None;
        assert_eq!(
            cfg().evaluate(&action),
            Decision::deny("unknown_action_type")
        );
    }

    #[test]
    fn write_without_expected_effect_is_schema_invalid() {
        let mut action = base_action("click", Risk::WriteCrossSite);
        action.expected_effect = None;
        assert_eq!(cfg().evaluate(&action), Decision::deny("schema_invalid"));
    }

    #[test]
    fn close_tab_is_cross_site_write_and_requires_human() {
        let action = base_action("close_tab", Risk::WriteCrossSite);
        assert_eq!(
            cfg().evaluate(&action),
            Decision::confirm("write_cross_site_requires_human")
        );
    }

    #[test]
    fn upload_and_download_require_human_confirmation() {
        for action_type in ["upload", "download"] {
            let action = base_action(action_type, Risk::WriteCrossSite);
            assert_eq!(
                cfg().evaluate(&action),
                Decision::confirm("write_cross_site_requires_human")
            );
        }
    }

    #[test]
    fn site_policy_deny_write_blocks_upload_and_download() {
        for action_type in ["upload", "download"] {
            let mut action = base_action(action_type, Risk::WriteCrossSite);
            action.site_policy = Some(SitePolicy::DenyWrite);
            assert_eq!(
                cfg().evaluate(&action),
                Decision::deny("site_policy_denied")
            );
        }
    }

    #[test]
    fn site_policy_deny_write_denies_same_site_write() {
        let mut action = base_action("fill", Risk::WriteSameSite);
        action.site_policy = Some(SitePolicy::DenyWrite);
        assert_eq!(
            cfg().evaluate(&action),
            Decision::deny("site_policy_denied")
        );
    }

    #[test]
    fn site_policy_deny_write_denies_funds_action_too() {
        let mut action = base_action("click", Risk::FundsIdentity);
        action.site_policy = Some(SitePolicy::DenyWrite);
        assert_eq!(
            cfg().evaluate(&action),
            Decision::deny("site_policy_denied")
        );
    }

    #[test]
    fn site_policy_deny_write_does_not_affect_reads() {
        let mut action = base_action("read_page", Risk::Read);
        action.expected_effect = None;
        action.preview = None;
        action.site_policy = Some(SitePolicy::DenyWrite);
        assert_eq!(cfg().evaluate(&action), Decision::allow("ok"));
    }

    #[test]
    fn site_policy_deny_write_still_requires_valid_schema() {
        let mut action = base_action("fill", Risk::WriteSameSite);
        action.expected_effect = None;
        action.site_policy = Some(SitePolicy::DenyWrite);
        assert_eq!(cfg().evaluate(&action), Decision::deny("schema_invalid"));
    }

    #[test]
    fn verify_rejects_default_allow() {
        let text = DEFAULT_POLICY_TOML.replace("default = \"deny\"", "default = \"allow\"");
        let policy = PolicyConfig::from_toml_str(&text).unwrap();
        assert!(policy.verify().is_err());
    }
}
