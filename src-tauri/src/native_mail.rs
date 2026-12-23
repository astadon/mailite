use crate::config::ServerConfig;
use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPreset {
    pub id: String,
    pub label: &'static str,
    pub imap: ServerConfig,
    pub smtp: ServerConfig,
}

pub fn provider_preset(id: &str) -> Option<ProviderPreset> {
    let id = id.trim().to_ascii_lowercase();
    let (label, imap_host, smtp_host) = match id.as_str() {
        "gmail" => ("Gmail", "imap.gmail.com", "smtp.gmail.com"),
        "qq" => ("QQ 邮箱", "imap.qq.com", "smtp.qq.com"),
        "163" => ("网易 163 邮箱", "imap.163.com", "smtp.163.com"),
        "126" => ("网易 126 邮箱", "imap.126.com", "smtp.126.com"),
        _ => return None,
    };
    Some(ProviderPreset {
        id,
        label,
        imap: ServerConfig {
            host: imap_host.to_string(),
            port: 993,
            secure: true,
        },
        smtp: ServerConfig {
            host: smtp_host.to_string(),
            port: 465,
            secure: true,
        },
    })
}

pub fn provider_email_matches(provider: &str, email: &str) -> bool {
    let email = email.trim().to_ascii_lowercase();
    match provider.trim().to_ascii_lowercase().as_str() {
        "163" => email.ends_with("@163.com"),
        "126" => email.ends_with("@126.com"),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presets_match_the_existing_provider_servers() {
        let preset = provider_preset("126").expect("126 preset");
        assert_eq!(preset.imap.host, "imap.126.com");
        assert_eq!(preset.smtp.host, "smtp.126.com");
        assert!(preset.imap.secure && preset.smtp.secure);
    }

    #[test]
    fn netease_provider_domain_rules_are_preserved() {
        for provider in ["163", "126"] {
            let address = format!("fixture@{provider}.com");
            assert!(provider_email_matches(provider, &address));
            let other = if provider == "163" { "126" } else { "163" };
            assert!(!provider_email_matches(other, &address));
        }
        assert!(provider_email_matches("gmail", "name@example.com"));
    }
}
