import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { ConfigStore, resolveDataDir, toPublicAccount } from '../test-support/config.js';

function makeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailite-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, store: new ConfigStore({ dataDir: dir }) };
}

const sampleAccount = {
  label: '我的 QQ 邮箱',
  provider: 'qq',
  email: 'user@qq.com',
  secret: 'super-secret-auth-code',
  imap: { host: 'imap.qq.com', port: 993, secure: true },
  smtp: { host: 'smtp.qq.com', port: 465, secure: true },
};

test('加密保存后可解密还原，且配置文件不含明文凭据', (t) => {
  const { dir, store } = makeStore(t);
  const account = store.addAccount(sampleAccount);

  const internal = store.getAccountWithSecret(account.id);
  assert.equal(internal.secret, sampleAccount.secret);

  const raw = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
  assert.ok(!raw.includes(sampleAccount.secret));
  assert.match(raw, /v1:/);
});

test('公开账户与列表仅包含脱敏字段', (t) => {
  const { store } = makeStore(t);
  const account = store.addAccount(sampleAccount);

  const expectedKeys = ['createdAt', 'email', 'id', 'imap', 'label', 'provider', 'signature', 'smtp'];
  assert.deepEqual(Object.keys(account).sort(), expectedKeys);
  assert.equal(account.secret, undefined);

  const [listed] = store.listAccounts();
  assert.deepEqual(Object.keys(listed).sort(), expectedKeys);
  assert.equal(listed.secret, undefined);
  assert.deepEqual(listed.imap, sampleAccount.imap);

  const direct = toPublicAccount({
    ...sampleAccount,
    id: 'x',
    createdAt: 'now',
    secret: 'ciphertext',
  });
  assert.equal(direct.secret, undefined);
});

test('邮件签名可保存、更新与清空', (t) => {
  const { store } = makeStore(t);
  const account = store.addAccount({ ...sampleAccount, signature: '张三\n产品部' });
  assert.equal(account.signature, '张三\n产品部');

  const updated = store.updateAccount(account.id, { signature: '李四\n研发部' });
  assert.equal(updated.signature, '李四\n研发部');

  const cleared = store.updateAccount(account.id, { signature: '' });
  assert.equal(cleared.signature, '');
  assert.equal(store.getAccount(account.id).signature, '');
});

test('通知偏好可持久化，未知字段被忽略', (t) => {
  const { dir, store } = makeStore(t);
  assert.deepEqual(store.getPreferences(), {});

  assert.deepEqual(store.updatePreferences({ notifications: true, theme: 'dark' }), { notifications: true });

  const reloaded = new ConfigStore({ dataDir: dir });
  assert.deepEqual(reloaded.getPreferences(), { notifications: true });
  assert.deepEqual(reloaded.updatePreferences({ notifications: false }), { notifications: false });
  assert.deepEqual(reloaded.updatePreferences({ accountOrder: ['账号 B', '账号 A'] }), {
    notifications: false,
    accountOrder: ['账号 B', '账号 A'],
  });
  assert.deepEqual(new ConfigStore({ dataDir: dir }).getPreferences(), {
    notifications: false,
    accountOrder: ['账号 B', '账号 A'],
  });

  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ version: 1, accounts: [], preferences: '不是对象' }),
  );
  assert.deepEqual(new ConfigStore({ dataDir: dir }).getPreferences(), {});
});

test('key.bin 与 config.json 权限为 0600', (t) => {
  if (process.platform === 'win32') return;
  const { dir, store } = makeStore(t);
  store.addAccount(sampleAccount);

  for (const name of ['key.bin', 'config.json']) {
    const mode = fs.statSync(path.join(dir, name)).mode & 0o777;
    assert.equal(mode, 0o600, `${name} 权限应为 0600`);
  }
});

test('配置损坏时备份为 config.json.bak-<timestamp> 并重建空配置', (t) => {
  const { dir, store } = makeStore(t);
  store.addAccount(sampleAccount);

  fs.writeFileSync(path.join(dir, 'config.json'), '{ 这不是合法 JSON', 'utf8');
  const recovered = new ConfigStore({ dataDir: dir });

  assert.deepEqual(recovered.listAccounts(), []);
  const backups = fs.readdirSync(dir).filter((name) => name.startsWith('config.json.bak-'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), '{ 这不是合法 JSON');

  const rebuilt = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.deepEqual(rebuilt.accounts, []);
});

test('密文被篡改时解密给出中文错误', (t) => {
  const { dir, store } = makeStore(t);
  const account = store.addAccount(sampleAccount);

  const configPath = path.join(dir, 'config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.accounts[0].secret = 'v1:AAAA:BBBB:CCCC';
  fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });

  const broken = new ConfigStore({ dataDir: dir });
  assert.throws(() => broken.getAccountWithSecret(account.id), /凭据解密失败/);
});

test('updateAccount 更新显示名称、凭据与服务器配置', (t) => {
  const { dir, store } = makeStore(t);
  const account = store.addAccount(sampleAccount);

  const renamed = store.updateAccount(account.id, { label: '  新名称  ' });
  assert.equal(renamed.label, '新名称');
  assert.equal(renamed.secret, undefined);

  const blankLabel = store.updateAccount(account.id, { label: '' });
  assert.equal(blankLabel.label, '');

  // 空 secret 不得覆盖原凭据。
  store.updateAccount(account.id, { secret: '   ' });
  assert.equal(store.getAccountWithSecret(account.id).secret, sampleAccount.secret);

  // 非空 secret 重新加密保存。
  const newSecret = 'fresh-secret-value';
  const rewrapped = store.updateAccount(account.id, { secret: newSecret });
  assert.equal(rewrapped.secret, undefined);
  assert.equal(store.getAccountWithSecret(account.id).secret, newSecret);
  const raw = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
  assert.equal(raw.includes(newSecret), false);

  const imap = { host: 'imap.example.com', port: 143, secure: false };
  const smtp = { host: 'smtp.example.com', port: 587, secure: false };
  const updated = store.updateAccount(account.id, { imap, smtp });
  assert.deepEqual(updated.imap, imap);
  assert.deepEqual(updated.smtp, smtp);
  assert.equal(updated.email, sampleAccount.email);
  assert.equal(updated.provider, sampleAccount.provider);

  // 写回 config.json 后可重新加载。
  const reloaded = new ConfigStore({ dataDir: dir });
  const persisted = reloaded.getAccount(account.id);
  assert.equal(persisted.label, '');
  assert.deepEqual(persisted.imap, imap);
  assert.deepEqual(persisted.smtp, smtp);
  assert.equal(reloaded.getAccountWithSecret(account.id).secret, newSecret);

  assert.equal(store.updateAccount('missing-id', { label: 'x' }), null);
});

test('删除账户后列表更新', (t) => {
  const { store } = makeStore(t);
  const account = store.addAccount(sampleAccount);

  assert.equal(store.deleteAccount(account.id), true);
  assert.deepEqual(store.listAccounts(), []);
  assert.equal(store.deleteAccount(account.id), false);
  assert.equal(store.getAccountWithSecret(account.id), null);
});

test('平台数据目录解析与 --data-dir 覆盖', () => {
  const home = '/home/alice';

  assert.equal(
    resolveDataDir({ platform: 'darwin', home, env: {} }),
    path.join(home, 'Library', 'Application Support', 'mailite'),
  );
  assert.equal(
    resolveDataDir({ platform: 'win32', home: 'C:\\Users\\alice', env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' } }),
    path.join('C:\\Users\\alice\\AppData\\Roaming', 'mailite'),
  );
  assert.equal(resolveDataDir({ platform: 'linux', home, env: {} }), path.join(home, '.config', 'mailite'));
  assert.equal(
    resolveDataDir({ platform: 'linux', home, env: { XDG_CONFIG_HOME: '/home/alice/.xdg' } }),
    path.join('/home/alice/.xdg', 'mailite'),
  );
  assert.equal(
    resolveDataDir({ platform: 'darwin', home, env: {}, override: '/tmp/mailite-data' }),
    path.resolve('/tmp/mailite-data'),
  );
});
