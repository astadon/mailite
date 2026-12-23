import { execFile } from 'node:child_process';

const MAX_TITLE_LENGTH = 120;
const MAX_BODY_LENGTH = 500;

/** 清理通知文本并限制长度，避免把超长内容传给系统命令。 */
export function sanitizeNotification(input = {}) {
  const title = String(input.title || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE_LENGTH);
  const body = String(input.body || '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, MAX_BODY_LENGTH);
  if (!title) throw new Error('通知标题不能为空。');
  return { title, body };
}

/**
 * 通过系统自带命令发送桌面通知。
 * macOS 的未签名应用无法直接使用通知中心，改用 osascript（显示为「脚本编辑器」）；
 * Linux 使用 notify-send。命令参数直接传递，不经过 shell。
 */
export function sendNativeNotification(payload, { platform = process.platform, execFileImpl = execFile } = {}) {
  let notification;
  try {
    notification = sanitizeNotification(payload);
  } catch {
    return { sent: false, reason: 'invalid' };
  }

  if (platform === 'darwin') {
    const script = [
      'on run argv',
      'display notification (item 2 of argv) with title (item 1 of argv)',
      'end run',
    ].join('\n');
    execFileImpl('osascript', ['-e', script, notification.title, notification.body], () => {});
    return { sent: true };
  }

  if (platform === 'linux') {
    execFileImpl('notify-send', [notification.title, notification.body], () => {});
    return { sent: true };
  }

  return { sent: false, reason: 'unsupported' };
}
