import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { networkInterfaces } from 'node:os';
import { defaults } from '../../public/preferences.js';

const execute = promisify(execFile);
let cached;
export function resetSystemProxy() { cached = undefined; }

export function systemProxy() {
  if (cached && cached.until > Date.now()) return cached.promise;
  const promise = readProxy();
  cached = { promise, until: Date.now() + 30000 };
  promise.catch(() => {
    if (cached?.promise === promise) cached = undefined;
  });
  return promise;
}

async function readProxy() {
  let value = process.env.ALL_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
  const run = async (file, args) => (await execute(file, args, { timeout: 1200, windowsHide: true })).stdout;
  if (process.platform === 'darwin') {
    const output = await run('/usr/sbin/scutil',['--proxy']);
    const fields = Object.fromEntries([...output.matchAll(/(\w+)\s+:\s+(\S+)/g)].map(m => [m[1],m[2]]));
    for (const kind of ['SOCKS','HTTPS','HTTP']) {
      if (fields[kind+'Enable'] === '1') {
        value = (kind === 'SOCKS' ? 'socks5://' : 'http://') + fields[kind+'Proxy'] + ':' + fields[kind+'Port'];
        break;
      }
    }
  } else if (process.platform === 'win32') {
    const output = await run('reg.exe',['query','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']);
    if (/ProxyEnable\s+REG_DWORD\s+0x1/i.test(output)) {
      const raw = output.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)?.[1] || '';
      const host = raw.match(/(?:^|;)(?:https?=)?([^;=]+)(?:;|$)/i)?.[1];
      if (host) value = 'http://' + host;
    }
  }
  if (value && !/^(http|https|socks5):\/\//i.test(value)) throw Error('不支持此系统代理类型');
  return value;
}

function appliesTo(account, p) {
  return p.scope === 'all' || (p.scope === 'gmail' ? account.provider === 'gmail' : p.proxyAccounts.includes(account.id));
}

export async function networkFor(account, settings = {}, resolveSystem = systemProxy) {
  const p = { ...defaults, ...settings };
  const applies = appliesTo(account, p);
  let proxy;
  if (applies && p.proxy !== 'direct') {
    if (p.proxy === 'system') {
      try { proxy = await resolveSystem(); } catch { throw Error('无法读取系统代理，请手动设置 HTTP 或 SOCKS5。'); }
      if (!proxy) throw Error('未检测到系统静态代理，请设置代理或选择直连。');
    } else proxy = p.proxy + '://' + p.host + ':' + p.port;
  }
  let fallbackProxy;
  if (applies && p.proxy === 'direct' && p.fallbackProxy) {
    try { fallbackProxy = await resolveSystem(); } catch { /* 未配置备用代理时继续使用直连 */ }
  }
  return { proxy, fallbackProxy, concurrency: p.concurrency, ip: p.ip, retries: p.retries, timeoutMs: settings.timeout ? settings.timeout * 1000 : undefined };
}

// 仅在有实时订阅时检查网络。网卡地址和代理地址只在进程内比较。
export function monitorNetwork(store, changed) {
  let previous;
  let stopped = false;
  async function check() {
    const settings = { ...defaults, ...store.getPreferences().settings };
    const watchProxy = (settings.proxy === 'system' || (settings.proxy === 'direct' && settings.fallbackProxy)) &&
      store.listAccounts().some(account => appliesTo(account, settings));
    const addresses = Object.values(networkInterfaces()).flat()
      .filter(item => item && !item.internal).map(item => item.address).sort();
    const proxy = watchProxy ? await systemProxy().catch(() => '') : '';
    if (stopped) return;
    const current = JSON.stringify([addresses, proxy]);
    if (previous !== undefined && previous !== current) changed();
    previous = current;
  }
  const tick = () => check().catch(() => {});
  tick();
  const timer = setInterval(tick, 15000);
  timer.unref?.();
  return () => { stopped = true; clearInterval(timer); };
}
