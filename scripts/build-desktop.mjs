import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resources = path.join(root, 'src-tauri', 'resources');
const windows = process.platform === 'win32' || process.argv.includes('--windows');
const target = windows ? (process.argv.includes('--gnu') ? 'x86_64-pc-windows-gnu' : 'x86_64-pc-windows-msvc') : null;
const serverBinary = path.join(resources, windows ? 'mailite-server.exe' : 'mailite-server');

function run(command, args, cwd) {
  console.log(`\n$ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error) {
    console.error(`无法执行 ${command}：${result.error.message}`);
    throw result.error;
  }
  if (result.status !== 0) throw new Error(command + ' 构建失败');
}

fs.mkdirSync(resources, { recursive: true });

// 把 Node 服务端编译成单文件可执行程序，随应用一起分发，不依赖用户安装 Node。
// Bun 会将部分依赖的绝对目录写进可执行文件。只复制构建所需的源码与依赖。
const tempRoot = process.platform === 'darwin' ? '/private/tmp' : os.tmpdir();
const staging = fs.mkdtempSync(path.join(tempRoot, 'mailite-build-'));
try {
  for (const name of ['package.json', 'src', 'public', 'node_modules']) {
    fs.cpSync(path.join(root, name), path.join(staging, name), { recursive: true, verbatimSymlinks: true });
  }
  run('bun', [
    'build', 'src/cli.js', '--compile',
    ...(windows ? ['--target=bun-windows-x64-baseline'] : []),
    '--outfile', serverBinary,
  ], staging);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}

if (process.argv.includes('--server-only')) process.exit(0);

// 隐去 Rust 依赖和项目源码路径中的本机用户名。
const remap = '--remap-path-prefix=' + os.homedir() + '=/build';
if (!(process.env.RUSTFLAGS || '').includes(remap)) {
  process.env.RUSTFLAGS = [process.env.RUSTFLAGS, remap].filter(Boolean).join(' ');
}

const args = ['tauri', 'build'];
if (windows) args.push('--target', target, '--bundles', 'nsis');
if (process.argv.includes('--updater')) {
  args.push('--config', JSON.stringify({ bundle: { createUpdaterArtifacts: true } }));
}
run('cargo', args, root);

const bundle = path.join(root, 'src-tauri', 'target', target || '', 'release', 'bundle');
console.log('打包完成：', path.join(bundle, windows ? 'nsis' : 'dmg'));
