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

#[derive(Debug, Clone, Serialize, Deserialize)]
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

#[derive(Debug, Deserialize)]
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
            .or_else(|| std::env::var_os("USERPROFILE")
                .filter(|value| !value.is_empty())
                .map(|home| PathBuf::from(home).join("AppData").join("Roaming")))
            .ok_or_else(|| "无法确定 Windows 应用数据目录。".to_string())?;
        Ok(appdata.join("mailite"))
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let config_home = std::env::var("XDG_CONFIG_HOME").unwrap_or_else(|_| format!("{home}/.config"));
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
        fs::create_dir_all(&data_dir).map_err(|_| "无法创建数据目录，请检查写入权限。".to_string())?;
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
}

fn load_or_create_key(data_dir: &Path) -> Result<[u8; KEY_BYTES], String> {
    let key_path = data_dir.join("key.bin");
    if key_path.exists() {
        let bytes = fs::read(&key_path).map_err(|_| "读取密钥文件 key.bin 失败。".to_string())?;
        if bytes.len() != KEY_BYTES {
            return Err("密钥文件 key.bin 已损坏，请删除后重新添加账户。".to_string());
        }
        set_private_permissions(&key_path, 0o600)?;
        let mut key = [0u8; KEY_BYTES];
        key.copy_from_slice(&bytes);
        return Ok(key);
    }

    let mut key = [0u8; KEY_BYTES];
    getrandom::fill(&mut key).map_err(|_| "生成加密密钥失败。".to_string())?;
    fs::write(&key_path, key).map_err(|_| "写入密钥文件 key.bin 失败。".to_string())?;
    set_private_permissions(&key_path, 0o600)?;
    Ok(key)
}

fn load_config(data_dir: &Path) -> Result<ConfigFile, String> {
    let config_path = data_dir.join("config.json");
    if !config_path.exists() {
        let config = ConfigFile::default();
        write_config(data_dir, &config)?;
        return Ok(config);
    }

    let raw = fs::read_to_string(&config_path).map_err(|_| "读取配置文件失败。".to_string())?;
    match serde_json::from_str::<ConfigFile>(&raw) {
        Ok(config) => Ok(config),
        Err(_) => {
            // 配置损坏：备份后重建空配置，避免应用无法启动。
            let backup = data_dir.join(format!(
                "config.json.bak-{}",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|value| value.as_millis())
                    .unwrap_or(0)
            ));
            let _ = fs::rename(&config_path, backup);
            let config = ConfigFile::default();
            write_config(data_dir, &config)?;
            Ok(config)
        }
    }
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
    fs::write(&config_path, text).map_err(|_| "保存配置失败，请检查数据目录的写入权限。".to_string())?;
    set_private_permissions(&config_path, 0o600)?;
    Ok(())
}

#[allow(dead_code)]
fn decode_base64(value: &str) -> Result<Vec<u8>, String> {
    BASE64
        .decode(value)
        .map_err(|_| "密文格式不正确。".to_string())
}

#[allow(dead_code)]
fn decrypt_secret_with_key(key: &[u8; KEY_BYTES], payload: &str) -> Result<String, String> {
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

    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "凭据解密失败，密钥文件可能已损坏。".to_string())?;
    let mut sealed = data;
    sealed.extend_from_slice(&tag);
    let plain = cipher
        .decrypt(Nonce::from_slice(&iv), sealed.as_slice())
        .map_err(|_| "凭据解密失败，密钥文件可能已损坏，请删除 key.bin 后重新添加账户。".to_string())?;
    String::from_utf8(plain).map_err(|_| "凭据内容不是有效的 UTF-8 文本。".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn encrypt_for_test(key: &[u8; KEY_BYTES], plain: &str) -> String {
        let cipher = Aes256Gcm::new_from_slice(key).unwrap();
        let iv = [7u8; 12];
        let encrypted = cipher.encrypt(Nonce::from_slice(&iv), plain.as_bytes()).unwrap();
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
        assert_eq!(decrypt_secret_with_key(&key, payload).unwrap(), "app-password-123");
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
        fs::write(dir.join("config.json"), serde_json::to_string_pretty(&config).unwrap()).unwrap();

        let store = ConfigStore::open(Some(dir.clone())).unwrap();
        let accounts = store.list_public_accounts();
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].email, "me@example.com");
        assert_eq!(store.decrypt_secret(&store.config.accounts[0].secret).unwrap(), "app-password");

        let _ = fs::remove_dir_all(&dir);
    }
}
