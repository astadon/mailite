#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createInterface } from 'node:readline';

const DEFAULT_PORT = 3789;

export function parseArgs(argv) {
  const options = {
    port: DEFAULT_PORT,
    dataDir: undefined,
    publicDir: undefined,
    openBrowser: true,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      options.help = true;
      continue;
    }
    if (arg === '-v' || arg === '--version') {
      options.version = true;
      continue;
    }
    const separator = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = separator === -1 ? arg : arg.slice(0, separator);
    const inlineValue = separator === -1 ? undefined : arg.slice(separator + 1);

    if (name === '--no-open') {
      options.openBrowser = false;
      continue;
    }
    if (name === '--port') {
      options.port = parsePort(inlineValue ?? argv[++i]);
      continue;
    }
    if (name === '--data-dir') {
      const value = inlineValue ?? argv[++i];
      if (!value) throw new Error('--data-dir 需要一个目录路径。');
      options.dataDir = value;
      continue;
    }
    if (name === '--public-dir') {
      const value = inlineValue ?? argv[++i];
      if (!value) throw new Error('--public-dir 需要一个目录路径。');
      options.publicDir = value;
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }

  return options;
}

function parsePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('--port 必须是 1-65535 之间的整数。');
  }
  return port;
}

/** 按平台打开默认浏览器；失败不影响服务运行。 */
export function openBrowser(url, platform = process.platform) {
  let safeUrl;
  try {
    const parsed = new URL(url);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || /["&|<>^%\r\n]/.test(parsed.href)) {
      return;
    }
    safeUrl = parsed.href;
  } catch {
    return;
  }
  let file;
  let args;
  let extraOptions = {};

  if (platform === 'darwin') {
    file = 'open';
    args = [safeUrl];
  } else if (platform === 'win32') {
    file = 'cmd';
    args = ['/c', 'start', '""', safeUrl];
    extraOptions = { windowsVerbatimArguments: true };
  } else {
    file = 'xdg-open';
    args = [safeUrl];
  }

  try {
    const child = spawn(file, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      ...extraOptions,
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // 打开浏览器失败时保持服务可用。
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }

  if (options.help) {
    console.log('用法：mailite [--port <1-65535>] [--data-dir <目录>] [--public-dir <目录>] [--no-open]');
    return;
  }
  if (options.version) {
    const pkg = JSON.parse((await import('node:fs')).readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    console.log(`mailite ${pkg.version}`);
    return;
  }

  const root = fileURLToPath(new URL('../', import.meta.url));
  const args = ['run', '--locked', '--manifest-path', path.join(root, 'src-tauri/Cargo.toml'),
    '--', '--serve', String(options.port), path.resolve(options.publicDir || path.join(root,'public'))];
  const env = { ...process.env };
  if (options.dataDir) env.MAILITE_DATA_DIR = path.resolve(options.dataDir);
  const child = spawn('cargo', args, { env, stdio: ['ignore','pipe','inherit'] });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    console.log(line);
    const url = line.match(/^轻邮 Mailite 已启动：(http:\/\/127\.0\.0\.1:\d+\/?)$/)?.[1];
    if (url && options.openBrowser) openBrowser(url);
  });
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => child.kill(signal));
  try {
    await new Promise((resolve,reject) => {
      child.once('error', reject);
      child.once('exit', code => { process.exitCode = code ?? 0; resolve(); });
    });
  } finally {
    lines.close();
  }
}

const isMain = import.meta.main ?? (() => {
  try {
    return path.resolve(process.argv[1] || '') === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : '启动失败。');
    process.exitCode = 1;
  });
}
