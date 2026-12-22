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

async function preferredAddresses(host, timeoutMs, resolve, family) {
  let timer;
  try {
    const records = await Promise.race([
      resolve(host, { all: true }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError()), timeoutMs); }),
    ]);
    if (family) records.sort((a,b) => Number(b.family === family) - Number(a.family === family));
    const unique = [...new Set(records.map(record => record.address))];
    // 双栈时给另一地址族一次机会。只有 IPv4 时也能切换到第二个地址。
    const alternate = records.find(record => record.family !== records[0].family);
    return [unique[0], alternate?.address ?? unique[1]].filter(Boolean);
  } finally {
    clearTimeout(timer);
  }
}

// 只并发建立 TLS。通过证书校验的首条连接交给 ImapFlow，其他连接不发送登录信息。
function firstSecureSocket(addresses, options, timeout, dial) {
  const { host, port, signal } = options;
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    let settled = false;
    const timer = setTimeout(() => finish(timeoutError()), timeout);
    const abort = () => finish(signal.reason);
    function finish(error, winner) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      for (const socket of sockets) if (socket !== winner) socket.destroy();
      if (error) reject(error);
      else resolve(winner);
    }
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    for (const address of addresses) {
      let socket;
      try {
        socket = dial({ host: address, port, servername: host, rejectUnauthorized: true });
      } catch (error) {
        finish(error);
        break;
      }
      sockets.add(socket);
      const failed = error => {
        if (settled || !sockets.delete(socket)) return;
        socket.destroy();
        const transient = canTryNext(error) || ['ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(error.code);
        if (!sockets.size || !transient) finish(error);
      };
      socket.once('error', failed);
      socket.once('close', () => failed(Object.assign(new Error('IMAP connection closed'), { code: 'CONNECT_TIMEOUT' })));
      socket.once('secureConnect', () => {
        if (sockets.has(socket)) finish(null, socket);
      });
    }
  });
}

export async function connectImap(options, createClient, resolve = lookup, dial = dialTls) {
  const { host, timeoutMs } = options;
  const deadline = performance.now() + timeoutMs;
  const gmail = host === 'imap.gmail.com' && options.secure && options.port === 993;
  const family = options.ip === 'ipv4' ? 4 : options.ip === 'ipv6' ? 6 : 0;
  const addresses = !options.proxy && (gmail || family) ? await preferredAddresses(host, timeoutMs, resolve, family) : [];
  if (!addresses.length) addresses.push(host);
  if (options.retries != null) {
    const pool = addresses.slice();
    addresses.length = 0;
    for (let i = 0; i <= options.retries; i++) addresses.push(pool[i % pool.length]);
  }
  for (let index = 0; index < addresses.length; index++) {
    options.signal?.throwIfAborted();
    const address = addresses[index];
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw timeoutError();
    const parallel = gmail && !options.proxy && index + 1 < addresses.length && addresses[index + 1] !== address;
    if (parallel) index++;
    const last = index === addresses.length - 1;
    const budget = last ? remaining : Math.min(5000, Math.ceil(remaining / 2));
    let socket, client;
    const cancel = () => client?.close();
    try {
      if (parallel) {
        socket = await firstSecureSocket([address, addresses[index]], options, budget, dial);
      }
      options.signal?.throwIfAborted();
      client = createClient({
        ...options, host: socket ? host : address,
        ...(!socket && address !== host ? { servername: host } : {}),
        ...(socket ? { transport: { connect(_options, ready) {
          queueMicrotask(ready);
          return socket;
        } } } : {}),
        connectionTimeout: socket ? Math.max(1, Math.ceil(deadline - performance.now())) : budget,
      });
      client.on('error', () => client.close());
      options.signal?.addEventListener('abort', cancel, { once: true });
      await client.connect();
      options.signal?.throwIfAborted();
      return client;
    } catch (error) {
      client?.close();
      socket?.destroy();
      if (socket || last || !canTryNext(error)) throw error;
    } finally {
      options.signal?.removeEventListener('abort', cancel);
    }
  }
}
