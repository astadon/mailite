import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const git = (...args) => execFileSync('git', args, {
  encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
});

const emailPattern = /[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/gi;
const noreply = /^(?:\d+\+)?[\w-]+@users\.noreply\.github\.com$/i;
const safeExample = /@(?:example\.(?:com|net|org)|[\w.-]+\.(?:test|invalid|example))$/i;
const mailFixtures = new Set(['a@b.com', 'user@qq.com', 'a@qq.com', 'user.name+tag@gmail.com']);

export function checkPath(file) {
  return /(?:^|\/)(?:\.env(?:\..+)?|key\.bin|config\.json|credentials\.json|id_(?:rsa|ed25519)|[^/]+\.(?:p12|pfx|key|pem|eml|mbox|sqlite3?))$/i.test(file);
}

export function checkLine(line, file) {
  const test = file.startsWith('test/');
  for (const email of line.match(emailPattern) || []) {
    if (noreply.test(email) || safeExample.test(email) || ((test || file === 'scripts/check-staged.mjs') && mailFixtures.has(email))) continue;
    if (/^\d+x\d+@2x\.png$/i.test(email)) continue;
    return '疑似个人邮箱';
  }
  if (/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/.test(line)) return '私钥';
  if (/(?:gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|sk-[\w-]{20,}|AKIA[A-Z0-9]{16}|AIza[\w-]{35}|xox[baprs]-[\w-]{10,})/.test(line)) return '访问令牌';
  if (/\b[a-z][\w+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/i.test(line)) return '含密码的连接地址';
  if (/(?:\/(?:Users|home)\/|[a-z]:[\\/]+Users[\\/]+)[\w.-]+[\\/]/i.test(line) &&
      !(test && /[\\/]alice[\\/]/.test(line))) return '个人目录路径';
  const literal = line.match(/(?:\b[\w-]*?(?:password|passwd|secret|token|api[_-]?key|auth[_-]?code)|\bpass|\bpwd|授权码|密码)["']?\s*[:=]\s*(?:["'`]([^"'`\r\n]+)["'`]|([^\s,;]+))/i);
  if (literal) {
    const value = literal[1] ?? literal[2];
    if (test && /^(?:test|fake|dummy|mock|example)[-_]/i.test(value)) return;
    if (literal[1] && !value.includes('${') && value.trim()) return '疑似明文凭据';
    if (/^(?:[A-Z_][A-Z0-9_]*\s*=|(?:密码|授权码)\s*[:=])/i.test(line.trim()) && /^[\w+/-]{8,}={0,2}$/.test(value)) return '疑似明文凭据';
    if (/^[\w+/-]{12,}={0,2}$/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value)) return '疑似明文凭据';
  }
}

function checkStaged() {
  let blocked = false;
  for (const role of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
    const email = git('var', role).match(/<([^>]+)>/)?.[1];
    if (!email || !noreply.test(email)) {
      console.error('请将本仓库的 Git 作者及提交者邮箱设为 GitHub 提供的 noreply 地址。');
      blocked = true;
      break;
    }
  }
  const diff = ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', '--diff-filter=ACMT'];
  const files = git(...diff, '--name-only', '-z').split('\0').filter(Boolean);
  for (const file of files) {
    const report = (reason, number) => {
      const name = file.replace(emailPattern, '[邮箱]').replace(/[\x00-\x1f]/g, '?');
      console.error(`${name}${number ? ':' + number : ''} — ${reason}`);
      blocked = true;
    };
    if (checkPath(file) || checkLine(file, file)) {
      report('文件名或类型可能包含隐私数据');
      continue;
    }
    let number = 0;
    const patch = git('--literal-pathspecs', ...diff, '--no-color', '--unified=0', '--', file);
    for (const line of patch.split('\n')) {
      const hunk = line.match(/^@@ .*?\+(\d+)/);
      if (hunk) number = Number(hunk[1]);
      else if (number && line.startsWith('+')) {
        const reason = checkLine(line.slice(1), file);
        if (reason) report(reason, number);
        number++;
      }
    }
  }
  if (blocked) {
    console.error('提交已拦截，请移除敏感信息或改用示例值后重新暂存。');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    checkStaged();
  } catch {
    console.error('无法完成暂存区隐私检查，已停止提交。请检查 Git 状态和暂存文件大小。');
    process.exitCode = 1;
  }
}
