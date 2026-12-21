import { validateSettings } from '../public/preferences.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CONFIG_VERSION = 1;
const KEY_BYTES = 32;

/**
 * 解析跨平台数据目录。override 存在时直接覆盖（对应 --data-dir）。
 */
export function resolveDataDir({ platform = process.platform, env = process.env, home = os.homedir(), override } = {}) {
  if (override) return path.resolve(override);
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'mailite');
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'mailite');
  }
  const configHome = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(configHome, 'mailite');
}

/** 对外暴露的账户信息：绝不包含 secret 明文或密文。 */
export function toPublicAccount(account) {
  return {
    id: account.id,
    label: account.label,
    provider: account.provider,
    email: account.email,
    signature: typeof account.signature === 'string' ? account.signature : '',
    imap: {
      host: account.imap.host,
      port: account.imap.port,
      secure: account.imap.secure,
    },
    smtp: {
      host: account.smtp.host,
      port: account.smtp.port,
      secure: account.smtp.secure,
    },
    createdAt: account.createdAt,
  };
}

export class ConfigStore {
  #dataDir;
  #configPath;
  #keyPath;
  #key;
  #config;

  constructor({ dataDir } = {}) {
    this.#dataDir = resolveDataDir({ override: dataDir });
    this.#configPath = path.join(this.#dataDir, 'config.json');
    this.#keyPath = path.join(this.#dataDir, 'key.bin');

    fs.mkdirSync(this.#dataDir, { recursive: true, mode: 0o700 });
    this.#key = this.#loadOrCreateKey();
    this.#config = this.#loadConfig();
  }

  #createEmptyConfig() {
    return { version: CONFIG_VERSION, accounts: [], preferences: {} };
  }

  #loadOrCreateKey() {
    if (fs.existsSync(this.#keyPath)) {
      const key = fs.readFileSync(this.#keyPath);
      if (key.length !== KEY_BYTES) {
        throw new Error('密钥文件 key.bin 已损坏，请删除后重新添加账户。');
      }
      fs.chmodSync(this.#keyPath, 0o600);
      return key;
    }
    const key = crypto.randomBytes(KEY_BYTES);
    fs.writeFileSync(this.#keyPath, key, { mode: 0o600 });
    fs.chmodSync(this.#keyPath, 0o600);
    return key;
  }

  #loadConfig() {
    if (!fs.existsSync(this.#configPath)) {
      const empty = this.#createEmptyConfig();
      this.#writeConfig(empty);
      return empty;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(this.#configPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.accounts)) {
        throw new Error('配置格式不正确。');
      }
      parsed.version ??= CONFIG_VERSION;
      parsed.preferences =
        parsed.preferences && typeof parsed.preferences === 'object' && !Array.isArray(parsed.preferences)
          ? parsed.preferences
          : {};
      // 旧版本或损坏的单项偏好不能影响已有账户和其他可用设置。
      if (parsed.preferences.settings !== undefined) {
        const valid = {};
        for (const [key, value] of Object.entries(parsed.preferences.settings || {})) {
          try { Object.assign(valid, validateSettings({ [key]: value })); } catch { /* 忽略无效项 */ }
        }
        parsed.preferences.settings = valid;
      }
      return parsed;
    } catch {
      // 配置损坏：备份原文件后重建空配置，避免服务无法启动。
      const backupPath = `${this.#configPath}.bak-${Date.now()}`;
      try {
        fs.renameSync(this.#configPath, backupPath);
      } catch {
        // 备份失败不影响重建流程。
      }
      const empty = this.#createEmptyConfig();
      this.#writeConfig(empty);
      return empty;
    }
  }

  #writeConfig(config) {
    try {
      fs.writeFileSync(this.#configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
      fs.chmodSync(this.#configPath, 0o600);
    } catch {
      throw new Error('保存配置失败，请检查数据目录的写入权限。');
    }
  }

  encryptSecret(plainText) {
    try {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', this.#key, iv);
      const encrypted = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
    } catch {
      throw new Error('凭据加密失败，请检查数据目录权限。');
    }
  }

  decryptSecret(payload) {
    try {
      const [version, ivBase64, tagBase64, dataBase64] = String(payload).split(':');
      if (version !== 'v1' || !ivBase64 || !tagBase64 || !dataBase64) {
        throw new Error('密文格式不正确。');
      }
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.#key, Buffer.from(ivBase64, 'base64'));
      decipher.setAuthTag(Buffer.from(tagBase64, 'base64'));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(dataBase64, 'base64')),
        decipher.final(),
      ]);
      return decrypted.toString('utf8');
    } catch {
      throw new Error('凭据解密失败，密钥文件可能已损坏，请删除 key.bin 后重新添加账户。');
    }
  }

  listAccounts() {
    return this.#config.accounts.map(toPublicAccount);
  }

  getAccount(id) {
    const found = this.#config.accounts.find((item) => item.id === id);
    return found ? toPublicAccount(found) : null;
  }

  /** 仅供服务端内部校验连接使用，返回解密后的凭据。 */
  getAccountWithSecret(id) {
    const found = this.#config.accounts.find((item) => item.id === id);
    if (!found) return null;
    return { ...toPublicAccount(found), secret: this.decryptSecret(found.secret) };
  }

  addAccount({ label, provider, email, secret, imap, smtp, signature = '' }) {
    if (typeof secret !== 'string' || secret.length === 0) {
      throw new Error('缺少凭据，无法保存账户。');
    }
    const account = {
      id: crypto.randomUUID(),
      label,
      provider,
      email,
      signature: typeof signature === 'string' ? signature : '',
      imap: { host: imap.host, port: imap.port, secure: imap.secure },
      smtp: { host: smtp.host, port: smtp.port, secure: smtp.secure },
      secret: this.encryptSecret(secret),
      createdAt: new Date().toISOString(),
    };
    this.#config.accounts.push(account);
    this.#writeConfig(this.#config);
    return toPublicAccount(account);
  }

  /**
   * 更新账户。找不到返回 null。
   * label 为字符串时更新（允许空字符串）；secret 非空时重新加密；
   * imap/smtp 提供时整体替换为 { host, port, secure }。
   */
  updateAccount(id, { label, secret, imap, smtp, signature } = {}) {
    const found = this.#config.accounts.find((item) => item.id === id);
    if (!found) return null;

    if (typeof label === 'string') {
      found.label = label.trim();
    }
    if (typeof signature === 'string') {
      found.signature = signature;
    }
    if (typeof secret === 'string' && secret.trim() !== '') {
      found.secret = this.encryptSecret(secret);
    }
    if (imap && typeof imap === 'object') {
      found.imap = { host: imap.host, port: imap.port, secure: imap.secure };
    }
    if (smtp && typeof smtp === 'object') {
      found.smtp = { host: smtp.host, port: smtp.port, secure: smtp.secure };
    }

    this.#writeConfig(this.#config);
    return toPublicAccount(found);
  }

  get dataDir() { return this.#dataDir; }
  getPreferences() {
    return structuredClone(this.#config.preferences);
  }

  /** 合并式更新偏好设置，只接受已知字段，避免把任意内容写入配置。 */
  updatePreferences(patch = {}) {
    const next = { ...this.#config.preferences };
    if (patch.settings !== undefined) {
      next.settings = { ...next.settings, ...structuredClone(validateSettings(patch.settings)) };
    }
    if (typeof patch.notifications === 'boolean') {
      next.notifications = patch.notifications;
    }
    if (Array.isArray(patch.accountOrder)) {
      next.accountOrder = patch.accountOrder
        .filter((id) => typeof id === 'string' && id.trim())
        .slice(0, 200);
    }
    this.#writeConfig({ ...this.#config, preferences: next });
    this.#config.preferences = next;
    return this.getPreferences();
  }

  deleteAccount(id) {
    const before = this.#config.accounts.length;
    this.#config.accounts = this.#config.accounts.filter((item) => item.id !== id);
    if (this.#config.accounts.length === before) return false;
    this.#writeConfig(this.#config);
    return true;
  }
}
