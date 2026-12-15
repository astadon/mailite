import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resources = path.join(root, 'src-tauri', 'resources');
const serverBinary = path.join(resources, 'mailite-server');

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
run('bun', ['build', path.join(root, 'src', 'cli.js'), '--compile', '--outfile', serverBinary], root);

// Tauri 会把 public 与服务端二进制打进 Mailite.app / Mailite.dmg。
run('cargo', ['tauri', 'build'], root);

console.log('\n打包完成：');
console.log(path.join(root, 'src-tauri', 'target', 'release', 'bundle', 'macos', 'Mailite.app'));
console.log(path.join(root, 'src-tauri', 'target', 'release', 'bundle', 'dmg'));
