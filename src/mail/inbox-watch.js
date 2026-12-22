import { monitorNetwork } from './network.js';
import { setTimeout as delay } from 'node:timers/promises';

// 每个账号一条只读连接，多个窗口共享。事件仅携带账户 ID 和数量。
export function createInboxHub(store, service, onNetworkChange) {
  let stopMonitor;
  const streams = new Map();
  const watches = new Map();

  const connected = new Map();
  function broadcast(event) {
    const line = JSON.stringify(event) + '\n';
    for (const res of streams.keys()) res.write(line);
  }

  async function run(id, signal) {
    let wait = 3000;
    while (!signal.aborted) {
      const started = Date.now();
      try {
        const supported = await service.watchInbox(id, signal, (count, ready) => {
          if (signal.aborted) return;
          connected.set(id, count);
          broadcast({ id, count, ready });
        });
        if (supported === false) return;
      } catch (error) {
        if (error?.authenticationFailed || signal.aborted) return;
      }
      if (signal.aborted) return;
      if (Date.now() - started > 60000) wait = 3000;
      if (connected.delete(id)) broadcast({ id, disconnected: true });
      await delay(wait, undefined, { signal }).catch(() => {});
      wait = Math.min(wait * 2, 120000);
    }
  }

  function sync(restart) {
    const settings = store.getPreferences().settings || {};
    const enabled = new Set(streams.size && settings.refresh !== 0
      ? store.listAccounts().filter(a => settings.profiles?.[a.id]?.sync !== false).map(a => a.id) : []);
    if (onNetworkChange && enabled.size && !stopMonitor) {
      stopMonitor = monitorNetwork(store, () => {
        onNetworkChange();
        sync(true);
        broadcast({ networkChanged: true });
      });
    } else if (!enabled.size && stopMonitor) {
      stopMonitor();
      stopMonitor = null;
    }
    for (const [id, controller] of watches) {
      if (!enabled.has(id) || restart === id || restart === true) {
        if (connected.delete(id)) broadcast({ id, disconnected: true });
        controller.abort();
        watches.delete(id);
      }
    }
    for (const id of enabled) {
      if (watches.has(id)) continue;
      const controller = new AbortController();
      watches.set(id, controller);
      void run(id, controller.signal);
    }
  }

  function subscribe(req, res) {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
    const heartbeat = setInterval(() => res.write('\n'), 20000);
    function unsubscribe() {
      if (!streams.delete(res)) return;
      clearInterval(heartbeat);
      req.off('aborted', unsubscribe);
      res.off('close', unsubscribe);
      if (!streams.size) sync();
    }
    streams.set(res, unsubscribe);
    req.once('aborted', unsubscribe);
    res.once('close', unsubscribe);
    res.write('\n');
    for (const [id,count] of connected) res.write(JSON.stringify({ id, count, ready: true }) + '\n');
    sync();
  }

  function close() {
    for (const [res, unsubscribe] of streams) {
      unsubscribe();
      res.end();
    }
  }
  return { subscribe, sync, close };
}
