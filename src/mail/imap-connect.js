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

export async function connectImap(options, createClient, resolve = lookup) {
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
  for (const [index, address] of addresses.entries()) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw timeoutError();
    const last = index === addresses.length - 1;
    const client = createClient({
      ...options, host: address,
      ...(address !== host ? { servername: host } : {}),
      connectionTimeout: last ? remaining : Math.min(5000, Math.ceil(remaining / 2)),
    });
    // ImapFlow 的 socket 可能在 connect 拒绝之后才报告关闭或错误。
    client.on('error', () => client.close());
    try {
      await client.connect();
      return client;
    } catch (error) {
      client.close();
      if (last || !canTryNext(error)) throw error;
    }
  }
}
