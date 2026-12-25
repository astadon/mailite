import { api } from './api.js';
import { ui } from './interface-language.js';
import { quietNow } from './preferences.js';
import { fromLabel, displaySubject } from './mail-format.js';

/** 桌面端统一走本地 Rust 通知服务（支持 macOS / Windows / Linux），浏览器模式走 Web Notification。 */
function usesNativeNotificationService() {
  return Boolean(window.__TAURI_INTERNALS__?.invoke);
}

export function notificationSupported() {
  return usesNativeNotificationService() || typeof window.Notification === 'function';
}

async function currentNotificationPermission() {
  if (!notificationSupported()) return 'unsupported';
  if (usesNativeNotificationService()) return 'granted';
  return window.Notification.permission;
}

async function requestNotificationPermission() {
  if (!notificationSupported()) return 'unsupported';
  if (usesNativeNotificationService()) return 'granted';
  try {
    const result = await window.Notification.requestPermission();
    return result === 'granted' || result === 'denied' ? result : 'default';
  } catch {
    return 'denied';
  }
}

async function sendSystemNotification({ title, body }) {
  if (usesNativeNotificationService()) {
    try {
      await api.sendNotification({ title, body });
    } catch {
      // 通知失败不应影响邮件操作。
    }
    return;
  }
  if (!notificationSupported()) return;
  try {
    const notice = new window.Notification(title, { body, silent: true });
    notice.onclick = () => {
      window.focus();
      notice.close?.();
    };
  } catch {
    // 通知失败不应影响邮件操作。
  }
}

/** 从文件夹列表里取收件箱未读数，供当前账户与后台轮询共用。 */
export function inboxUnreadFromFolders(folders) {
  const inbox = (Array.isArray(folders) ? folders : []).find((folder) => {
    const specialUse = String(folder?.specialUse || '').toLowerCase();
    return specialUse === '\\inbox' || String(folder?.path || '').toUpperCase() === 'INBOX';
  });
  return Number.isFinite(inbox?.unread) ? inbox.unread : 0;
}

export function playMailSound() {
  try {
    const audio = new AudioContext();
    const tone = audio.createOscillator();
    const gain = audio.createGain();
    tone.frequency.value = 740;
    gain.gain.setValueAtTime(0.08, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.3);
    tone.connect(gain).connect(audio.destination);
    tone.onended = () => audio.close();
    tone.start();
    tone.stop(audio.currentTime + 0.32);
  } catch {
    /* 系统禁用音频时仍显示通知 */
  }
}

export function createNotificationManager({
  els,
  state,
  prefs,
  inboxUnreadSnapshot,
  accountRows,
  syncInboxStream,
  cancelInboxPoll,
  updateAccountUnreadBadge,
  updateDock,
  loadFolders,
  pollAccountInboxes,
  toast,
}) {
  let notifyEnabled = false;

  async function initNotifications(storedPreference) {
    if (!notificationSupported()) {
      els.notifyBtn.hidden = true;
      return;
    }
    const permission = await currentNotificationPermission();
    els.notifyBtn.hidden = permission === 'unsupported';
    // 用户明确关闭过则保持关闭；否则系统权限已授予时默认开启。
    notifyEnabled = storedPreference !== false && permission === 'granted';
    updateNotifyButton();
  }

  function updateNotifyButton() {
    syncInboxStream();
    if (els.notifyBtn.hidden) return;
    els.notifyBtn.classList.toggle('is-on', notifyEnabled);
    els.notifyBtn.setAttribute('aria-pressed', String(notifyEnabled));
    const label = notifyEnabled ? '已开启新邮件系统通知，点击关闭' : '开启新邮件系统通知';
    els.notifyBtn.setAttribute('aria-label', ui(label));
    els.notifyBtn.title = ui(label);
  }

  async function saveNotificationPreference(notifications) {
    try {
      await api.updatePreferences({ notifications });
      return true;
    } catch {
      notifyEnabled = !notifications;
      updateNotifyButton();
      toast('通知偏好保存失败，请重试。', 'error');
      return false;
    }
  }

  async function toggleNotifications() {
    if (!notificationSupported()) {
      toast('当前环境不支持系统通知。', 'error');
      return;
    }
    if (notifyEnabled) {
      notifyEnabled = false;
      cancelInboxPoll();
      updateNotifyButton();
      if (!(await saveNotificationPreference(false))) return;
      toast('已关闭新邮件系统通知');
      return;
    }

    let permission = await currentNotificationPermission();
    if (permission !== 'granted') permission = await requestNotificationPermission();
    if (permission !== 'granted') {
      toast('系统通知权限未授予，请在系统设置中允许 Mailite 通知。', 'error');
      return;
    }

    notifyEnabled = true;
    updateNotifyButton();
    if (!(await saveNotificationPreference(true))) return;
    // 开启后的第一轮刷新只记录当前未读，避免把历史未读当成新邮件。
    inboxUnreadSnapshot.clear();
    for (const id of accountRows.keys()) updateAccountUnreadBadge(id);
    await Promise.all([loadFolders({ silent: true }), pollAccountInboxes()]);
    await sendSystemNotification({
      title: '轻邮 Mailite',
      body: '已开启新邮件系统通知，新邮件到达时会在这里提醒你。',
    });
    toast('已开启新邮件系统通知', 'success');
  }

  /** 记录账户收件箱未读数；相较上次增加时按需发送系统通知，并同步账户徽标。 */
  function trackInboxUnread(accountId, unread, { notify = true } = {}) {
    const previous = inboxUnreadSnapshot.get(accountId);
    inboxUnreadSnapshot.set(accountId, unread);
    if (previous !== unread) {
      updateAccountUnreadBadge(accountId);
      updateDock();
    }
    if (!notify || !notifyEnabled || typeof previous !== 'number' || unread <= previous) return;
    void notifyNewInboxMail(accountId, unread - previous);
  }

  /** 读取最新邮件的发件人与主题并发送通知；摘要读取失败时只提示数量。 */
  async function notifyNewInboxMail(accountId, delta) {
    if (!notifyEnabled || delta <= 0) return;
    const account = state.accounts.find((item) => item.id === accountId);
    const allowed = () =>
      notifyEnabled &&
      state.accounts.includes(account) &&
      !quietNow(prefs) &&
      prefs.profiles[accountId]?.notify !== false &&
      (!document.hidden || prefs.background);
    if (!allowed()) return;
    const details = () =>
      !prefs.privateNotice && (prefs.showFrom || prefs.showSubject || prefs.showPreview);
    let messages = [];
    if (details()) {
      try {
        const data = await api.listMessages(accountId, {
          folder: 'INBOX',
          page: 1,
          pageSize: Math.min(delta, 3),
          sync: prefs.showPreview ? undefined : {},
        });
        messages = data.messages.filter((m) => !m.seen).slice(0, 3);
      } catch {
        /* 只显示数量 */
      }
    }
    if (!allowed()) return;
    const label = prefs.privateNotice ? '' : ' · ' + (account.label || account.email);
    const title = (delta === 1 ? '新邮件' : delta + ' 封新邮件') + label;
    const body =
      (details() &&
        messages
          .map((m) =>
            [
              prefs.showFrom && fromLabel(m.from),
              prefs.showSubject && displaySubject(m.subject),
              prefs.showPreview && m.snippet,
            ]
              .filter(Boolean)
              .join('：'),
          )
          .join('\n')) ||
      '收件箱有新的未读邮件，回到轻邮查看。';
    if (prefs.sound) playMailSound();
    await sendSystemNotification({ title, body });
  }

  return {
    notificationSupported,
    isNotifyEnabled: () => notifyEnabled,
    initNotifications,
    updateNotifyButton,
    toggleNotifications,
    trackInboxUnread,
    notifyNewInboxMail,
  };
}
