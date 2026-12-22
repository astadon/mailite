import { execFileSync } from 'node:child_process';
import { defaults } from '../../public/preferences.js';

let cached;
export function resetSystemProxy() { cached = undefined; }
function systemProxy() {
  if (cached && cached.until > Date.now()) return cached.value;
  let value = process.env.ALL_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
  const run = (file,args) => execFileSync(file,args,{ timeout: 1200, encoding:'utf8', windowsHide:true });
  if (process.platform === 'darwin') {
    const output = run('/usr/sbin/scutil',['--proxy']);
    const fields = Object.fromEntries([...output.matchAll(/(\w+)\s+:\s+(\S+)/g)].map(m => [m[1],m[2]]));
    for (const kind of ['SOCKS','HTTPS','HTTP']) {
      if (fields[kind+'Enable'] === '1') {
        value = (kind === 'SOCKS' ? 'socks5://' : 'http://') + fields[kind+'Proxy'] + ':' + fields[kind+'Port'];
        break;
      }
    }
  } else if (process.platform === 'win32') {
    const output = run('reg.exe',['query','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']);
    if (/ProxyEnable\s+REG_DWORD\s+0x1/i.test(output)) {
      const raw = output.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)?.[1] || '';
      const host = raw.match(/(?:^|;)(?:https?=)?([^;=]+)(?:;|$)/i)?.[1];
      if (host) value = 'http://' + host;
    }
  }
  if (value && !/^(http|https|socks5):\/\//i.test(value)) throw Error('不支持此系统代理类型');
  cached = { value, until: Date.now()+30000 };
  return value;
}

export function networkFor(account, settings = {}, resolveSystem = systemProxy) {
  const p = { ...defaults, ...settings };
  const applies = p.scope === 'all' || (p.scope === 'gmail' ? account.provider === 'gmail' : p.proxyAccounts.includes(account.id));
  let proxy;
  if (applies && p.proxy !== 'direct') {
    if (p.proxy === 'system') {
      try { proxy = resolveSystem(); } catch { throw Error('无法读取系统代理，请手动设置 HTTP 或 SOCKS5。'); }
      if (!proxy) throw Error('未检测到系统静态代理，请设置代理或选择直连。');
    } else proxy = p.proxy + '://' + p.host + ':' + p.port;
  }
  let fallbackProxy;
  if (applies && p.proxy === 'direct' && p.fallbackProxy) {
    try { fallbackProxy = resolveSystem(); } catch { /* 未配置备用代理时继续使用直连 */ }
  }
  return { proxy, fallbackProxy, concurrency: p.concurrency, ip: p.ip, retries: p.retries, timeoutMs: settings.timeout ? settings.timeout * 1000 : undefined };
}
