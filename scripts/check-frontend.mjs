import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { shortcuts } from '../public/preferences.js';
import { SHORTCUT_EN_LABELS, hasTranslation } from '../public/interface-language.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const jsFiles = readdirSync(publicDir).filter((name) => name.endsWith('.js')).sort();
const jsSet = new Set(jsFiles);

const forbiddenSinks = [
  /\.\s*(?:innerHTML|outerHTML)\s*=/,
  /\.\s*insertAdjacentHTML\s*\(/,
  /\b(?:eval|Function)\s*\(/,
];

for (const name of jsFiles) {
  assert.match(name, /^[\w-]+\.js$/, `前端模块文件名必须扁平且仅含字母数字下划线连字符：${name}`);
  const fullPath = path.join(publicDir, name);
  const syntax = spawnSync(process.execPath, ['--check', fullPath], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, `${name} 语法检查失败：\n${syntax.stderr}`);

  const source = readFileSync(fullPath, 'utf8');
  for (const pattern of forbiddenSinks) {
    assert.equal(pattern.test(source), false, `${name} 包含禁止的 DOM/脚本注入写法：${pattern}`);
  }

  for (const match of source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
    const spec = match[1];
    assert.match(spec, /^\.\/[\w-]+\.js$/, `${name} 的相对导入必须指向 public 根目录单层模块：${spec}`);
    assert.ok(jsSet.has(spec.slice(2)), `${name} 引用了不存在的模块：${spec}`);
  }
}

for (const file of ['src/cli.js']) {
  const fullPath = path.join(root, file);
  const syntax = spawnSync(process.execPath, ['--check', fullPath], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, `${file} 语法检查失败：\n${syntax.stderr}`);
}

for (const key of Object.keys(shortcuts)) {
  assert.ok(SHORTCUT_EN_LABELS[key], `快捷键 ${key} 缺少英文标签`);
}

for (const required of [
  '欢迎使用轻邮 Mailite',
  '连接 QQ 邮箱、Gmail、网易 163 或 126 邮箱，在本地安全地收发邮件。凭据仅加密保存在本机。',
  'QQ 邮箱',
  '网易 163 邮箱',
  '网易 126 邮箱',
  '添加 QQ 邮箱',
  '添加 Gmail',
  '添加 163 邮箱',
  '添加 126 邮箱',
  '当前处于离线状态，仅可查看已缓存邮件',
]) {
  assert.ok(hasTranslation(required), `interface-language.js 缺少英文词条：${required}`);
}

console.log(`前端静态检查通过：已校验 ${jsFiles.length} 个模块、安全约束、相对导入与中英文词条。`);
