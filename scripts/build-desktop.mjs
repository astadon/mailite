import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const windows = process.platform === 'win32' || process.argv.includes('--windows');
const target = windows ? (process.argv.includes('--gnu') ? 'x86_64-pc-windows-gnu' : 'x86_64-pc-windows-msvc') : null;
function run(command, args, cwd) {
  console.log(`\n$ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error) {
    console.error(`无法执行 ${command}：${result.error.message}`);
    throw result.error;
  }
  if (result.status !== 0) throw new Error(command + ' 构建失败');
}

// 隐去 Rust 依赖和项目源码路径中的本机用户名。
const remap = '--remap-path-prefix=' + os.homedir() + '=/build';
if (!(process.env.RUSTFLAGS || '').includes(remap)) {
  process.env.RUSTFLAGS = [process.env.RUSTFLAGS, remap].filter(Boolean).join(' ');
}

const args = ['tauri', 'build'];
if (process.argv.includes('--app-only')) args.push('--bundles', 'app');
if (windows) args.push('--target', target, '--bundles', 'nsis');
if (process.argv.includes('--updater')) {
  args.push('--config', JSON.stringify({ bundle: { createUpdaterArtifacts: true } }));
}
run('cargo', args, root);

const bundle = path.join(root, 'src-tauri', 'target', target || '', 'release', 'bundle');
console.log('打包完成：', path.join(bundle, windows ? 'nsis' : process.argv.includes('--app-only') ? 'macos' : 'dmg'));
