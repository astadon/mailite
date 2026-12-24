use std::fs;
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;

const KEY_BYTES: usize = 32;
const CONFIG_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
    pub secure: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountRecord {
    id: String,
    label: String,
    provider: String,
    email: String,
    #[serde(default)]
    signature: String,
    imap: ServerConfig,
    smtp: ServerConfig,
    secret: String,
    #[serde(default)]
    created_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicAccount {
    pub id: String,
    pub label: String,
    pub provider: String,
    pub email: String,
    pub signature: String,
    pub imap: ServerConfig,
    pub smtp: ServerConfig,
    pub created_at: String,
}

#[derive(Clone, Deserialize)]
struct ConfigFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    accounts: Vec<AccountRecord>,
    #[serde(default)]
    preferences: Value,
}

impl Default for ConfigFile {
    fn default() -> Self {
        Self {
            version: CONFIG_VERSION,
            accounts: Vec::new(),
            preferences: Value::Object(Default::default()),
        }
    }
}

/// 与 Node 版本保持一致的数据目录解析规则。
pub fn resolve_data_dir() -> Result<PathBuf, String> {
    if let Ok(value) = std::env::var("MAILITE_DATA_DIR") {
        if !value.trim().is_empty() {
            return Ok(PathBuf::from(value));
        }
    }

    #[cfg(unix)]
    let home = std::env::var("HOME").map_err(|_| "无法确定用户主目录。".to_string())?;

    #[cfg(target_os = "macos")]
    {
        Ok(Path::new(&home)
            .join("Library")
            .join("Application Support")
            .join("mailite"))
    }

    #[cfg(target_os = "windows")]
    {
        let appdata = std::env::var_os("APPDATA")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("USERPROFILE")
                    .filter(|value| !value.is_empty())
                    .map(|home| PathBuf::from(home).join("AppData").join("Roaming"))
            })
            .ok_or_else(|| "无法确定 Windows 应用数据目录。".to_string())?;
        Ok(appdata.join("mailite"))
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let config_home =
            std::env::var("XDG_CONFIG_HOME").unwrap_or_else(|_| format!("{home}/.config"));
        Ok(Path::new(&config_home).join("mailite"))
    }
}

fn set_private_permissions(path: &Path, mode: u32) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode))
            .map_err(|_| format!("无法设置文件权限：{}", path.display()))?;
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
    }
    Ok(())
}

/// 配置与密钥存储：兼容 Node 版本的 config.json / key.bin 与 AES-256-GCM 密文格式。
pub struct ConfigStore {
    data_dir: PathBuf,
    key: [u8; KEY_BYTES],
    config: ConfigFile,
}

impl ConfigStore {
    pub fn open(data_dir: Option<PathBuf>) -> Result<Self, String> {
        let data_dir = match data_dir {
            Some(dir) => dir,
            None => resolve_data_dir()?,
        };
        fs::create_dir_all(&data_dir)
            .map_err(|_| "无法创建数据目录，请检查写入权限。".to_string())?;
        set_private_permissions(&data_dir, 0o700)?;

        let key = load_or_create_key(&data_dir)?;
        let config = load_config(&data_dir)?;
        Ok(Self {
            data_dir,
            key,
            config,
        })
    }

    #[allow(dead_code)]
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn list_public_accounts(&self) -> Vec<PublicAccount> {
        self.config
            .accounts
            .iter()
            .map(|account| PublicAccount {
                id: account.id.clone(),
                label: account.label.clone(),
                provider: account.provider.clone(),
                email: account.email.clone(),
                signature: account.signature.clone(),
                imap: account.imap.clone(),
                smtp: account.smtp.clone(),
                created_at: account.created_at.clone(),
            })
            .collect()
    }

    #[allow(dead_code)]
    pub fn decrypt_secret(&self, payload: &str) -> Result<String, String> {
        decrypt_secret_with_key(&self.key, payload)
    }

    pub fn preferences(&self) -> Value {
        self.config.preferences.clone()
    }

    fn commit(&mut self, next: ConfigFile) -> Result<(), String> {
        write_config(&self.data_dir, &next)?;
        self.config = next;
        Ok(())
    }

    pub fn patch(&mut self, v: &Value) -> Result<Value, String> {
        let mut next = self.config.clone();
        let prefs = &mut next.preferences;
        if !prefs.is_object() {
            *prefs = serde_json::json!({});
        }
        if let Some(settings) = v["settings"].as_object() {
            if !prefs["settings"].is_object() {
                prefs["settings"] = serde_json::json!({});
            }
            for (k, x) in settings {
                validate_setting(k, x)?;
                prefs["settings"][k] = x.clone();
            }
        }
        if v["notifications"].is_boolean() {
            prefs["notifications"] = v["notifications"].clone();
        }
        if let Some(ids) = v["accountOrder"].as_array() {
            prefs["accountOrder"] = Value::Array(
                ids.iter()
                    .filter(|i| i.is_string())
                    .take(200)
                    .cloned()
                    .collect(),
            );
        }
        self.commit(next)?;
        Ok(self.preferences())
    }

    pub fn credentials(&self, id: &str) -> Result<(PublicAccount, String), String> {
        let row = self
            .config
            .accounts
            .iter()
            .find(|x| x.id == id)
            .ok_or("账户不存在。")?;
        let a = self
            .list_public_accounts()
            .into_iter()
            .find(|x| x.id == id)
            .ok_or("账户不存在。")?;
        Ok((a, self.decrypt_secret(&row.secret)?))
    }

    pub fn save_account(
        &mut self,
        a: &PublicAccount,
        secret: &str,
        new: bool,
    ) -> Result<(), String> {
        let mut next = self.config.clone();
        let encrypted = encrypt_secret_with_key(&self.key, secret)?;
        let mut v = serde_json::to_value(a).map_err(|_| "账号格式错误")?;
        v["secret"] = Value::String(encrypted);
        let row = serde_json::from_value(v).map_err(|_| "账号格式错误")?;
        if new {
            next.accounts.push(row)
        } else {
            *next
                .accounts
                .iter_mut()
                .find(|x| x.id == a.id)
                .ok_or("账户不存在。")? = row;
        }
        self.commit(next)
    }

    pub fn delete(&mut self, id: &str) -> Result<(), String> {
        let mut next = self.config.clone();
        next.accounts.retain(|x| x.id != id);
        if next.accounts.len() == self.config.accounts.len() {
            return Err("账户不存在。".into());
        }
        self.commit(next)?;
        let _ = self.delete_contacts(Some(id));
        let _ = self.delete_draft(Some(id), None);
        Ok(())
    }

    pub fn load_contacts(&self) -> Result<serde_json::Map<String, Value>, String> {
        let path = self.data_dir.join("contacts.enc");
        if !path.exists() {
            return Ok(serde_json::Map::new());
        }
        let raw = fs::read_to_string(&path).map_err(|_| "读取联系人数据失败。".to_string())?;
        let plain = decrypt_secret_with_key(&self.key, raw.trim())?;
        let parsed: Value =
            serde_json::from_str(&plain).map_err(|_| "联系人数据格式错误。".to_string())?;
        Ok(parsed.as_object().cloned().unwrap_or_default())
    }

    pub fn save_contacts(
        &self,
        account_id: &str,
        contacts: &[Value],
    ) -> Result<Vec<Value>, String> {
        if !valid_id(account_id) {
            return Err("账户标识无效。".into());
        }
        let clean = sanitize_contacts(contacts)?;
        let mut map = self.load_contacts().unwrap_or_default();
        if clean.is_empty() {
            map.remove(account_id);
        } else {
            map.insert(account_id.to_owned(), Value::Array(clean.clone()));
        }
        write_encrypted_json(
            &self.data_dir.join("contacts.enc"),
            &self.data_dir,
            &self.key,
            &Value::Object(map),
        )?;
        Ok(clean)
    }

    pub fn delete_contacts(&self, account_id: Option<&str>) -> Result<(), String> {
        let path = self.data_dir.join("contacts.enc");
        let Some(id) = account_id.filter(|s| !s.is_empty()) else {
            if path.exists() {
                fs::remove_file(&path).map_err(|_| "清除联系人失败。".to_string())?;
            }
            return Ok(());
        };
        if !path.exists() {
            return Ok(());
        }
        let mut map = self.load_contacts().unwrap_or_default();
        if map.remove(id).is_some() {
            if map.is_empty() {
                let _ = fs::remove_file(&path);
            } else {
                write_encrypted_json(&path, &self.data_dir, &self.key, &Value::Object(map))?;
            }
        }
        Ok(())
    }

    pub fn load_drafts(&self) -> Result<serde_json::Map<String, Value>, String> {
        let path = self.data_dir.join("drafts.enc");
        if !path.exists() {
            return Ok(serde_json::Map::new());
        }
        let raw = fs::read_to_string(&path).map_err(|_| "读取草稿数据失败。".to_string())?;
        let plain = decrypt_secret_with_key(&self.key, raw.trim())?;
        let parsed: Value =
            serde_json::from_str(&plain).map_err(|_| "草稿数据格式错误。".to_string())?;
        Ok(parsed.as_object().cloned().unwrap_or_default())
    }

    pub fn save_draft(&self, account_id: &str, key: &str, draft: &Value) -> Result<Value, String> {
        if !valid_id(account_id) || !valid_draft_key(key) {
            return Err("草稿标识无效。".into());
        }
        let clean = sanitize_draft(draft)?;
        let mut root = self.load_drafts().unwrap_or_default();
        let entry = root
            .entry(account_id.to_owned())
            .or_insert_with(|| Value::Object(serde_json::Map::new()));
        if !entry.is_object() {
            *entry = Value::Object(serde_json::Map::new());
        }
        let bucket = entry.as_object_mut().unwrap();
        bucket.insert(key.to_owned(), clean.clone());
        while bucket.len() > 20 {
            let oldest_key = bucket
                .iter()
                .min_by_key(|(_, v)| v["updatedAt"].as_i64().unwrap_or(0))
                .map(|(k, _)| k.clone());
            let Some(k) = oldest_key else { break };
            bucket.remove(&k);
        }
        write_encrypted_json(
            &self.data_dir.join("drafts.enc"),
            &self.data_dir,
            &self.key,
            &Value::Object(root),
        )?;
        Ok(clean)
    }

    pub fn delete_draft(&self, account_id: Option<&str>, key: Option<&str>) -> Result<(), String> {
        let path = self.data_dir.join("drafts.enc");
        let Some(id) = account_id.filter(|s| !s.is_empty()) else {
            if path.exists() {
                fs::remove_file(&path).map_err(|_| "清除草稿失败。".to_string())?;
            }
            return Ok(());
        };
        if !path.exists() {
            return Ok(());
        }
        let mut root = self.load_drafts().unwrap_or_default();
        let mut changed = false;
        if let Some(draft_key) = key.filter(|s| !s.is_empty()) {
            if let Some(bucket) = root.get_mut(id).and_then(Value::as_object_mut) {
                if bucket.remove(draft_key).is_some() {
                    changed = true;
                    if bucket.is_empty() {
                        root.remove(id);
                    }
                }
            }
        } else if root.remove(id).is_some() {
            changed = true;
        }
        if changed {
            if root.is_empty() {
                let _ = fs::remove_file(&path);
            } else {
                write_encrypted_json(&path, &self.data_dir, &self.key, &Value::Object(root))?;
            }
        }
        Ok(())
    }
}

fn load_or_create_key(data_dir: &Path) -> Result<[u8; KEY_BYTES], String> {
    let key_path = data_dir.join("key.bin");
    if key_path.exists() {
        let bytes = fs::read(&key_path).map_err(|_| "读取密钥文件 key.bin 失败。".to_string())?;
        if bytes.len() != KEY_BYTES {
            return Err("密钥文件 key.bin 无效，请检查原始备份。".to_string());
        }
        set_private_permissions(&key_path, 0o600)?;
        let mut key = [0u8; KEY_BYTES];
        key.copy_from_slice(&bytes);
        return Ok(key);
    }

    if data_dir.join("config.json").exists() {
        return Err("找不到原配置密钥，已保留配置文件。".into());
    }
    let mut key = [0u8; KEY_BYTES];
    getrandom::fill(&mut key).map_err(|_| "生成加密密钥失败。".to_string())?;
    write_private_new(&key_path, &key).map_err(|_| "写入密钥文件 key.bin 失败。".to_string())?;
    Ok(key)
}

fn write_private_new(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;
    file.write_all(data)?;
    file.sync_all()
}

fn encrypt_secret_with_key(key: &[u8; KEY_BYTES], plain: &str) -> Result<String, String> {
    let mut iv = [0u8; 12];
    getrandom::fill(&mut iv).map_err(|_| "无法加密凭据".to_string())?;
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "无法加密凭据".to_string())?;
    let sealed = cipher
        .encrypt(Nonce::from_slice(&iv), plain.as_bytes())
        .map_err(|_| "无法加密凭据".to_string())?;
    let (data, tag) = sealed.split_at(sealed.len() - 16);
    Ok(format!(
        "v1:{}:{}:{}",
        BASE64.encode(iv),
        BASE64.encode(tag),
        BASE64.encode(data)
    ))
}

fn write_encrypted_json(
    target: &Path,
    data_dir: &Path,
    key: &[u8; KEY_BYTES],
    value: &Value,
) -> Result<(), String> {
    use std::io::Write;
    let text = serde_json::to_string(value).map_err(|_| "序列化数据失败。".to_string())?;
    let sealed = encrypt_secret_with_key(key, &text)?;
    let mut tmp = tempfile::NamedTempFile::new_in(data_dir).map_err(|_| "创建临时文件失败。")?;
    set_private_permissions(tmp.path(), 0o600)?;
    tmp.write_all(sealed.as_bytes())
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|_| "写入加密数据失败。")?;
    tmp.persist(target).map_err(|_| "保存加密数据失败。")?;
    Ok(())
}

fn sanitize_contacts(contacts: &[Value]) -> Result<Vec<Value>, String> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in contacts.iter().take(100) {
        let Some(obj) = item.as_object() else {
            return Err("联系人格式不正确。".into());
        };
        let address = obj
            .get("address")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default();
        if address.is_empty()
            || address.len() > 254
            || !address.contains('@')
            || address
                .chars()
                .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '<' | '>'))
        {
            continue;
        }
        let lower = address.to_ascii_lowercase();
        if !seen.insert(lower) {
            continue;
        }
        let name: String = obj
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(120)
            .collect();
        let last_used = obj
            .get("lastUsed")
            .and_then(Value::as_i64)
            .unwrap_or(0)
            .max(0);
        out.push(serde_json::json!({
            "name": name,
            "address": address,
            "lastUsed": last_used,
        }));
    }
    Ok(out)
}

fn valid_draft_key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 120
        && !matches!(value, "__proto__" | "constructor" | "prototype")
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b':'))
}

fn sanitize_draft(draft: &Value) -> Result<Value, String> {
    let Some(obj) = draft.as_object() else {
        return Err("草稿格式不正确。".into());
    };
    let field = |name: &str, max_chars: usize| -> String {
        obj.get(name)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .chars()
            .take(max_chars)
            .collect()
    };
    let updated_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    Ok(serde_json::json!({
        "to": field("to", 2000),
        "cc": field("cc", 2000),
        "bcc": field("bcc", 2000),
        "subject": field("subject", 500),
        "text": field("text", 200_000),
        "updatedAt": updated_at,
    }))
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && !matches!(value, "__proto__" | "constructor" | "prototype")
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn valid_version(value: &str) -> bool {
    value.is_empty()
        || (value.len() <= 100
            && value.as_bytes()[0].is_ascii_digit()
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-')))
}

fn valid_time(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 5 || bytes[2] != b':' {
        return false;
    }
    let Ok(h) = value[..2].parse::<u8>() else {
        return false;
    };
    let Ok(m) = value[3..].parse::<u8>() else {
        return false;
    };
    h <= 23 && m <= 59
}

fn valid_host(value: &str) -> bool {
    if value.is_empty() || value.len() > 253 {
        return false;
    }
    if value.starts_with('[') && value.ends_with(']') {
        let inner = &value[1..value.len() - 1];
        return !inner.is_empty() && inner.bytes().all(|b| b.is_ascii_hexdigit() || b == b':');
    }
    value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
}

fn valid_hex_color(value: &str) -> bool {
    value.len() == 7 && value.starts_with('#') && value[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

const SHORTCUT_KEYS: [&str; 11] = ["/", "c", "j", "k", "u", "r", "a", "f", "p", "s", "?"];

fn validate_setting(key: &str, val: &Value) -> Result<(), String> {
    let err = || "设置值无效，请检查输入或快捷键冲突".to_string();
    let ok = match key {
        "updateAuto" | "updateDownload" | "updateNotify" | "avatars" | "motion" | "remote"
        | "imageCache" | "confirmDelete" | "oldest" | "more" | "position" | "darkMail"
        | "signNew" | "signReply" | "quote" | "cc" | "bcc" | "confirmSend" | "autocomplete"
        | "confirmClose" | "sound" | "showFrom" | "showSubject" | "showPreview" | "badge"
        | "background" | "quiet" | "privateNotice" | "preload" | "prefetch" | "fallbackProxy"
        | "singleKeys" => val.is_boolean(),
        "updateFrequency" => matches!(val.as_str(), Some("startup" | "daily" | "weekly")),
        "updateChannel" => matches!(val.as_str(), Some("stable" | "preview")),
        "updateProxy" => matches!(val.as_str(), Some("system" | "direct" | "custom")),
        "folder" => matches!(val.as_str(), Some("last" | "inbox")),
        "refresh" => matches!(val.as_i64(), Some(0 | 30 | 60 | 180 | 300 | 600)),
        "pageSize" => matches!(val.as_i64(), Some(20 | 30 | 50)),
        "language" => matches!(val.as_str(), Some("zh" | "en")),
        "theme" => matches!(val.as_str(), Some("system" | "light" | "dark")),
        "accent" => matches!(val.as_str(), Some("blue" | "purple" | "green" | "orange")),
        "font" => matches!(val.as_str(), Some("small" | "normal" | "large")),
        "density" => matches!(val.as_str(), Some("compact" | "normal" | "loose")),
        "snippets" => matches!(val.as_i64(), Some(0..=2)),
        "pane" => matches!(val.as_str(), Some("right" | "bottom" | "hidden")),
        "seenDelay" => matches!(val.as_i64(), Some(0 | 3 | 5 | -1)),
        "afterDelete" => matches!(val.as_str(), Some("next" | "previous" | "list")),
        "undo" => matches!(val.as_i64(), Some(5 | 10 | 15 | 30)),
        "proxy" => matches!(val.as_str(), Some("direct" | "system" | "http" | "socks5")),
        "scope" => matches!(val.as_str(), Some("gmail" | "all" | "selected")),
        "ip" => matches!(val.as_str(), Some("auto" | "ipv4" | "ipv6")),
        "timeout" => matches!(val.as_i64(), Some(10 | 20 | 30 | 60)),
        "retries" => matches!(val.as_i64(), Some(0..=3)),
        "concurrency" => matches!(val.as_i64(), Some(1..=5)),
        "listCache" => matches!(val.as_i64(), Some(1 | 5 | 15 | 30)),
        "bodyCache" => matches!(val.as_i64(), Some(0 | 1 | 5 | 10 | 15)),
        "diskCache" => matches!(val.as_i64(), Some(0 | 100 | 250 | 500 | 1024)),
        "updateLast" => val.as_i64().is_some_and(|n| n >= 0),
        "updateSkip" | "updateLater" => val.as_str().is_some_and(valid_version),
        "updateResume" => {
            val.is_null()
                || val.as_object().is_some_and(|obj| {
                    obj.get("version")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty() && valid_version(s))
                        && obj
                            .get("account")
                            .and_then(Value::as_str)
                            .is_some_and(valid_id)
                        && obj
                            .get("folder")
                            .and_then(Value::as_str)
                            .is_some_and(|s| s.len() <= 2048 && !s.contains(['\r', '\n', '\0']))
                        && obj
                            .get("uid")
                            .and_then(Value::as_u64)
                            .is_some_and(|n| n <= u32::MAX as u64)
                        && obj
                            .get("validity")
                            .and_then(Value::as_str)
                            .is_some_and(|s| s.len() <= 32)
                        && obj
                            .get("top")
                            .and_then(Value::as_u64)
                            .is_some_and(|n| n <= 1_000_000_000)
                })
        }
        "lastFolders" => val.as_object().is_some_and(|obj| {
            obj.iter().all(|(k, v)| {
                valid_id(k)
                    && v.as_str()
                        .is_some_and(|s| s.len() <= 2048 && !s.contains(['\r', '\n', '\0']))
            })
        }),
        "startup" | "lastAccount" | "sender" => {
            val.as_str().is_some_and(|s| s.is_empty() || valid_id(s))
        }
        "bodySize" => val.as_i64().is_some_and(|n| (12..=24).contains(&n)),
        "sidebar" => val
            .as_i64()
            .is_some_and(|n| n == 0 || (180..=420).contains(&n)),
        "list" => val
            .as_i64()
            .is_some_and(|n| n == 0 || (260..=680).contains(&n)),
        "signature" => val.as_str().is_some_and(|s| s.chars().count() <= 2000),
        "start" | "end" => val.as_str().is_some_and(valid_time),
        "port" => val.as_i64().is_some_and(|n| (1..=65535).contains(&n)),
        "host" => val.as_str().is_some_and(valid_host),
        "proxyAccounts" => val.as_array().is_some_and(|arr| {
            arr.len() <= 200 && arr.iter().all(|v| v.as_str().is_some_and(valid_id))
        }),
        "profiles" => val.as_object().is_some_and(|obj| {
            obj.iter().all(|(k, p)| {
                valid_id(k)
                    && p.as_object().is_some_and(|m| {
                        m.iter().all(|(pk, pv)| match pk.as_str() {
                            "sync" | "notify" => pv.is_boolean(),
                            "color" => pv.as_str().is_some_and(valid_hex_color),
                            "avatar" => pv.as_str().is_some_and(|s| s.chars().count() <= 6),
                            _ => false,
                        })
                    })
            })
        }),
        "keys" => val.as_object().is_some_and(|obj| {
            let valid_entries = obj.iter().all(|(k, v)| {
                SHORTCUT_KEYS.contains(&k.as_str())
                    && v.as_str().is_some_and(|s| {
                        s.len() == 1
                            && matches!(
                                s.as_bytes()[0],
                                b'a'..=b'z' | b'0'..=b'9' | b'/' | b'?'
                            )
                    })
            });
            if !valid_entries {
                return false;
            }
            let mut used = std::collections::HashSet::new();
            for default_key in SHORTCUT_KEYS {
                let mapped = obj
                    .get(default_key)
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(default_key);
                if !used.insert(mapped) {
                    return false;
                }
            }
            true
        }),
        _ => return Err("设置名称不合法".into()),
    };
    if ok {
        Ok(())
    } else {
        Err(err())
    }
}

fn load_config(data_dir: &Path) -> Result<ConfigFile, String> {
    let config_path = data_dir.join("config.json");
    if !config_path.exists() {
        let config = ConfigFile::default();
        write_config(data_dir, &config)?;
        return Ok(config);
    }

    let raw = fs::read_to_string(&config_path).map_err(|_| "读取配置文件失败。".to_string())?;
    let config =
        serde_json::from_str::<ConfigFile>(&raw).map_err(|_| "无法读取配置，已保留原文件。")?;
    if config.version != CONFIG_VERSION {
        return Err("不支持的配置版本。".into());
    }
    Ok(config)
}

fn write_config(data_dir: &Path, config: &ConfigFile) -> Result<(), String> {
    let payload = serde_json::json!({
        "version": config.version,
        "accounts": config.accounts,
        "preferences": config.preferences,
    });
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(&payload).map_err(|_| "序列化配置失败。".to_string())?
    );
    let config_path = data_dir.join("config.json");
    use std::io::Write;
    let mut tmp = tempfile::NamedTempFile::new_in(data_dir).map_err(|_| "创建临时配置失败")?;
    tmp.write_all(text.as_bytes())
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|_| "写入配置失败")?;
    tmp.persist(config_path).map_err(|_| "保存配置失败")?;
    Ok(())
}

#[allow(dead_code)]
fn decode_base64(value: &str) -> Result<Vec<u8>, String> {
    BASE64
        .decode(value)
        .map_err(|_| "密文格式不正确。".to_string())
}

#[allow(dead_code)]
pub(crate) fn decrypt_secret_with_key(
    key: &[u8; KEY_BYTES],
    payload: &str,
) -> Result<String, String> {
    let mut parts = payload.split(':');
    let version = parts.next().unwrap_or_default();
    let iv = parts.next().unwrap_or_default();
    let tag = parts.next().unwrap_or_default();
    let data = parts.next().unwrap_or_default();
    if version != "v1" || iv.is_empty() || tag.is_empty() || data.is_empty() {
        return Err("密文格式不正确。".to_string());
    }

    let iv = decode_base64(iv)?;
    let tag = decode_base64(tag)?;
    let data = decode_base64(data)?;
    if iv.len() != 12 || tag.len() != 16 {
        return Err("密文格式不正确。".to_string());
    }

    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| "凭据解密失败，密钥文件可能已损坏。".to_string())?;
    let mut sealed = data;
    sealed.extend_from_slice(&tag);
    let plain = cipher
        .decrypt(Nonce::from_slice(&iv), sealed.as_slice())
        .map_err(|_| "凭据解密失败，请检查原始密钥及配置备份。".to_string())?;
    String::from_utf8(plain).map_err(|_| "凭据内容不是有效的 UTF-8 文本。".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn encrypt_for_test(key: &[u8; KEY_BYTES], plain: &str) -> String {
        let cipher = Aes256Gcm::new_from_slice(key).unwrap();
        let iv = [7u8; 12];
        let encrypted = cipher
            .encrypt(Nonce::from_slice(&iv), plain.as_bytes())
            .unwrap();
        let (data, tag) = encrypted.split_at(encrypted.len() - 16);
        format!(
            "v1:{}:{}:{}",
            BASE64.encode(iv),
            BASE64.encode(tag),
            BASE64.encode(data)
        )
    }

    #[test]
    fn decrypts_node_compatible_ciphertext() {
        let key_hex = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
        let mut key = [0u8; KEY_BYTES];
        for (index, byte) in key.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&key_hex[index * 2..index * 2 + 2], 16).unwrap();
        }
        let payload = "v1:AAECAwQFBgcICQoL:c/zYWMdSBWQoxrbdlLJtUg==:JnKmNrWEsWj6LuXvnNhKXg==";
        assert_eq!(
            decrypt_secret_with_key(&key, payload).unwrap(),
            "app-password-123"
        );
    }

    #[test]
    fn opens_store_and_lists_accounts() {
        let dir = std::env::temp_dir().join(format!(
            "mailite-rust-config-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();

        let key = [9u8; KEY_BYTES];
        fs::write(dir.join("key.bin"), key).unwrap();
        let secret = encrypt_for_test(&key, "app-password");
        let config = serde_json::json!({
            "version": 1,
            "accounts": [{
                "id": "acc-1",
                "label": "测试邮箱",
                "provider": "gmail",
                "email": "me@example.com",
                "signature": "签名",
                "imap": { "host": "imap.example.com", "port": 993, "secure": true },
                "smtp": { "host": "smtp.example.com", "port": 465, "secure": true },
                "secret": secret,
                "createdAt": "2026-01-01T00:00:00.000Z"
            }],
            "preferences": {}
        });
        fs::write(
            dir.join("config.json"),
            serde_json::to_string_pretty(&config).unwrap(),
        )
        .unwrap();

        let store = ConfigStore::open(Some(dir.clone())).unwrap();
        let accounts = store.list_public_accounts();
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].email, "me@example.com");
        assert_eq!(
            store
                .decrypt_secret(&store.config.accounts[0].secret)
                .unwrap(),
            "app-password"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn contacts_are_encrypted_and_persisted() {
        let dir = tempfile::tempdir().unwrap();
        let store = ConfigStore::open(Some(dir.path().to_path_buf())).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.path().join("key.bin"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        let saved = store
            .save_contacts(
                "acc-1",
                &[
                    serde_json::json!({"name":"张三","address":"zhang@example.com","lastUsed":10}),
                    serde_json::json!({"name":"重复","address":"ZHANG@example.com","lastUsed":20}),
                    serde_json::json!({"name":"无效","address":"not-an-email","lastUsed":30}),
                ],
            )
            .unwrap();
        assert_eq!(saved.len(), 1);
        let raw = fs::read_to_string(dir.path().join("contacts.enc")).unwrap();
        assert!(!raw.contains("zhang@example.com"));
        let loaded = store.load_contacts().unwrap();
        assert_eq!(loaded["acc-1"].as_array().unwrap().len(), 1);
        store.delete_contacts(Some("acc-1")).unwrap();
        assert!(store.load_contacts().unwrap().is_empty());
    }

    #[test]
    fn patch_validates_settings_and_rejects_conflicts() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = ConfigStore::open(Some(dir.path().to_path_buf())).unwrap();
        assert!(store
            .patch(&serde_json::json!({"settings":{"theme":"dark","pageSize":30,"keys":{"c":"w"}}}))
            .is_ok());
        assert!(store
            .patch(&serde_json::json!({"settings":{"unknownKey":1}}))
            .is_err());
        assert!(store
            .patch(&serde_json::json!({"settings":{"theme":"neon"}}))
            .is_err());
        assert!(store
            .patch(&serde_json::json!({"settings":{"keys":{"c":"j"}}}))
            .is_err());
    }

    #[test]
    fn drafts_are_encrypted_and_persisted() {
        let dir = tempfile::tempdir().unwrap();
        let store = ConfigStore::open(Some(dir.path().to_path_buf())).unwrap();
        let saved = store
            .save_draft(
                "acc-1",
                "new",
                &serde_json::json!({
                    "to": "bob@example.com",
                    "subject": "绝密草稿标题",
                    "text": "草稿正文内容"
                }),
            )
            .unwrap();
        assert_eq!(saved["subject"], "绝密草稿标题");
        let raw = fs::read_to_string(dir.path().join("drafts.enc")).unwrap();
        assert!(!raw.contains("绝密草稿标题") && !raw.contains("bob@example.com"));
        let all = store.load_drafts().unwrap();
        assert_eq!(all["acc-1"]["new"]["to"], "bob@example.com");
        store.delete_draft(Some("acc-1"), Some("new")).unwrap();
        assert!(store.load_drafts().unwrap().is_empty());
    }
}
