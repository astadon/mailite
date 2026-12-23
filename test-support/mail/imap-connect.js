import { setTimeout as delay } from 'node:timers/promises';
import { connect as dialTls } from 'node:tls';
import { lookup } from 'node:dns/promises';

function timeoutError() {
  return Object.assign(new Error('IMAP connection timeout'), { code: 'CONNECT_TIMEOUT' });
}

// 只在 TCP/TLS 尚未建立时切换地址，不重放登录或邮箱命令。
function canTryNext(error) {
  if (error?.authenticationFailed) return false;
  return error?.code === 'CONNECT_TIMEOUT' || (error?.syscall === 'connect' &&
    ['ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'ETIMEDOUT', 'EADDRNOTAVAIL'].includes(error.code));
}

async function preferredAddresses(host, timeoutMs, resolve, family, signal) {
  let timer;
  let abort;
  try {
    const records = await Promise.race([
      resolve(host, { all: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(timeoutError()), timeoutMs);
        abort = () => reject(signal.reason);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      }),
    ]);
    if (family) records.sort((a,b) => Number(b.family === family) - Number(a.family === family));
    const unique = [...new Set(records.map(record => record.address))];
    // 双栈时给另一地址族一次机会。只有 IPv4 时也能切换到第二个地址。
    const alternate = records.find(record => record.family !== records[0].family);
    return [unique[0], alternate?.address ?? unique[1]].filter(Boolean);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

// 只并发建立 TLS。通过证书校验的首条连接交给 ImapFlow，其他连接不发送登录信息。
function firstSecureSocket(addresses, options, timeout, dial, preferred) {
  const { host, port, signal } = options;
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    let settled = false;
    let alternateTimer;
    const timer = setTimeout(() => finish(timeoutError()), timeout);
    const abort = () => finish(signal.reason);
    function finish(error, winner) {
      if (settled) return;
      settled = true;
      clearTimeout(alternateTimer);
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      for (const socket of sockets) if (socket !== winner) socket.destroy();
      if (error) reject(error);
      else resolve(winner);
    }
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    function start(address) {
      if (settled) return;
      let socket;
      try {
        socket = dial({ host: address, port, servername: host, rejectUnauthorized: true });
      } catch (error) {
        return finish(error);
      }
      sockets.add(socket);
      const failed = error => {
        if (settled || !sockets.delete(socket)) return;
        socket.destroy();
        const transient = canTryNext(error) || ['ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(error.code);
        if (transient && alternateTimer) {
          clearTimeout(alternateTimer);
          alternateTimer = null;
          start(addresses[1]);
        } else if (!sockets.size || !transient) finish(error);
      };
      socket.once('error', failed);
      socket.once('close', () => failed(Object.assign(new Error('IMAP connection closed'), { code: 'CONNECT_TIMEOUT' })));
      socket.once('secureConnect', () => {
        if (sockets.has(socket)) finish(null, socket);
      });
    }
    if (preferred && timeout > 300) {
      alternateTimer = setTimeout(() => {
        alternateTimer = null;
        start(addresses[1]);
      }, 120);
      start(addresses[0]);
    } else addresses.forEach(start);
  });
}

const recent = new Map();
const diagnostics = new Map();
export function connectionStats(id) { return diagnostics.get(id); }
export function removeStats(id) { diagnostics.delete(id); recent.delete(id); }

export function connectionIssue(error) {
  if (error?.authenticationFailed) return '认证失败';
  if (error?.code === 'GREETING_TIMEOUT') return '服务器问候超时';
  if (error?.stage === 'dns' || ['ENOTFOUND', 'EAI_AGAIN'].includes(error?.code)) return 'DNS 解析失败';
  if (/CERT|TLS|SSL/.test(error?.code || '')) return 'TLS 握手失败';
  if (error?.stage === 'tls') return error.code === 'CONNECT_TIMEOUT' ? 'TCP/TLS 连接超时' : 'TCP/TLS 连接失败';
  if (error?.stage === 'proxy' || error?.code === 'ProxyError') return '代理线路连接失败';
  return '';
}
export function forgetAddresses() { recent.clear(); diagnostics.clear(); }

export async function connectImap(options, createClient, resolve = lookup, dial = dialTls) {
  const { host, timeoutMs, signal } = options;
  const started = performance.now();
  const deadline = started + timeoutMs;
  const key = options.accountId || host;
  const gmail = host === 'imap.gmail.com' && options.secure && options.port === 993;
  const family = options.ip === 'ipv4' ? 4 : options.ip === 'ipv6' ? 6 : 0;
  const retries = options.retries ?? 0;
  const fallback = !options.proxy && options.fallbackProxy;
  const rounds = retries + 1 + Number(Boolean(fallback));
  const lastGood = recent.get(key);
  for (let round = 0; round < rounds; round++) {
    signal?.throwIfAborted();
    const last = round === rounds - 1;
    const proxy = (last && fallback) || options.proxy;
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw timeoutError();
    const budget = last ? remaining : Math.min(5000, Math.ceil(remaining / (rounds - round)));
    const end = performance.now() + budget;
    let socket, client;
    let stage = proxy ? 'proxy' : 'dns';
    const cancel = () => client?.close();
    try {
      let addresses = !proxy && (gmail || family) ? await preferredAddresses(host, budget, resolve, family, signal) : [];
      stage = proxy ? 'proxy' : 'connect';
      if (!addresses.length) addresses = [host];
      const preferred = !round && gmail && lastGood?.expires > Date.now() && addresses.includes(lastGood.address);
      if (preferred) {
        addresses.sort((a,b) => Number(b === lastGood.address) - Number(a === lastGood.address));
      }
      if (round && addresses.length > 1 && !gmail) addresses.reverse();
      signal?.throwIfAborted();
      const available = Math.ceil(end - performance.now());
      if (available <= 0) throw timeoutError();
      if (gmail && !proxy && options.retries !== 0 && addresses.length > 1) {
        stage = 'tls';
        socket = await firstSecureSocket(addresses, options, available, dial, preferred);
      }
      signal?.throwIfAborted();
      if (socket) stage = 'greeting';
      const address = socket ? host : addresses[0];
      client = createClient({
        ...options, host: address, proxy,
        ...(address !== host ? { servername: host } : {}),
        ...(socket ? { transport: { connect(_options, ready) {
          queueMicrotask(ready);
          return socket;
        } } } : {}),
        connectionTimeout: Math.max(1, Math.ceil(end - performance.now())),
      });
      client.on('error', () => client.close());
      signal?.addEventListener('abort', cancel, { once: true });
      await client.connect();
      signal?.throwIfAborted();
      if (gmail && !proxy && resolve === lookup) {
        recent.set(key, { address: socket?.remoteAddress || address, expires: Date.now() + 120000 });
      }
      if (options.accountId) {
        diagnostics.set(key, {
          elapsed: Math.round(performance.now() - started),
          route: proxy ? (options.proxy ? 'proxy' : 'fallback') : 'direct',
        });
      }
      return client;
    } catch (error) {
      if (error instanceof Error && !signal?.aborted && !error.authenticationFailed) error.stage = stage;
      client?.close();
      socket?.destroy();
      if (socket || last || !canTryNext(error)) {
        if (options.accountId && !signal?.aborted) {
          const previous = diagnostics.get(key);
          diagnostics.set(key, { ...previous, issue: connectionIssue(error) || '连接失败' });
        }
        throw error;
      }
      signal?.throwIfAborted();
      await delay(Math.min(200 * 2 ** round, Math.floor((deadline - performance.now()) / 8)), undefined, { signal });
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }
}
