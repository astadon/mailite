import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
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
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

fs.mkdirSync(resources, { recursive: true });

// 把 Node 服务端编译成单文件可执行程序，随应用一起分发，不依赖用户安装 Node。
run('bun', [
  'build', path.join(root, 'src', 'cli.js'), '--compile',
  ...(windows ? ['--target=bun-windows-x64-baseline'] : []),
  '--outfile', serverBinary,
], root);

run('cargo', ['tauri', 'build', ...(windows ? ['--target', target, '--bundles', 'nsis'] : [])], root);

const bundle = path.join(root, 'src-tauri', 'target', target || '', 'release', 'bundle');
console.log('打包完成：', path.join(bundle, windows ? 'nsis' : 'dmg'));
