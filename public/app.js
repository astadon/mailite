import { api, attachmentUrl, initSession, rawMessageUrl } from './api.js';
import {
  applyContact,
  matchContacts,
  mergeContacts,
  parseContact,
  parseRecipientText,
  splitRecipientInput,
} from './contacts.js';
import { splitLinks } from './linkify.js';

const PROVIDERS = {
  qq: {
    label: 'QQ 邮箱',
    badge: 'QQ',
    imap: { host: 'imap.qq.com', port: 993, secure: true },
    smtp: { host: 'smtp.qq.com', port: 465, secure: true },
    secretLabel: '授权码',
    secretPlaceholder: 'QQ 邮箱授权码（不是 QQ 密码）',
    hint: '请先在 QQ 邮箱网页版「设置 → 账户」中开启 IMAP/SMTP 服务，并使用系统生成的授权码。',
  },
  gmail: {
    label: 'Gmail',
    badge: 'G',
    imap: { host: 'imap.gmail.com', port: 993, secure: true },
    smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
    secretLabel: '应用专用密码',
    secretPlaceholder: 'Google 16 位应用专用密码',
    hint: '请先开启 Google 两步验证，再在「安全性 → 应用专用密码」中生成 16 位密码。',
  },
  custom: {
    label: '自定义',
    badge: '自定',
    imap: null,
    smtp: null,
    secretLabel: '密码或授权码',
    secretPlaceholder: '邮箱密码或授权码',
    hint: '请向邮箱服务商确认 IMAP/SMTP 服务器地址、端口与加密方式，并确认服务已开启。',
  },
};

const GMAIL_LINKS = {
  security: 'https://myaccount.google.com/security',
  appPasswords: 'https://myaccount.google.com/apppasswords',
  imapSettings: 'https://mail.google.com/mail/u/0/#settings/fwdandpop',
};

// 账户分组顺序：同类型邮箱始终挨在一起。
const ACCOUNT_PROVIDER_ORDER = ['gmail', 'qq', 'custom'];
const ACCOUNT_GROUP_LABELS = {
  gmail: 'Gmail',
  qq: 'QQ 邮箱',
  custom: '自定义邮箱',
};

const SPECIAL_FOLDER_LABELS = {
  '\\inbox': '收件箱',
  '\\sent': '已发送',
  '\\drafts': '草稿箱',
  '\\trash': '废件箱',
  '\\junk': '垃圾邮件',
  '\\spam': '垃圾邮件',
  '\\all': '全部邮件',
  '\\archive': '归档',
  '\\flagged': '星标邮件',
};

const MAX_ATTACHMENTS = 3;
const MAX_ATTACHMENT_TOTAL = 10 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 1024 * 1024;
const MAX_TEXT_PREVIEW_CHARS = 200_000;
const IMAGE_PREVIEW_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp']);
const TEXT_PREVIEW_TYPES = new Set([
  'text/plain',
  'text/csv',
  'text/markdown',
  'text/x-markdown',
  'application/json',
  'application/xml',
  'text/xml',
]);
const NARROW_QUERY = '(max-width: 900px)';
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const IS_MAC = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

const state = {
  accounts: [],
  currentAccountId: null,
  folders: [],
  folderError: '',
  currentFolder: 'INBOX',
  messages: [],
  page: 1,
  pageSize: 20,
  hasMore: false,
  total: 0,
  search: '',
  unreadOnly: false,
  flaggedOnly: false,
  selectedUid: null,
  checkedUids: new Set(),
  currentMessage: null,
  loadingMessages: false,
  loadingFolders: false,
  activeUid: null,
};

const els = {};
let messagesRequestId = 0;
let foldersRequestId = 0;
let messageRequestId = 0;
let flagMutationVersion = 0;
let flagMutationsInFlight = 0;
let lastFlagMutationAt = 0;
let searchTimer = null;
let activeIframeObserver = null;
let mailBodySequence = 0;
let fieldCounter = 0;
let lastInboxUnread = null;
let lastAutoRefreshAt = 0;
let autoRefreshInFlight = false;
let autoRefreshTimer = null;
let notifyEnabled = false;
const inboxUnreadSnapshot = new Map();
let accountOrder = [];
let draggingAccountId = null;
const modalStack = [];
let accountMenu = null;
let accountMenuAnchor = null;
let activeDraftFlush = null;

init();

async function init() {
  cacheElements();
  bindEvents();
  updateFilterToggles();
  initSession();
  startAutoRefresh();
  await initSettings();
  loadAccounts();
}

function cacheElements() {
  const ids = [
    'app',
    'sidebar',
    'sidebar-toggle',
    'drawer-backdrop',
    'search-input',
    'search-clear',
    'select-all',
    'mark-all-read',
    'unread-toggle',
    'flagged-toggle',
    'refresh-btn',
    'notify-btn',
    'compose-btn',
    'account-list',
    'folder-list',
    'folder-status',
    'folder-title',
    'list-account',
    'list-account-badge',
    'list-account-email',
    'list-meta',
    'batch-bar',
    'batch-count',
    'batch-star',
    'batch-move',
    'list-status',
    'message-list',
    'list-empty',
    'load-more',
    'load-more-btn',
    'load-more-status',
    'reader',
    'onboarding',
    'modal-root',
    'toasts',
  ];
  for (const id of ids) els[toCamel(id)] = document.getElementById(id);
}

function toCamel(id) {
  return id.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
}

function bindEvents() {
  els.refreshBtn.addEventListener('click', refreshAll);
  els.composeBtn.addEventListener('click', () => openCompose());
  els.sidebarToggle.addEventListener('click', () => els.app.classList.toggle('show-sidebar'));
  els.drawerBackdrop.addEventListener('click', closeSidebar);

  // 账户拖动排序：仅允许在同一服务商分组内调整。
  els.accountList.addEventListener('dragstart', handleAccountDragStart);
  els.accountList.addEventListener('dragover', handleAccountDragOver);
  els.accountList.addEventListener('dragleave', handleAccountDragLeave);
  els.accountList.addEventListener('drop', handleAccountDrop);
  els.accountList.addEventListener('dragend', clearAccountDragState);

  els.searchInput.addEventListener('input', () => {
    els.searchClear.hidden = !els.searchInput.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => applySearch(els.searchInput.value), 400);
  });
  els.searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      clearTimeout(searchTimer);
      applySearch(els.searchInput.value);
    }
  });

  els.batchMove.addEventListener('change', () => {
    if (els.batchMove.value) batchMoveMessages(els.batchMove.value);
  });

  els.selectAll.addEventListener('change', () => {
    if (els.selectAll.checked) {
      selectAllLoaded();
    } else {
      clearSelection();
    }
  });

  els.messageList.addEventListener('scroll', scheduleAutoLoadMore, { passive: true });

  document.addEventListener('click', handleDelegatedClick);
  document.addEventListener('keydown', handleKeydown);

  // 页面隐藏或关闭前立即落草稿，避免 400ms 防抖窗口内丢失最后输入。
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') activeDraftFlush?.();
  });
  window.addEventListener('pagehide', () => activeDraftFlush?.());

  const narrow = window.matchMedia(NARROW_QUERY);
  if (typeof narrow.addEventListener === 'function') {
    narrow.addEventListener('change', (event) => {
      if (!event.matches) els.app.classList.remove('show-reader', 'show-sidebar');
    });
  }
}

function handleKeydown(event) {
  if (event.key === 'Escape') {
    if (accountMenu) {
      closeAccountMenu();
      event.preventDefault();
      return;
    }
    if (dismissTopModal()) {
      event.preventDefault();
      return;
    }
    if (document.activeElement === els.searchInput && els.searchInput.value) {
      clearSearch();
      event.preventDefault();
      return;
    }
    if (els.app.classList.contains('show-sidebar')) {
      closeSidebar();
      event.preventDefault();
      return;
    }
    if (state.checkedUids.size > 0) {
      clearSelection();
      event.preventDefault();
    }
    return;
  }

  const target = event.target;
  const typing =
    target instanceof HTMLElement &&
    (target.matches('input, textarea, select') || target.isContentEditable);
  const hasModal = Boolean(document.querySelector('.modal-overlay'));

  // 列表视图下 ⌘/Ctrl + A 全选已加载邮件；输入框与弹窗内保留系统行为。
  if (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !typing &&
    !hasModal &&
    !state.currentMessage &&
    event.key.toLowerCase() === 'a'
  ) {
    event.preventDefault();
    selectAllLoaded();
    return;
  }

  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (typing || hasModal) return;

  if (event.key === '?') {
    event.preventDefault();
    openShortcutsHelp();
    return;
  }
  if (event.key === '/') {
    event.preventDefault();
    els.searchInput.focus();
    return;
  }
  if (event.key.toLowerCase() === 'c') {
    event.preventDefault();
    openCompose();
    return;
  }
  const key = event.key.toLowerCase();
  // Shift+I / Shift+U 切换已读状态：阅读中作用于当前邮件，列表中作用于高亮邮件。
  if (event.shiftKey && (key === 'i' || key === 'u')) {
    event.preventDefault();
    setActiveSeen(key === 'i');
    return;
  }
  // 其余单键快捷键不响应 Shift，避免 Shift+R 等误触。
  if (event.shiftKey) return;
  if (key === 'j' || key === 'k' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const direction = key === 'j' || event.key === 'ArrowDown' ? 1 : -1;
    // 阅读中直接切换上/下一封；列表状态下仅移动高亮。
    if (state.currentMessage) {
      navigateMessage(direction);
    } else {
      moveActiveMessage(direction);
    }
    return;
  }
  if (
    event.key === 'Enter' &&
    state.activeUid &&
    !(target instanceof HTMLElement && target.closest('button, a, [role="button"]'))
  ) {
    event.preventDefault();
    openMessage(state.activeUid);
    return;
  }
  if (key === 'u' && state.currentMessage) {
    event.preventDefault();
    closeReader();
    return;
  }
  // S 切换星标：阅读中作用于当前邮件，列表中作用于高亮邮件。
  if (key === 's') {
    event.preventDefault();
    if (state.currentMessage) {
      toggleStar();
    } else if (state.activeUid || state.selectedUid) {
      toggleRowStar(state.activeUid ?? state.selectedUid);
    }
    return;
  }
  if (!state.currentMessage) return;
  if (event.key.toLowerCase() === 'r') {
    event.preventDefault();
    openCompose({ replyTo: state.currentMessage, mode: 'reply' });
  } else if (event.key.toLowerCase() === 'a') {
    event.preventDefault();
    openCompose({ replyTo: state.currentMessage, mode: 'reply-all' });
  } else if (event.key.toLowerCase() === 'f') {
    event.preventDefault();
    openCompose({ replyTo: state.currentMessage, mode: 'forward' });
  } else if (event.key.toLowerCase() === 'p') {
    event.preventDefault();
    openPrintPreview(state.currentMessage);
  }
}

/** 快捷键切换已读状态：阅读中作用于当前邮件，列表中作用于高亮邮件。 */
function setActiveSeen(seen) {
  if (state.currentMessage) {
    if (state.currentMessage.seen !== seen) toggleSeen();
    return;
  }
  const uid = state.activeUid ?? state.selectedUid;
  if (!uid) return;
  const message = state.messages.find((item) => item.uid === uid);
  if (!message || message.seen === seen) return;
  toggleRowSeen(uid);
}

async function handleDelegatedClick(event) {
  const target = event.target.closest('[data-action]');
  // 点击菜单以外的任何位置都先收起账户菜单；点击「⋯」本身则由下方逻辑切换。
  if (accountMenu && !(target && target.dataset.action === 'open-account-menu')) {
    closeAccountMenu();
  }
  if (!target || target.disabled) return;
  const action = target.dataset.action;

  switch (action) {
    case 'open-add-account':
      openAccountModal(target.dataset.provider || '');
      break;
    case 'select-account':
      await selectAccount(target.dataset.id);
      break;
    case 'test-account':
      await testAccount(target.dataset.id, target);
      break;
    case 'edit-account': {
      const account = state.accounts.find((item) => item.id === target.dataset.id);
      if (account) openAccountModal(account.provider, account);
      break;
    }
    case 'delete-account':
      await removeAccount(target.dataset.id);
      break;
    case 'move-account-up':
      moveAccountWithinGroup(target.dataset.id, -1);
      break;
    case 'move-account-down':
      moveAccountWithinGroup(target.dataset.id, 1);
      break;
    case 'select-folder':
      await selectFolder(target.dataset.path);
      break;
    case 'open-message':
      await openMessage(Number(target.dataset.uid));
      break;
    case 'retry-open-message':
      if (state.selectedUid) await openMessage(state.selectedUid);
      break;
    case 'first-page':
      await loadMessages({ page: 1 });
      break;
    case 'clear-search':
      clearSearch();
      break;
    case 'search-all-folders':
      await searchAllFolders();
      break;
    case 'clear-filters':
      state.unreadOnly = false;
      state.flaggedOnly = false;
      updateFilterToggles();
      await loadMessages({ page: 1 });
      break;
    case 'load-more':
      await loadMoreMessages();
      break;
    case 'retry-load':
      await loadMessages({ page: 1 });
      break;
    case 'retry-folders':
      await loadFolders();
      break;
    case 'retry-accounts':
      await loadAccounts();
      break;
    case 'reply':
      if (state.currentMessage) openCompose({ replyTo: state.currentMessage, mode: 'reply' });
      break;
    case 'reply-all':
      if (state.currentMessage) openCompose({ replyTo: state.currentMessage, mode: 'reply-all' });
      break;
    case 'forward':
      if (state.currentMessage) openCompose({ replyTo: state.currentMessage, mode: 'forward' });
      break;
    case 'print-message':
      if (state.currentMessage) openPrintPreview(state.currentMessage);
      break;
    case 'prev-message':
      await navigateMessage(-1);
      break;
    case 'next-message':
      await navigateMessage(1);
      break;
    case 'toggle-star':
      await toggleStar();
      break;
    case 'toggle-row-star':
      await toggleRowStar(Number(target.dataset.uid), target);
      break;
    case 'toggle-row-seen':
      await toggleRowSeen(Number(target.dataset.uid), target);
      break;
    case 'toggle-seen':
      await toggleSeen();
      break;
    case 'delete-message':
      await deleteCurrentMessage();
      break;
    case 'show-images':
      await reloadWithRemoteImages();
      break;
    case 'back-to-list':
      closeReader();
      break;
    case 'scroll-reader-top':
      els.reader.scrollTo({ top: 0, behavior: 'smooth' });
      break;
    case 'mark-all-read':
      await markAllRead();
      break;
    case 'toggle-unread-only':
      await toggleUnreadOnly();
      break;
    case 'toggle-flagged-only':
      await toggleFlaggedOnly();
      break;
    case 'toggle-notifications':
      await toggleNotifications();
      break;
    case 'open-shortcuts-help':
      openShortcutsHelp();
      break;
    case 'open-gmail-guide':
      openGmailGuide();
      break;
    case 'open-account-menu': {
      const menuAccountId = target.dataset.id;
      if (accountMenu && accountMenu.dataset.accountId === menuAccountId) {
        closeAccountMenu();
      } else {
        openAccountMenu(target, menuAccountId);
      }
      break;
    }
    case 'toggle-select-message': {
      const uid = Number(target.dataset.uid);
      if (target.checked) state.checkedUids.add(uid);
      else state.checkedUids.delete(uid);
      target.closest('li')?.classList.toggle('is-checked', target.checked);
      updateBatchBar();
      break;
    }
    case 'batch-read':
      await batchSetSeen(true);
      break;
    case 'batch-unread':
      await batchSetSeen(false);
      break;
    case 'batch-star':
      await batchToggleStar();
      break;
    case 'batch-delete':
      await batchDeleteMessages();
      break;
    case 'batch-clear':
      clearCheckedUids();
      break;
    case 'preview-attachment':
      await previewAttachment({
        folder: target.dataset.folder,
        uid: Number(target.dataset.uid),
        index: Number(target.dataset.index),
        filename: target.dataset.filename,
        contentType: target.dataset.contentType,
        size: Number(target.dataset.size) || 0,
      });
      break;
    default:
      break;
  }
}

/* ---------------- 账户与文件夹 ---------------- */

async function loadAccounts({ selectId = null } = {}) {
  try {
    const data = await api.listAccounts();
    state.accounts = Array.isArray(data?.accounts) ? data.accounts : [];
    // 清理已删除账户的未读缓存，避免留下无主数据。
    const accountIds = new Set(state.accounts.map((account) => account.id));
    for (const id of [...inboxUnreadSnapshot.keys()]) {
      if (!accountIds.has(id)) inboxUnreadSnapshot.delete(id);
    }
    renderAccounts();

    if (state.accounts.length === 0) {
      state.currentAccountId = null;
      state.folders = [];
      state.messages = [];
      state.currentMessage = null;
      state.selectedUid = null;
      state.total = 0;
      state.hasMore = false;
      state.folderError = '';
      updateDraftIndicator();
      renderFolders();
      clearReader();
      showOnboarding(true);
      resetList();
      return;
    }

    showOnboarding(false);
    const preferred =
      (selectId && state.accounts.some((item) => item.id === selectId) && selectId) ||
      (state.currentAccountId && state.accounts.some((item) => item.id === state.currentAccountId)
        ? state.currentAccountId
        : state.accounts[0].id);
    await selectAccount(preferred);
    // 其余账户的收件箱未读数在后台补齐，账户徽标无需等下一轮自动刷新。
    void pollAccountInboxes();
  } catch (error) {
    showOnboarding(false);
    els.composeBtn.disabled = state.accounts.length === 0;
    if (!state.currentAccountId) {
      resetList();
      showListError(`无法加载账户：${error.message}`, 'retry-accounts');
    }
    toast(`账户加载失败：${error.message}`, 'error');
  }
}

async function selectAccount(accountId) {
  if (!accountId) return;
  const account = state.accounts.find((item) => item.id === accountId);
  if (!account) return;

  state.currentAccountId = accountId;
  updateDraftIndicator();
  // 恢复上次浏览的文件夹；不存在时回落到收件箱。
  state.currentFolder = loadFolderPreference(accountId) || 'INBOX';
  state.folders = [];
  state.folderError = '';
  state.search = '';
  state.page = 1;
  state.selectedUid = null;
  state.currentMessage = null;
  state.total = 0;
  state.hasMore = false;
  lastInboxUnread = null;
  updateDocumentTitle();
  els.searchInput.value = '';
  els.searchClear.hidden = true;
  closeSidebar();
  closeReader();
  renderAccounts();
  resetList();
  // 文件夹列表与邮件列表是两次网络请求，先展示列表骨架，避免中间出现空白列表。
  renderListSkeleton();
  renderFolders();
  updateFolderTitle();

  await loadFolders();
  if (!state.folders.some((folder) => folder.path === state.currentFolder)) {
    state.currentFolder = 'INBOX';
    saveFolderPreference(accountId, 'INBOX');
    renderFolders();
    updateFolderTitle();
  }
  await loadMessages({ page: 1 });
}

/** 记录每个账户最近浏览的文件夹，刷新或切换账户后恢复。 */
function loadFolderPreference(accountId) {
  if (!accountId) return '';
  try {
    return localStorage.getItem(`mailite:folder:${accountId}`) || '';
  } catch {
    return '';
  }
}

function saveFolderPreference(accountId, folderPath) {
  if (!accountId || !folderPath) return;
  try {
    localStorage.setItem(`mailite:folder:${accountId}`, folderPath);
  } catch {
    // 隐私模式下写入失败时忽略。
  }
}

async function loadFolders({ silent = false } = {}) {
  const accountId = state.currentAccountId;
  if (!accountId) return;
  const requestId = ++foldersRequestId;
  const flagVersion = flagMutationVersion;
  state.loadingFolders = true;
  if (!silent) {
    els.folderStatus.textContent = '加载中…';
    // 还没有文件夹数据时立即切换到骨架，避免先闪一下空状态。
    if (state.folders.length === 0) renderFolders();
  }
  try {
    const data = await api.listFolders(accountId);
    if (requestId !== foldersRequestId || accountId !== state.currentAccountId) return;
    // 静默刷新期间若刚改过标志位，丢弃旧快照，避免未读数回退。
    if (silent && flagVersion !== flagMutationVersion) return;
    const previousUnread = lastInboxUnread;
    state.folders = Array.isArray(data?.folders) ? data.folders : [];
    state.folderError = '';
    renderFolders();
    updateFolderTitle();
    const unread = inboxUnreadCount();
    updateDocumentTitle();
    if (previousUnread !== null && unread > previousUnread) {
      toast(`收到 ${unread - previousUnread} 封新邮件`, 'success');
    }
    lastInboxUnread = unread;
    trackInboxUnread(accountId, unread);
  } catch (error) {
    if (requestId !== foldersRequestId || accountId !== state.currentAccountId) return;
    if (silent) return;
    state.folderError = error.message;
    renderFolders();
    toast(`文件夹加载失败：${error.message}`, 'error');
  } finally {
    if (requestId === foldersRequestId) {
      state.loadingFolders = false;
      if (!silent) els.folderStatus.textContent = '';
    }
  }
}

function inboxUnreadCount() {
  return inboxUnreadFromFolders(state.folders);
}

function updateDocumentTitle() {
  const unread = inboxUnreadCount();
  document.title = unread > 0 ? `(${unread}) 轻邮 Mailite` : '轻邮 Mailite';
}

/** 记录一次标志位修改：递增版本用于丢弃旧快照，同时标记请求进行中。 */
function beginFlagMutation() {
  flagMutationVersion += 1;
  flagMutationsInFlight += 1;
}

function endFlagMutation() {
  flagMutationsInFlight = Math.max(0, flagMutationsInFlight - 1);
  lastFlagMutationAt = Date.now();
  // 结束时再递增一次，让修改期间才发出的静默刷新也失效。
  flagMutationVersion += 1;
}

async function autoRefresh() {
  if (Date.now() - lastAutoRefreshAt < 15_000) return;
  const visible = document.visibilityState === 'visible';
  // 窗口隐藏时仅在开启系统通知的情况下继续轮询，其余场景保持静止。
  if (!visible && !notifyEnabled) return;
  if (!state.currentAccountId || autoRefreshInFlight) return;
  if (flagMutationsInFlight > 0) return;
  // 刚改过已读/星标时留出服务器同步时间，避免静默刷新用旧快照回滚行状态。
  if (Date.now() - lastFlagMutationAt < 10_000) return;
  if (state.loadingMessages || state.loadingFolders) return;
  if (visible && document.querySelector('.modal-overlay')) return;

  autoRefreshInFlight = true;
  lastAutoRefreshAt = Date.now();
  const flagVersion = flagMutationVersion;
  try {
    await loadFolders({ silent: true });
    await pollAccountInboxes();
    // 文件夹刷新期间若刚改过标志位，跳过本轮邮件刷新，避免用旧快照覆盖新状态。
    if (flagVersion !== flagMutationVersion) return;
    if (flagMutationsInFlight > 0 || Date.now() - lastFlagMutationAt < 10_000) return;
    if (visible && state.page === 1 && !state.search) {
      await loadMessages({ page: 1, silent: true });
    }
  } finally {
    autoRefreshInFlight = false;
  }
}

function startAutoRefresh() {
  autoRefreshTimer = setInterval(autoRefresh, 60_000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') autoRefresh();
  });
  window.addEventListener('focus', autoRefresh);
}

/* ---------------- 新邮件系统通知 ---------------- */

function notificationSupported() {
  return inDesktopShell() || typeof window.Notification === 'function';
}

/** 桌面端由本地服务调用系统通知通道，不依赖 WebView 的 Notification 实现。 */
function inDesktopShell() {
  return Boolean(window.__TAURI_INTERNALS__?.invoke);
}

async function currentNotificationPermission() {
  if (!notificationSupported()) return 'unsupported';
  if (inDesktopShell()) return 'granted';
  return window.Notification.permission;
}

async function requestNotificationPermission() {
  if (!notificationSupported()) return 'unsupported';
  if (inDesktopShell()) return 'granted';
  try {
    const result = await window.Notification.requestPermission();
    return result === 'granted' || result === 'denied' ? result : 'default';
  } catch {
    return 'denied';
  }
}

/** 启动时读取偏好设置：账户排序与系统通知。 */
async function initSettings() {
  let preferences = {};
  try {
    const data = await api.getPreferences();
    if (data?.preferences && typeof data.preferences === 'object' && !Array.isArray(data.preferences)) {
      preferences = data.preferences;
    }
  } catch {
    preferences = {};
  }
  accountOrder = Array.isArray(preferences.accountOrder)
    ? preferences.accountOrder.filter((id) => typeof id === 'string')
    : [];
  await initNotifications(preferences.notifications);
}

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
  if (els.notifyBtn.hidden) return;
  els.notifyBtn.classList.toggle('is-on', notifyEnabled);
  els.notifyBtn.setAttribute('aria-pressed', String(notifyEnabled));
  const label = notifyEnabled ? '已开启新邮件系统通知，点击关闭' : '开启新邮件系统通知';
  els.notifyBtn.setAttribute('aria-label', label);
  els.notifyBtn.title = label;
}

async function toggleNotifications() {
  if (!notificationSupported()) {
    toast('当前环境不支持系统通知。', 'error');
    return;
  }
  if (notifyEnabled) {
    notifyEnabled = false;
    updateNotifyButton();
    await saveNotificationPreference(false);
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
  await saveNotificationPreference(true);
  // 开启后的第一轮刷新只记录当前未读，避免把历史未读当成新邮件。
  inboxUnreadSnapshot.clear();
  updateAccountUnreadBadges();
  await Promise.all([loadFolders({ silent: true }), pollAccountInboxes()]);
  await sendSystemNotification({
    title: '轻邮 Mailite',
    body: '已开启新邮件系统通知，新邮件到达时会在这里提醒你。',
  });
  toast('已开启新邮件系统通知', 'success');
}

async function saveNotificationPreference(notifications) {
  try {
    await api.updatePreferences({ notifications });
  } catch {
    // 保存失败不阻断本地开关；下次启动会按系统权限重新判断。
  }
}

async function sendSystemNotification({ title, body }) {
  if (inDesktopShell()) {
    try {
      await api.sendNotification({ title, body });
    } catch {
      // 通知失败不应影响邮件操作。
    }
    return;
  }
  if (!notificationSupported()) return;
  try {
    const notice = new window.Notification(title, { body });
    notice.onclick = () => {
      window.focus();
      notice.close?.();
    };
  } catch {
    // 通知失败不应影响邮件操作。
  }
}

/** 从文件夹列表里取收件箱未读数，供当前账户与后台轮询共用。 */
function inboxUnreadFromFolders(folders) {
  const inbox = (Array.isArray(folders) ? folders : []).find((folder) => {
    const specialUse = String(folder?.specialUse || '').toLowerCase();
    return specialUse === '\\inbox' || String(folder?.path || '').toUpperCase() === 'INBOX';
  });
  return Number.isFinite(inbox?.unread) ? inbox.unread : 0;
}

/** 记录账户收件箱未读数；相较上次增加时按需发送系统通知，并同步账户徽标。 */
function trackInboxUnread(accountId, unread, { notify = true } = {}) {
  const previous = inboxUnreadSnapshot.get(accountId);
  inboxUnreadSnapshot.set(accountId, unread);
  if (previous !== unread) updateAccountUnreadBadges();
  if (!notify || !notifyEnabled || typeof previous !== 'number' || unread <= previous) return;
  void notifyNewInboxMail(accountId, unread - previous);
}

/** 读取最新邮件的发件人与主题并发送通知；摘要读取失败时只提示数量。 */
async function notifyNewInboxMail(accountId, delta) {
  if (!notifyEnabled || delta <= 0) return;
  const account = state.accounts.find((item) => item.id === accountId);
  let messages = [];
  try {
    const data = await api.listMessages(accountId, {
      folder: 'INBOX',
      page: 1,
      pageSize: Math.min(delta, 3),
    });
    messages = (Array.isArray(data?.messages) ? data.messages : [])
      .filter((message) => !message.seen)
      .slice(0, 3);
  } catch {
    messages = [];
  }

  const label = account?.label && account.label !== account.email ? account.label : account?.email || '邮箱';
  const title = messages.length === 1 ? `新邮件 · ${label}` : `${delta} 封新邮件 · ${label}`;
  const body = messages.length
    ? messages.map((message) => `${fromLabel(message.from)}：${displaySubject(message.subject)}`).join('\n')
    : '收件箱有新的未读邮件，回到轻邮查看。';
  await sendSystemNotification({ title, body });
}

/** 后台轮询其他账户的收件箱未读数；用于账户未读徽标与系统通知。 */
async function pollAccountInboxes() {
  for (const account of state.accounts) {
    if (account.id === state.currentAccountId) continue;
    try {
      const data = await api.listFolders(account.id);
      trackInboxUnread(account.id, inboxUnreadFromFolders(data?.folders));
    } catch {
      // 单个账户轮询失败不影响其他账户与界面。
    }
  }
}

async function selectFolder(path) {
  if (!state.currentAccountId || !path) return;
  state.currentFolder = path;
  saveFolderPreference(state.currentAccountId, path);
  state.page = 1;
  state.search = '';
  els.searchInput.value = '';
  els.searchClear.hidden = true;
  state.currentMessage = null;
  state.selectedUid = null;
  closeSidebar();
  closeReader();
  renderFolders();
  updateFolderTitle();
  await loadMessages({ page: 1 });
}

/** 把未知服务商归入自定义分组，保证分组稳定。 */
function providerGroupKey(provider) {
  return PROVIDERS[provider] ? provider : 'custom';
}

/** 按服务商分组；组内优先使用自定义顺序，其余按添加顺序。 */
function groupedAccounts() {
  const orderIndex = new Map(accountOrder.map((id, index) => [id, index]));
  const groups = [];
  for (const key of ACCOUNT_PROVIDER_ORDER) {
    const accounts = state.accounts
      .filter((account) => providerGroupKey(account.provider) === key)
      .sort((a, b) => {
        const left = orderIndex.has(a.id) ? orderIndex.get(a.id) : Number.MAX_SAFE_INTEGER;
        const right = orderIndex.has(b.id) ? orderIndex.get(b.id) : Number.MAX_SAFE_INTEGER;
        if (left !== right) return left - right;
        return state.accounts.indexOf(a) - state.accounts.indexOf(b);
      });
    if (accounts.length > 0) {
      groups.push({ key, label: ACCOUNT_GROUP_LABELS[key], accounts });
    }
  }
  return groups;
}

function renderAccounts() {
  els.accountList.replaceChildren();
  closeAccountMenu();
  const groups = groupedAccounts();
  // 只有一个账户时不显示分组标题，避免多余占位。
  const showGroupTitles = state.accounts.length > 1;
  for (const group of groups) {
    if (showGroupTitles) {
      const heading = document.createElement('li');
      heading.className = 'account-group-title';
      heading.dataset.group = group.key;
      const name = document.createElement('span');
      name.className = 'account-group-name';
      name.textContent = group.label;
      const count = document.createElement('span');
      count.className = 'account-group-count';
      count.textContent = String(group.accounts.length);
      count.setAttribute('aria-label', `${group.accounts.length} 个账户`);
      heading.append(name, count);
      els.accountList.append(heading);
    }

    for (const account of group.accounts) {
      const item = document.createElement('li');
      item.className = 'account-item';
      item.dataset.accountId = account.id;
      item.dataset.group = group.key;
      item.draggable = true;
      if (account.id === state.currentAccountId) item.classList.add('is-active');

      const main = makeButton('', 'account-main', {
        action: 'select-account',
        dataset: { id: account.id },
        ariaLabel: `切换到账户 ${account.email}`,
        title: account.email,
      });

      const text = document.createElement('span');
      text.className = 'account-text';
      const title = document.createElement('strong');
      title.className = 'account-email';
      const hasLabel = Boolean(account.label && account.label !== account.email);
      title.textContent = hasLabel ? account.label : account.email || '未命名账户';
      const sub = document.createElement('small');
      sub.className = 'account-label';
      sub.textContent = hasLabel ? account.email || '' : PROVIDERS[account.provider]?.label || '自定义邮箱';
      text.append(title, sub);
      const badge = createProviderBadge(account.provider);
      if (group.accounts.length > 1) {
        // 服务商徽标同时作为拖动手柄，避免整行按钮拦截原生拖拽。
        badge.draggable = true;
        badge.title = '拖动调整排序';
        badge.classList.add('is-draggable');
      }
      main.append(badge, text);

      // 账户级未读徽标：无需切换账户即可看出哪个邮箱有新邮件。
      const unreadPill = document.createElement('span');
      unreadPill.className = 'account-unread';
      unreadPill.dataset.accountId = account.id;
      unreadPill.setAttribute('aria-hidden', 'true');
      main.append(unreadPill);
      updateAccountUnreadPill(unreadPill, accountUnreadCount(account.id));

      const actions = document.createElement('div');
      actions.className = 'account-actions';
      const more = makeButton('⋯', 'account-more', {
        action: 'open-account-menu',
        dataset: { id: account.id },
        ariaLabel: `账户 ${account.email} 的更多操作`,
        title: '更多操作',
      });
      more.setAttribute('aria-expanded', 'false');
      more.setAttribute('aria-haspopup', 'menu');
      actions.append(more);

      item.append(main, actions);
      els.accountList.append(item);
    }
  }
  updateListAccount();
}

function accountUnreadCount(accountId) {
  const unread = inboxUnreadSnapshot.get(accountId);
  return Number.isFinite(unread) ? unread : 0;
}

/** 按最新未读数刷新所有账户行徽标。 */
function updateAccountUnreadBadges() {
  for (const pill of els.accountList.querySelectorAll('.account-unread')) {
    updateAccountUnreadPill(pill, accountUnreadCount(pill.dataset.accountId));
  }
}

function updateAccountUnreadPill(pill, unread) {
  const count = unread > 0 ? unread : 0;
  pill.hidden = count === 0;
  pill.textContent = count > 999 ? '999+' : String(count);
  pill.title = count > 0 ? `${count} 封未读邮件` : '';
  const account = state.accounts.find((item) => item.id === pill.dataset.accountId);
  const main = pill.closest('.account-main');
  if (!account || !main) return;
  main.setAttribute(
    'aria-label',
    count > 0 ? `切换到账户 ${account.email}，${count} 封未读` : `切换到账户 ${account.email}`,
  );
}

/** 多账户时在列表标题下方显示当前邮箱，单账户时隐藏以免占用高度。 */
function updateListAccount() {
  const account = state.accounts.find((item) => item.id === state.currentAccountId);
  const visible = Boolean(account) && state.accounts.length > 1;
  els.listAccount.hidden = !visible;
  if (!visible) {
    els.listAccountBadge.replaceChildren();
    els.listAccountEmail.textContent = '';
    els.listAccount.removeAttribute('aria-label');
    return;
  }
  const badge = createProviderBadge(account.provider);
  badge.classList.add('provider-badge-sm');
  els.listAccountBadge.replaceChildren(badge);
  els.listAccountEmail.textContent = account.email || '未命名账户';
  els.listAccountEmail.title = account.email || '';
  els.listAccount.setAttribute('aria-label', `当前邮箱：${account.email || '未命名账户'}`);
}

/** 账户「更多操作」菜单：重测、编辑、删除，避免常驻按钮挤占账户信息。 */
function openAccountMenu(anchor, accountId) {
  const account = state.accounts.find((item) => item.id === accountId);
  if (!account || !anchor) return;
  closeAccountMenu();

  const menu = document.createElement('div');
  menu.className = 'account-menu';
  menu.dataset.accountId = accountId;
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', `${account.email} 的账户操作`);

  const group = groupedAccounts().find((entry) => entry.accounts.some((item) => item.id === accountId));
  const groupIds = group ? group.accounts.map((item) => item.id) : [];
  const position = groupIds.indexOf(accountId);
  const entries = [
    ['重新测试连接', 'test-account', '', false],
    ['编辑账户', 'edit-account', '', false],
  ];
  if (groupIds.length > 1) {
    entries.push(['上移', 'move-account-up', '', position <= 0]);
    entries.push(['下移', 'move-account-down', '', position === groupIds.length - 1]);
  }
  entries.push(['删除账户', 'delete-account', 'danger', false]);
  for (const [label, action, tone, disabled] of entries) {
    const entry = makeButton(label, 'account-menu-item', {
      action,
      dataset: { id: account.id },
    });
    entry.setAttribute('role', 'menuitem');
    if (tone) entry.classList.add(tone);
    if (disabled) entry.disabled = true;
    menu.append(entry);
  }

  menu.style.visibility = 'hidden';
  document.body.append(menu);
  const rect = anchor.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.left - 8, window.innerWidth - menu.offsetWidth - 8));
  const top = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - menu.offsetHeight - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.style.visibility = '';

  anchor.setAttribute('aria-expanded', 'true');
  accountMenu = menu;
  accountMenuAnchor = anchor;
  window.addEventListener('resize', closeAccountMenu);
  document.querySelector('.sidebar')?.addEventListener('scroll', closeAccountMenu, { once: true });
}

function closeAccountMenu() {
  if (accountMenuAnchor) {
    accountMenuAnchor.setAttribute('aria-expanded', 'false');
    accountMenuAnchor = null;
  }
  if (!accountMenu) return;
  accountMenu.remove();
  accountMenu = null;
  window.removeEventListener('resize', closeAccountMenu);
  document.querySelector('.sidebar')?.removeEventListener('scroll', closeAccountMenu);
}

function accountItemFromEvent(event) {
  const target = event.target instanceof Element ? event.target : null;
  return target?.closest('.account-item') || null;
}

function clearAccountDragState() {
  draggingAccountId = null;
  for (const item of els.accountList.querySelectorAll('.account-item')) {
    item.classList.remove('is-dragging', 'drop-before', 'drop-after');
  }
}

function clearAccountDropMarks() {
  for (const item of els.accountList.querySelectorAll('.account-item')) {
    item.classList.remove('drop-before', 'drop-after');
  }
}

function handleAccountDragStart(event) {
  const item = accountItemFromEvent(event);
  if (!item) return;
  const siblings = els.accountList.querySelectorAll(`.account-item[data-group="${item.dataset.group}"]`);
  if (siblings.length < 2) {
    event.preventDefault();
    return;
  }
  draggingAccountId = item.dataset.accountId;
  item.classList.add('is-dragging');
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', draggingAccountId);
  }
}

function handleAccountDragOver(event) {
  const item = accountItemFromEvent(event);
  if (!item || !draggingAccountId) return;
  const dragging = els.accountList.querySelector('.account-item.is-dragging');
  if (!dragging || item === dragging || item.dataset.group !== dragging.dataset.group) {
    clearAccountDropMarks();
    return;
  }
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  const rect = item.getBoundingClientRect();
  const before = event.clientY < rect.top + rect.height / 2;
  clearAccountDropMarks();
  item.classList.add(before ? 'drop-before' : 'drop-after');
}

function handleAccountDragLeave(event) {
  const item = accountItemFromEvent(event);
  if (!item) return;
  const related = event.relatedTarget;
  if (related instanceof Node && item.contains(related)) return;
  item.classList.remove('drop-before', 'drop-after');
}

function handleAccountDrop(event) {
  const item = accountItemFromEvent(event);
  if (!item || !draggingAccountId) {
    clearAccountDragState();
    return;
  }
  const dragging = els.accountList.querySelector('.account-item.is-dragging');
  const targetId = item.dataset.accountId;
  if (!dragging || item === dragging || item.dataset.group !== dragging.dataset.group) {
    clearAccountDragState();
    return;
  }
  event.preventDefault();
  const rect = item.getBoundingClientRect();
  const before = event.clientY < rect.top + rect.height / 2;
  const groups = groupedAccounts();
  const group = groups.find((entry) => entry.key === dragging.dataset.group);
  if (!group) {
    clearAccountDragState();
    return;
  }
  const ids = group.accounts.map((account) => account.id).filter((id) => id !== draggingAccountId);
  let index = ids.indexOf(targetId);
  if (index === -1) {
    clearAccountDragState();
    return;
  }
  if (!before) index += 1;
  ids.splice(index, 0, draggingAccountId);
  const fullOrder = [];
  for (const entry of groups) {
    fullOrder.push(...(entry.key === group.key ? ids : entry.accounts.map((account) => account.id)));
  }
  clearAccountDragState();
  void persistAccountOrder(fullOrder);
}

/** 通过菜单上移/下移账户，兼容移动端与键盘操作。 */
function moveAccountWithinGroup(accountId, direction) {
  const groups = groupedAccounts();
  const group = groups.find((entry) => entry.accounts.some((account) => account.id === accountId));
  if (!group) return;
  const ids = group.accounts.map((account) => account.id);
  const index = ids.indexOf(accountId);
  const target = index + direction;
  if (index === -1 || target < 0 || target >= ids.length) return;
  [ids[index], ids[target]] = [ids[target], ids[index]];
  const fullOrder = [];
  for (const entry of groups) {
    fullOrder.push(...(entry.key === group.key ? ids : entry.accounts.map((account) => account.id)));
  }
  void persistAccountOrder(fullOrder);
}

async function persistAccountOrder(ids) {
  accountOrder = [...ids];
  renderAccounts();
  try {
    await api.updatePreferences({ accountOrder });
  } catch {
    toast('账户排序保存失败，请稍后重试。', 'error');
  }
}

function createProviderBadge(provider) {
  const key = PROVIDERS[provider] ? provider : 'custom';
  const badge = document.createElement('span');
  badge.className = `provider-badge ${key}`;
  badge.textContent = PROVIDERS[key].badge;
  badge.setAttribute('aria-hidden', 'true');
  return badge;
}

/* ---------------- 通用视觉元素 ---------------- */

const AVATAR_COLORS = [
  '#1a73e8',
  '#188038',
  '#d93025',
  '#b06000',
  '#9334e6',
  '#0b8a8d',
  '#c5221f',
  '#1967d2',
  '#7b1fa2',
  '#00796b',
];

/** 根据名称或邮箱生成稳定的头像颜色。 */
function avatarColor(seedText) {
  let hash = 0;
  for (const char of String(seedText || '')) {
    hash = (hash * 31 + (char.codePointAt(0) || 0)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

/** 创建圆形头像：显示名称首字符，颜色由名称或邮箱稳定生成。 */
function createAvatar(label, seedText, extraClass = '') {
  const avatar = document.createElement('span');
  avatar.className = `avatar ${extraClass}`.trim();
  avatar.style.setProperty('--avatar-bg', avatarColor(seedText || label));
  const first = [...String(label || '').trim()][0] || '?';
  avatar.textContent = first.toUpperCase();
  avatar.setAttribute('aria-hidden', 'true');
  return avatar;
}

const FOLDER_ICON_PATHS = {
  '\\inbox': [
    'M22 12h-6l-2 3h-4l-2-3H2',
    'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z',
  ],
  '\\sent': ['M22 2 11 13', 'M22 2 15 22 11 13 2 9 22 2'],
  '\\drafts': ['M12 20h9', 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z'],
  '\\trash': [
    'M3 6h18',
    'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6',
    'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
  ],
  '\\junk': ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M4.9 4.9l14.2 14.2'],
  '\\spam': ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M4.9 4.9l14.2 14.2'],
  '\\archive': ['M21 8v13H3V8', 'M1 3h22v5H1z', 'M10 12h4'],
  '\\flagged': ['M12 3l2.7 5.6 6.1.8-4.5 4.2 1.1 6-5.4-3-5.4 3 1.1-6L3.2 9.4l6.1-.8Z'],
  '\\all': ['M12 2 2 7l10 5 10-5-10-5Z', 'M2 17l10 5 10-5', 'M2 12l10 5 10-5'],
};

const DEFAULT_FOLDER_ICON = ['M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z'];

/** 创建内联 SVG 描边图标，避免引入外部资源。 */
function createSvgIcon(paths, size = 16) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** 文件夹图标：收件箱、已发送等特殊文件夹使用专属图标，其余为通用文件夹。 */
function createFolderIcon(folder) {
  const special = typeof folder?.specialUse === 'string' ? folder.specialUse.toLowerCase() : '';
  const paths =
    FOLDER_ICON_PATHS[special] ||
    (folder?.path === 'INBOX' ? FOLDER_ICON_PATHS['\\inbox'] : DEFAULT_FOLDER_ICON);
  const svg = createSvgIcon(paths);
  svg.classList.add('folder-icon');
  return svg;
}

const ACTION_ICON_PATHS = {
  star: ['M12 3l2.7 5.6 6.1.8-4.5 4.2 1.1 6-5.4-3-5.4 3 1.1-6L3.2 9.4l6.1-.8Z'],
  mail: [
    'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z',
    'm22 6-10 7L2 6',
  ],
  mailOpen: [
    'M21.2 8.4c.5.4.8 1 .8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10c0-.6.3-1.2.8-1.6l8-6a2 2 0 0 1 2.4 0Z',
    'm22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10',
  ],
  download: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'],
  printer: [
    'M6 9V2h12v7',
    'M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2',
    'M6 14h12v8H6z',
  ],
  eye: ['M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z'],
  reply: ['M9 17 4 12l5-5', 'M20 18v-2a4 4 0 0 0-4-4H4'],
  replyAll: ['m7 17-5-5 5-5', 'm12 17-5-5 5-5', 'M22 18v-2a4 4 0 0 0-4-4H7'],
  forward: ['m15 17 5-5-5-5', 'M4 18v-2a4 4 0 0 1 4-4h12'],
  trash: [
    'M3 6h18',
    'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6',
    'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
  ],
};

/** 阅读工具栏图标按钮：紧凑排列，悬停显示完整含义。 */
function createIconButton(paths, { ariaLabel, title, action, href, danger = false, filled = false } = {}) {
  const node = href ? document.createElement('a') : document.createElement('button');
  node.className = 'icon-btn reader-action';
  if (href) {
    node.href = href;
    node.setAttribute('download', '');
  } else {
    node.type = 'button';
  }
  if (action) node.dataset.action = action;
  if (ariaLabel) node.setAttribute('aria-label', ariaLabel);
  if (title) node.title = title;
  if (danger) node.classList.add('danger');
  const icon = createSvgIcon(paths, 17);
  if (filled) icon.setAttribute('fill', 'currentColor');
  node.append(icon);
  return node;
}

/** 阅读工具栏中的图标+文字按钮，窄屏会隐藏文字只留图标。 */
function createLabeledIconButton(iconPaths, label, { action, ariaLabel, title } = {}) {
  const button = makeButton('', 'btn ghost reader-reply-btn', {
    action,
    ariaLabel,
    title: title || label,
  });
  const icon = createSvgIcon(iconPaths, 16);
  const text = document.createElement('span');
  text.className = 'btn-text';
  text.textContent = label;
  button.append(icon, text);
  return button;
}

function renderFolders() {
  els.folderList.replaceChildren();

  if (!state.currentAccountId) {
    const empty = document.createElement('li');
    empty.className = 'folder-empty';
    empty.textContent = '添加账户后显示文件夹。';
    els.folderList.append(empty);
    return;
  }

  if (state.folderError) {
    const item = document.createElement('li');
    item.className = 'folder-empty';
    item.append(document.createTextNode(`文件夹加载失败：${state.folderError} `));
    item.append(makeButton('重试', 'mini-btn', { action: 'retry-folders' }));
    els.folderList.append(item);
    return;
  }

  if (state.folders.length === 0) {
    // 首次加载文件夹时展示骨架，避免和「加载中…」同时出现「暂无文件夹」。
    if (state.loadingFolders) {
      for (let index = 0; index < 5; index += 1) {
        const skeleton = document.createElement('li');
        skeleton.className = 'folder-skeleton';
        skeleton.setAttribute('aria-hidden', 'true');
        const icon = document.createElement('span');
        icon.className = 'folder-skeleton-icon';
        const line = document.createElement('span');
        line.className = 'skeleton-line folder-skeleton-line';
        skeleton.append(icon, line);
        els.folderList.append(skeleton);
      }
      return;
    }
    const empty = document.createElement('li');
    empty.className = 'folder-empty';
    empty.textContent = '暂无文件夹。';
    els.folderList.append(empty);
    return;
  }

  for (const folder of state.folders) {
    const item = document.createElement('li');
    item.className = 'folder-item';
    if (folder.path === state.currentFolder) item.classList.add('is-active');

    const btn = makeButton('', 'folder-btn', {
      action: 'select-folder',
      dataset: { path: folder.path },
      ariaLabel: `打开文件夹 ${folderDisplayName(folder)}`,
      title: folder.path,
    });

    const nameWrap = document.createElement('span');
    nameWrap.className = 'folder-name';
    nameWrap.textContent = folderDisplayName(folder);
    const serverNamespace = /^\[[^\]]+\]\//.test(folder.path || '');
    const showPath =
      !folder.specialUse &&
      !serverNamespace &&
      folder.path &&
      folder.path !== folder.name &&
      folder.path !== folderDisplayName(folder);
    if (showPath) {
      const path = document.createElement('span');
      path.className = 'folder-path';
      path.textContent = folder.path;
      nameWrap.append(path);
    }
    btn.append(createFolderIcon(folder), nameWrap);

    const unread = Number.isFinite(folder.unread) ? folder.unread : 0;
    if (unread > 0) {
      const badge = document.createElement('span');
      badge.className = 'unread-badge';
      badge.textContent = unread > 999 ? '999+' : String(unread);
      badge.setAttribute('aria-label', `${unread} 封未读`);
      btn.append(badge);
    }

    item.append(btn);
    els.folderList.append(item);
  }
}

function updateFolderTitle() {
  const folder = state.folders.find((item) => item.path === state.currentFolder);
  els.folderTitle.textContent = folder
    ? folderDisplayName(folder)
    : state.currentFolder === 'INBOX'
      ? '收件箱'
      : state.currentFolder || '邮件';
}

function folderDisplayName(folder) {
  if (!folder) return '邮件';
  const special = typeof folder.specialUse === 'string' ? folder.specialUse.toLowerCase() : '';
  if (special && SPECIAL_FOLDER_LABELS[special]) return SPECIAL_FOLDER_LABELS[special];
  if (folder.path === 'INBOX') return '收件箱';
  return folder.name || folder.path || '未命名文件夹';
}

function showOnboarding(visible) {
  els.onboarding.hidden = !visible;
  els.app.classList.toggle('no-accounts', visible);
  els.searchInput.disabled = visible;
  els.composeBtn.disabled = visible;
}

async function testAccount(accountId, button) {
  const account = state.accounts.find((item) => item.id === accountId);
  if (!account) return;
  const original = button.textContent;
  button.disabled = true;
  button.textContent = '…';
  try {
    await api.testAccount(accountId);
    toast(`连接正常：${account.email}`, 'success');
  } catch (error) {
    toast(`连接失败：${error.message}`, 'error');
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

async function removeAccount(accountId) {
  const account = state.accounts.find((item) => item.id === accountId);
  if (!account) return;
  const confirmed = await confirmDialog({
    title: '删除账户',
    message: `确定删除账户「${account.email}」吗？本地保存的授权码也会一并移除，此操作不可撤销。`,
    confirmText: '删除',
    danger: true,
  });
  if (!confirmed) return;

  try {
    await api.deleteAccount(accountId);
    toast('账户已删除', 'success');
    if (state.currentAccountId === accountId) {
      state.currentAccountId = null;
      state.currentMessage = null;
      state.selectedUid = null;
    }
    await loadAccounts();
  } catch (error) {
    toast(`删除失败：${error.message}`, 'error');
  }
}

/* ---------------- 邮件列表 ---------------- */

async function loadMessages({ page = 1, append = false, silent = false } = {}) {
  const accountId = state.currentAccountId;
  if (!accountId) return;

  const folder = state.currentFolder;
  const search = state.search;
  const unreadOnly = state.unreadOnly;
  const flaggedOnly = state.flaggedOnly;
  const requestId = ++messagesRequestId;
  const flagVersion = flagMutationVersion;

  state.loadingMessages = true;
  updateSelectAllState();
  if (!silent) {
    if (append) {
      updateLoadMore();
    } else {
      clearCheckedUids();
      renderListSkeleton();
    }
  }

  try {
    const data = await api.listMessages(accountId, {
      folder,
      page,
      pageSize: state.pageSize,
      search,
      unreadOnly,
      flaggedOnly,
    });
    if (requestId !== messagesRequestId || accountId !== state.currentAccountId || folder !== state.currentFolder) {
      return;
    }
    // 静默刷新发出后若发生了标志位修改，丢弃这份旧快照。
    if (silent && flagVersion !== flagMutationVersion) return;
    const received = Array.isArray(data?.messages) ? data.messages : [];
    // 筛选结果即代表状态：修正服务器短时不一致的标志位，避免“只看未读”里出现已读行。
    if (unreadOnly) {
      for (const message of received) message.seen = false;
    }
    if (flaggedOnly) {
      for (const message of received) message.flagged = true;
    }
    if (append) {
      // 追加下一页时按 UID 去重，保留已加载的邮件与滚动位置。
      const existing = new Set(state.messages.map((message) => message.uid));
      state.messages = [...state.messages, ...received.filter((message) => !existing.has(message.uid))];
    } else {
      state.messages = received;
    }
    rememberMessageContacts(accountId, received);
    state.page = Number.isFinite(data?.page) ? data.page : page;
    state.pageSize = Number.isFinite(data?.pageSize) ? data.pageSize : state.pageSize;
    state.total = Number.isFinite(data?.total) ? data.total : state.messages.length;
    state.hasMore = state.messages.length < state.total;
    if (silent || append) {
      const visibleUids = new Set(state.messages.map((message) => message.uid));
      state.checkedUids = new Set([...state.checkedUids].filter((uid) => visibleUids.has(uid)));
    }
    const scrollTop = els.messageList.scrollTop;
    renderMessages();
    if (append || silent) {
      // 追加下一页与静默刷新都保留滚动位置，避免用户阅读时列表跳回顶部。
      els.messageList.scrollTop = scrollTop;
    } else {
      els.messageList.scrollTop = 0;
    }
    if (!silent && !append && state.currentMessage && !state.messages.some((item) => item.uid === state.currentMessage.uid)) {
      closeReader();
    }
  } catch (error) {
    if (requestId !== messagesRequestId || accountId !== state.currentAccountId) return;
    if (silent) return;
    if (append) {
      toast(`加载更多失败：${error.message}`, 'error');
      return;
    }
    state.messages = [];
    state.hasMore = false;
    state.total = 0;
    els.messageList.replaceChildren();
    els.listEmpty.hidden = true;
    els.listMeta.textContent = '';
    showListError(`邮件加载失败：${error.message}`, 'retry-load');
    els.loadMore.hidden = true;
  } finally {
    if (requestId === messagesRequestId) {
      state.loadingMessages = false;
      updateLoadMore();
      updateSelectAllState();
    }
  }
}

async function loadMoreMessages() {
  if (state.loadingMessages || !state.hasMore || !state.currentAccountId) return;
  await loadMessages({ page: state.page + 1, append: true });
}

let loadMoreFrame = null;

/** 滚动接近底部时自动加载下一页；同时保留「加载更多」按钮作为兜底。 */
function scheduleAutoLoadMore() {
  if (loadMoreFrame !== null) return;
  loadMoreFrame = requestAnimationFrame(() => {
    loadMoreFrame = null;
    if (state.loadingMessages || !state.hasMore) return;
    const list = els.messageList;
    if (!list) return;
    if (list.scrollHeight - list.scrollTop - list.clientHeight > 160) return;
    loadMoreMessages();
  });
}

function renderListSkeleton() {
  els.listStatus.hidden = true;
  els.listEmpty.hidden = true;
  els.loadMore.hidden = true;
  els.listMeta.textContent = state.search ? '正在搜索…' : '加载中…';
  const fragment = document.createDocumentFragment();
  for (let index = 0; index < 5; index += 1) {
    const item = document.createElement('li');
    item.className = 'skeleton-item';
    for (const width of ['w-30', 'w-80', 'w-55']) {
      const line = document.createElement('span');
      line.className = `skeleton-line ${width}`;
      item.append(line);
    }
    fragment.append(item);
  }
  els.messageList.replaceChildren(fragment);
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 列表中的回形针附件图标（内联 SVG，不引入外部资源）。 */
function createPaperclipIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute(
    'd',
    'M21.4 11.6l-8.5 8.5a6 6 0 0 1-8.5-8.5l8.5-8.5a4 4 0 0 1 5.7 5.7l-8.5 8.5a2 2 0 0 1-2.8-2.8l7.8-7.8',
  );
  svg.append(path);
  return svg;
}

function renderMessages() {
  els.listStatus.hidden = true;
  els.listEmpty.hidden = true;

  if (state.messages.length === 0) {
    els.messageList.replaceChildren();
    const hasSearch = Boolean(state.search);
    const filterLabel =
      state.unreadOnly && state.flaggedOnly
        ? '未读星标'
        : state.unreadOnly
          ? '未读'
          : state.flaggedOnly
            ? '星标'
            : '';
    const message = hasSearch
      ? `没有找到与「${state.search}」匹配的${filterLabel}邮件。`
      : filterLabel
        ? `没有${filterLabel}邮件。`
        : state.total > 0 && state.page > 1
          ? '当前页没有邮件。'
          : '这个文件夹里还没有邮件。';
    // 空状态给出可执行的下一步，避免用户困在空列表里。
    const canSearchAll = hasSearch && !isAllMailFolder(state.currentFolder) && Boolean(findAllMailFolder());
    const action = hasSearch
      ? canSearchAll
        ? { action: 'search-all-folders', label: '在全部邮件中搜索' }
        : { action: 'clear-search', label: '清除搜索' }
      : filterLabel
        ? { action: 'clear-filters', label: '清除筛选' }
        : state.total > 0 && state.page > 1
          ? { action: 'first-page', label: '回到第一页' }
          : null;
    const emptyTitle = hasSearch
      ? '未找到匹配的邮件'
      : filterLabel
        ? '没有符合条件的邮件'
        : state.total > 0 && state.page > 1
          ? '当前页没有邮件'
          : '暂无邮件';
    showListEmpty(message, action, emptyTitle);
    updateListMeta();
    updateBatchBar();
    return;
  }

  const fragment = document.createDocumentFragment();
  // 已发送 / 草稿箱里更有意义的是收件人，而不是自己。
  const outgoing = isOutgoingFolder(state.currentFolder);
  for (const message of state.messages) {
    const item = document.createElement('li');
    item.className = 'message-row';
    item.dataset.uid = String(message.uid);

    const check = createInput('checkbox', {
      class: 'message-check',
      'aria-label': `选择邮件：${message.subject || '无主题'}`,
    });
    check.checked = state.checkedUids.has(message.uid);
    check.dataset.action = 'toggle-select-message';
    check.dataset.uid = String(message.uid);
    item.classList.toggle('is-checked', check.checked);

    // 用 label 包住复选框，扩大整行的勾选可点区域。
    const checkWrap = document.createElement('label');
    checkWrap.className = 'message-check-wrap';
    checkWrap.append(check);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'message-item';
    button.dataset.action = 'open-message';
    button.dataset.uid = String(message.uid);

    const sender = normalizeAddress(message.from);
    const recipientLabel = outgoing ? recipientNames(message.to) : '';
    const senderLabel = outgoing
      ? recipientLabel
        ? `收件人：${recipientLabel}`
        : '（无收件人）'
      : sender?.name || sender?.address || '未知发件人';
    const avatarLabel = outgoing ? recipientLabel || '收件人' : senderLabel;
    const avatarSeed = outgoing
      ? normalizeAddress(message.to)?.address || recipientLabel
      : sender?.address || senderLabel;

    const avatarWrap = document.createElement('span');
    avatarWrap.className = 'avatar-wrap';
    avatarWrap.append(createAvatar(avatarLabel, avatarSeed));
    const dot = document.createElement('span');
    dot.className = 'unread-dot';
    dot.setAttribute('aria-hidden', 'true');
    avatarWrap.append(dot);

    const main = document.createElement('span');
    main.className = 'message-main';
    const top = document.createElement('span');
    top.className = 'message-top';
    const from = document.createElement('span');
    from.className = 'message-from';
    fillHighlightedText(from, senderLabel, state.search);
    const time = document.createElement('span');
    time.className = 'message-time';
    time.textContent = formatListTime(message.date);
    top.append(from, time);

    const subject = document.createElement('span');
    subject.className = 'message-subject';
    fillHighlightedText(subject, displaySubject(message.subject), state.search);

    const line = document.createElement('span');
    line.className = 'message-line2';
    line.append(subject);
    if (message.snippet) {
      line.classList.add('has-snippet');
      const snippet = document.createElement('span');
      snippet.className = 'message-snippet';
      fillHighlightedText(snippet, message.snippet, state.search);
      line.append(snippet);
    }

    main.append(top, line);

    const marks = document.createElement('span');
    marks.className = 'message-marks';
    if (message.hasAttachments) {
      const attachment = document.createElement('span');
      attachment.className = 'message-attachment';
      attachment.title = '含附件';
      attachment.setAttribute('aria-hidden', 'true');
      attachment.append(createPaperclipIcon());
      marks.append(attachment);
    }

    const flag = document.createElement('span');
    flag.className = 'message-flag';
    flag.textContent = '★';
    flag.setAttribute('aria-hidden', 'true');
    marks.append(flag);

    const quickStar = makeButton('', 'row-quick is-star', {
      action: 'toggle-row-star',
      ariaLabel: message.flagged ? '取消星标' : '加星标',
      title: message.flagged ? '取消星标' : '加星标',
      dataset: { uid: String(message.uid) },
    });
    quickStar.classList.toggle('is-on', Boolean(message.flagged));
    const quickIcon = createSvgIcon(ACTION_ICON_PATHS.star, 15);
    if (message.flagged) quickIcon.setAttribute('fill', 'currentColor');
    quickStar.append(quickIcon);

    const quickSeen = makeButton('', 'row-quick is-seen', {
      action: 'toggle-row-seen',
      ariaLabel: message.seen ? '标记为未读' : '标记为已读',
      title: message.seen ? '标记为未读' : '标记为已读',
      dataset: { uid: String(message.uid) },
    });
    quickSeen.append(createSvgIcon(message.seen ? ACTION_ICON_PATHS.mail : ACTION_ICON_PATHS.mailOpen, 15));

    button.append(avatarWrap, main, marks);
    item.append(checkWrap, button, quickStar, quickSeen);
    // 行元素挂载后再同步状态，确保 li 上的未读/星标/选中样式在首屏就生效。
    applyMessageState(button, message);
    fragment.append(item);
  }

  els.messageList.replaceChildren(fragment);
  if (!state.messages.some((message) => message.uid === state.activeUid)) {
    state.activeUid = null;
  }
  updateActiveInList();
  updateBatchBar();
  updateListMeta();
}

function clearCheckedUids() {
  clearSelection();
}

/** 选中全部已加载邮件（表头全选与 ⌘/Ctrl + A 共用）。 */
function selectAllLoaded() {
  if (state.messages.length === 0) return;
  state.checkedUids = new Set(state.messages.map((message) => message.uid));
  syncCheckedRows();
  updateBatchBar();
}

/** 清空当前勾选。 */
function clearSelection() {
  if (state.checkedUids.size === 0) return;
  state.checkedUids.clear();
  syncCheckedRows();
  updateBatchBar();
}

/** 按 state.checkedUids 同步每行的勾选状态。 */
function syncCheckedRows() {
  for (const item of els.messageList.querySelectorAll('li[data-uid]')) {
    const checked = state.checkedUids.has(Number(item.dataset.uid));
    item.classList.toggle('is-checked', checked);
    const check = item.querySelector('.message-check');
    if (check) check.checked = checked;
  }
}

/** 表头全选框：全部已加载邮件勾选时为选中，部分勾选时为半选。 */
function updateSelectAllState() {
  if (!els.selectAll) return;
  const total = state.messages.length;
  let selected = 0;
  for (const message of state.messages) {
    if (state.checkedUids.has(message.uid)) selected += 1;
  }
  els.selectAll.disabled = total === 0 || state.loadingMessages;
  els.selectAll.checked = total > 0 && selected === total;
  els.selectAll.indeterminate = selected > 0 && selected < total;
}

function updateBatchBar() {
  updateSelectAllState();
  const count = state.checkedUids.size;
  els.batchBar.hidden = count === 0;
  if (count === 0) {
    els.batchMove.replaceChildren();
    els.batchCount.textContent = '';
    return;
  }
  els.batchCount.textContent = `已选 ${count} 封`;

  // 已选邮件全部有星标时，星标按钮变为「取消星标」，否则为「加星标」。
  const selected = state.messages.filter((message) => state.checkedUids.has(message.uid));
  const allFlagged = selected.length > 0 && selected.every((message) => message.flagged);
  els.batchStar.setAttribute('aria-label', allFlagged ? '取消已选邮件的星标' : '给已选邮件加星标');
  els.batchStar.title = allFlagged ? '取消星标' : '加星标';
  const starIcon = els.batchStar.querySelector('svg');
  if (starIcon) starIcon.setAttribute('fill', allFlagged ? 'currentColor' : 'none');

  const destinations = state.folders.filter(
    (folder) => folder?.path && folder.path !== state.currentFolder,
  );
  const previous = els.batchMove.value;
  els.batchMove.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = '移动到…';
  els.batchMove.append(placeholder);
  for (const folder of destinations) {
    const option = document.createElement('option');
    option.value = folder.path;
    option.textContent = folderDisplayName(folder);
    els.batchMove.append(option);
  }
  if (previous && destinations.some((folder) => folder.path === previous)) {
    els.batchMove.value = previous;
  }
}

function updateActiveInList() {
  for (const item of els.messageList.querySelectorAll('li[data-uid]')) {
    const active = Number(item.dataset.uid) === state.activeUid;
    const button = item.querySelector('.message-item');
    if (button) button.classList.toggle('is-active', active);
    item.classList.toggle('is-active', active);
  }
}

function moveActiveMessage(direction) {
  if (state.messages.length === 0) return;
  const anchor = state.activeUid ?? state.selectedUid;
  const currentIndex = anchor ? state.messages.findIndex((message) => message.uid === anchor) : -1;
  let nextIndex;
  if (currentIndex === -1) {
    nextIndex = direction > 0 ? 0 : state.messages.length - 1;
  } else {
    nextIndex = Math.max(0, Math.min(state.messages.length - 1, currentIndex + direction));
  }
  state.activeUid = state.messages[nextIndex].uid;
  updateActiveInList();
  const item = els.messageList.querySelector(`li[data-uid="${state.activeUid}"] .message-item`);
  if (item) item.scrollIntoView({ block: 'nearest' });
}

/** 阅读中切换上/下一封邮件；到达顶部时提示，底部会自动加载下一页。 */
async function navigateMessage(direction) {
  const anchor = state.currentMessage?.uid ?? state.selectedUid;
  if (!anchor) return;
  let index = state.messages.findIndex((message) => message.uid === anchor);
  if (index === -1) return;
  let target = state.messages[index + direction];
  if (!target && direction > 0 && state.hasMore) {
    await loadMoreMessages();
    index = state.messages.findIndex((message) => message.uid === anchor);
    target = state.messages[index + 1];
  }
  if (!target) {
    toast(direction > 0 ? '没有更新的邮件了' : '没有更早的邮件了');
    return;
  }
  openMessage(target.uid);
  const item = els.messageList.querySelector(`li[data-uid="${target.uid}"] .message-item`);
  if (item) item.scrollIntoView({ block: 'nearest' });
}

function applyMessageState(button, message) {
  button.classList.toggle('is-unread', !message.seen);
  button.classList.toggle('is-flagged', Boolean(message.flagged));
  button.classList.toggle('is-selected', message.uid === state.selectedUid);
  const row = button.closest('.message-row');
  if (row) {
    row.classList.toggle('is-open', message.uid === state.selectedUid);
    row.classList.toggle('is-unread', !message.seen);
    row.classList.toggle('is-flagged', Boolean(message.flagged));
  }
  button.setAttribute(
    'aria-label',
    `打开邮件：${message.subject || '无主题'}，来自 ${fromLabel(message.from)}${
      message.hasAttachments ? '，含附件' : ''
    }${message.flagged ? '，已加星标' : ''}`,
  );
}

function updateMessageDom(message) {
  const item = els.messageList.querySelector(`li[data-uid="${message.uid}"]`);
  if (!item) return;
  const button = item.querySelector('.message-item');
  if (button) applyMessageState(button, message);
  const quick = item.querySelector('.row-quick.is-star');
  if (quick) {
    quick.classList.toggle('is-on', Boolean(message.flagged));
    const label = message.flagged ? '取消星标' : '加星标';
    quick.setAttribute('aria-label', label);
    quick.title = label;
    const icon = quick.querySelector('svg');
    if (icon) icon.setAttribute('fill', message.flagged ? 'currentColor' : 'none');
  }
  const quickSeen = item.querySelector('.row-quick.is-seen');
  if (quickSeen) {
    const label = message.seen ? '标记为未读' : '标记为已读';
    quickSeen.setAttribute('aria-label', label);
    quickSeen.title = label;
    const icon = quickSeen.querySelector('svg');
    if (icon) icon.replaceWith(createSvgIcon(message.seen ? ACTION_ICON_PATHS.mail : ACTION_ICON_PATHS.mailOpen, 15));
  }
}

function filterSuffix() {
  if (state.unreadOnly && state.flaggedOnly) return '未读星标';
  if (state.unreadOnly) return '未读';
  if (state.flaggedOnly) return '星标';
  return '';
}

function updateListMeta() {
  if (state.total <= 0) {
    els.listMeta.textContent = '';
    return;
  }
  els.listMeta.textContent = `共 ${state.total} 封${filterSuffix()}`;
  // 搜索默认只覆盖当前文件夹，结果区给出切换到「全部邮件」的入口。
  if (state.search && !isAllMailFolder(state.currentFolder) && findAllMailFolder()) {
    const scope = makeButton('搜索全部', 'meta-link', {
      action: 'search-all-folders',
      ariaLabel: `在全部邮件中搜索「${state.search}」`,
      title: '在全部邮件中搜索',
    });
    els.listMeta.append(document.createTextNode(' · '), scope);
  }
}

function updateLoadMore() {
  updateListMeta();
  const visible = state.messages.length > 0 && state.hasMore;
  els.loadMore.hidden = !visible;
  if (!visible) return;
  els.loadMoreStatus.textContent = `已显示 ${state.messages.length} / 共 ${state.total} 封`;
  els.loadMoreBtn.disabled = state.loadingMessages;
  els.loadMoreBtn.textContent = state.loadingMessages ? '加载中…' : '加载更多';
}

/** 本地移除已删除/已移动的邮件，保留已加载的多页列表与滚动位置。 */
function removeMessagesFromList(uids) {
  const affected = new Set(uids);
  const before = state.messages.length;
  state.messages = state.messages.filter((message) => !affected.has(message.uid));
  const removed = before - state.messages.length;
  if (removed === 0) return;
  state.total = Math.max(0, state.total - removed);
  state.hasMore = state.messages.length < state.total;
  state.checkedUids = new Set([...state.checkedUids].filter((uid) => !affected.has(uid)));
  if (state.messages.length === 0 && state.hasMore) {
    // 当前已加载的邮件被清空时重新拉取第一页，避免误显示为空文件夹。
    loadMessages({ page: 1 });
    return;
  }
  renderMessages();
  updateLoadMore();
  scheduleAutoLoadMore();
}

/** 撤销删除后按原位置把邮件放回当前列表。 */
function restoreMessagesIntoList(folder, entries) {
  if (state.currentFolder !== folder || entries.length === 0) return false;
  const ordered = [...entries].sort((a, b) => a.index - b.index);
  for (const { index, message } of ordered) {
    state.messages.splice(Math.min(Math.max(index, 0), state.messages.length), 0, message);
  }
  state.total += ordered.length;
  state.hasMore = state.messages.length < state.total;
  renderMessages();
  updateLoadMore();
  return true;
}

/** 记录已选邮件在当前列表中的位置，供批量撤销时原位恢复。 */
function collectCheckedPositions(folder) {
  const positions = new Map();
  state.messages.forEach((message, index) => {
    if (state.checkedUids.has(message.uid)) {
      positions.set(message.uid, { index, message: { ...message, folder } });
    }
  });
  return positions;
}

/** 批量把邮件从来源文件夹移回原文件夹，并按原位置恢复到列表。返回恢复数量。 */
async function restoreMovedBatch({ accountId, from, to, items, positions }) {
  const pairs = (Array.isArray(items) ? items : []).filter((item) => item?.newUid);
  if (pairs.length === 0) return 0;
  const movedBack = await api.batchMoveMessages(accountId, {
    folder: from,
    uids: pairs.map((item) => item.newUid),
    target: to,
  });
  const backUids = new Map((movedBack?.items || []).map((item) => [item.uid, item.newUid]));
  const restored = [];
  for (const item of pairs) {
    const saved = positions.get(item.uid);
    const newUid = backUids.get(item.newUid);
    if (!saved || !newUid) continue;
    restored.push({ index: saved.index, message: { ...saved.message, uid: newUid, folder: to } });
  }
  restoreMessagesIntoList(to, restored);
  return restored.length;
}

function resetList() {
  state.messages = [];
  state.total = 0;
  state.hasMore = false;
  els.messageList.replaceChildren();
  els.listStatus.hidden = true;
  els.listEmpty.hidden = true;
  els.loadMore.hidden = true;
  els.listMeta.textContent = '';
}

function showListEmpty(message, action = null, titleText = '暂无邮件') {
  els.listEmpty.hidden = false;
  els.listEmpty.classList.remove('error');
  els.listEmpty.classList.add('is-empty');
  els.listEmpty.replaceChildren();

  const icon = document.createElement('span');
  icon.className = 'state-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.append(createSvgIcon(ACTION_ICON_PATHS.mail, 22));

  const title = document.createElement('span');
  title.className = 'state-title';
  title.textContent = titleText;

  const desc = document.createElement('p');
  desc.className = 'state-desc';
  desc.textContent = message;

  els.listEmpty.append(icon, title, desc);
  if (action) {
    els.listEmpty.append(
      makeButton(action.label, 'btn small', { action: action.action, ariaLabel: action.label }),
    );
  }
}

function showListError(message, action) {
  els.listStatus.hidden = false;
  els.listEmpty.hidden = true;
  const box = document.createElement('div');
  box.className = 'state-box error';
  const title = document.createElement('span');
  title.className = 'state-title';
  title.textContent = '加载失败';
  box.append(title, document.createTextNode(message));
  if (action) {
    box.append(makeButton('重试', 'btn small', { action, ariaLabel: '重试加载' }));
  }
  els.listStatus.replaceChildren(box);
}

function applySearch(value) {
  const term = String(value || '').trim();
  if (term === state.search) return;
  state.search = term;
  if (!state.currentAccountId) return;
  loadMessages({ page: 1 });
}

function clearSearch() {
  if (!els.searchInput.value && !state.search) return;
  els.searchInput.value = '';
  els.searchClear.hidden = true;
  applySearch('');
}

function updateFilterToggles() {
  els.unreadToggle.classList.toggle('is-active', state.unreadOnly);
  els.unreadToggle.setAttribute('aria-pressed', state.unreadOnly ? 'true' : 'false');
  els.flaggedToggle.classList.toggle('is-active', state.flaggedOnly);
  els.flaggedToggle.setAttribute('aria-pressed', state.flaggedOnly ? 'true' : 'false');
}

async function toggleUnreadOnly() {
  state.unreadOnly = !state.unreadOnly;
  updateFilterToggles();
  if (!state.currentAccountId) return;
  await loadMessages({ page: 1 });
}

async function toggleFlaggedOnly() {
  state.flaggedOnly = !state.flaggedOnly;
  updateFilterToggles();
  if (!state.currentAccountId) return;
  await loadMessages({ page: 1 });
}

/* ---------------- 阅读邮件 ---------------- */

async function openMessage(uid) {
  const accountId = state.currentAccountId;
  const folder = state.currentFolder;
  if (!accountId || !Number.isFinite(uid)) return;

  const requestId = ++messageRequestId;
  state.selectedUid = uid;
  state.activeUid = uid;
  updateSelectionInList();
  updateActiveInList();
  // 先用列表里的主题/发件人立即渲染抬头，正文到达后再整体替换，减少等待感。
  renderReaderLoading(state.messages.find((item) => item.uid === uid) || null);
  if (isNarrow()) els.app.classList.add('show-reader');

  try {
    // 默认加载远程图片，完整展示邮件内容；仍保留服务端消毒与图片阻止开关。
    const message = await api.getMessage(accountId, { folder, uid, allowRemoteImages: true });
    if (
      requestId !== messageRequestId ||
      accountId !== state.currentAccountId ||
      folder !== state.currentFolder ||
      state.selectedUid !== uid
    ) {
      return;
    }
    state.currentMessage = message;
    rememberMessageParticipants(accountId, message);
    if (message.seen) markMessageSeenLocally(uid, true);
    renderReader(message);
  } catch (error) {
    if (requestId !== messageRequestId || state.selectedUid !== uid) return;
    renderReaderError(`无法打开这封邮件：${error.message}`);
  }
}

function updateSelectionInList() {
  for (const item of els.messageList.querySelectorAll('li[data-uid]')) {
    const selected = Number(item.dataset.uid) === state.selectedUid;
    const button = item.querySelector('.message-item');
    if (button) button.classList.toggle('is-selected', selected);
    item.classList.toggle('is-open', selected);
  }
}

/** 邮件是否因当前筛选（只看未读 / 只看星标）而应隐藏。 */
function hiddenByFilters(message) {
  return (state.unreadOnly && message.seen) || (state.flaggedOnly && !message.flagged);
}

/** 标志位变化后移除不再匹配筛选的邮件，避免筛选列表里残留已读或已取消星标的邮件。 */
function pruneFilteredMessages(uids) {
  const hidden = uids.filter((uid) => {
    const message = state.messages.find((item) => item.uid === uid);
    return Boolean(message) && hiddenByFilters(message);
  });
  if (hidden.length > 0) removeMessagesFromList(hidden);
}

function markMessageSeenLocally(uid, seen) {
  const message = state.messages.find((item) => item.uid === uid);
  if (!message || message.seen === seen) return;
  message.seen = seen;
  const folder = state.folders.find((item) => item.path === state.currentFolder);
  if (folder && Number.isFinite(folder.unread)) {
    folder.unread = Math.max(0, folder.unread + (seen ? -1 : 1));
    renderFolders();
    const unread = inboxUnreadCount();
    lastInboxUnread = unread;
    updateDocumentTitle();
    // 本地切换已读不是新邮件，只同步未读缓存，不触发系统通知。
    trackInboxUnread(state.currentAccountId, unread, { notify: false });
  }
  updateMessageDom(message);
  if (seen) pruneFilteredMessages([uid]);
}

function createReaderToolbar(message) {
  const toolbar = document.createElement('div');
  toolbar.className = 'reader-toolbar';

  const back = makeButton('← 返回列表', 'btn ghost back-btn', {
    action: 'back-to-list',
    ariaLabel: '返回邮件列表',
  });

  const actions = document.createElement('div');
  actions.className = 'reader-actions';

  actions.append(
    createLabeledIconButton(ACTION_ICON_PATHS.reply, '回复', {
      action: 'reply',
      ariaLabel: '回复这封邮件',
    }),
    createLabeledIconButton(ACTION_ICON_PATHS.replyAll, '全部回复', {
      action: 'reply-all',
      ariaLabel: '回复全部收件人',
    }),
    createLabeledIconButton(ACTION_ICON_PATHS.forward, '转发', {
      action: 'forward',
      ariaLabel: '转发这封邮件',
    }),
    createIconButton(ACTION_ICON_PATHS.star, {
      action: 'toggle-star',
      ariaLabel: message.flagged ? '取消星标' : '加星标',
      title: message.flagged ? '取消星标' : '加星标',
      filled: Boolean(message.flagged),
    }),
    createIconButton(message.seen ? ACTION_ICON_PATHS.mail : ACTION_ICON_PATHS.mailOpen, {
      action: 'toggle-seen',
      ariaLabel: message.seen ? '标记为未读' : '标记为已读',
      title: message.seen ? '标记为未读' : '标记为已读',
    }),
  );

  const rawLink = createIconButton(ACTION_ICON_PATHS.download, {
    href: rawMessageUrl(state.currentAccountId, {
      folder: message.folder || state.currentFolder,
      uid: message.uid,
    }),
    ariaLabel: '下载邮件原文（.eml）',
    title: '下载原文（.eml）',
  });
  actions.append(rawLink);

  const printButton = createIconButton(ACTION_ICON_PATHS.printer, {
    action: 'print-message',
    ariaLabel: '打印这封邮件',
    title: '打印',
  });
  printButton.classList.add('print-btn');
  actions.append(printButton);

  const destinations = state.folders.filter(
    (folder) => folder?.path && folder.path !== state.currentFolder,
  );
  if (destinations.length > 0) {
    const moveSelect = document.createElement('select');
    moveSelect.className = 'move-select';
    moveSelect.setAttribute('aria-label', '移动邮件到文件夹');
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '移动到…';
    moveSelect.append(placeholder);
    for (const folder of destinations) {
      const option = document.createElement('option');
      option.value = folder.path;
      option.textContent = folderDisplayName(folder);
      moveSelect.append(option);
    }
    moveSelect.addEventListener('change', () => {
      if (!moveSelect.value) return;
      moveCurrentMessage(message, moveSelect.value, moveSelect);
    });
    actions.append(moveSelect);
  }

  const permanent = isTrashFolder(message.folder || state.currentFolder);
  actions.append(
    createIconButton(ACTION_ICON_PATHS.trash, {
      action: 'delete-message',
      ariaLabel: permanent ? '永久删除这封邮件' : '删除这封邮件',
      title: permanent ? '永久删除这封邮件' : '删除这封邮件',
      danger: true,
    }),
  );

  toolbar.append(back, actions);
  return toolbar;
}

async function moveCurrentMessage(message, target, select) {
  if (!state.currentAccountId || !message) return;
  const accountId = state.currentAccountId;
  const folder = message.folder || state.currentFolder;
  const snapshot = { ...message, folder };
  const index = state.messages.findIndex((item) => item.uid === message.uid);
  select.disabled = true;
  try {
    const result = await api.moveMessage(accountId, {
      folder,
      uid: message.uid,
      target,
    });
    closeReader();
    removeMessagesFromList([message.uid]);
    await loadFolders();
    toast(
      '邮件已移动',
      'success',
      result?.newUid && target !== folder
        ? {
            actionLabel: '撤销',
            duration: 8000,
            onAction: async () => {
              const restored = await api.moveMessage(accountId, {
                folder: target,
                uid: result.newUid,
                target: folder,
              });
              restoreMessagesIntoList(folder, [
                { index, message: { ...snapshot, uid: restored?.newUid ?? snapshot.uid, folder } },
              ]);
              await loadFolders();
              toast('已撤销移动', 'success');
            },
          }
        : undefined,
    );
  } catch (error) {
    toast(`移动失败：${error.message}`, 'error');
    select.disabled = false;
    select.value = '';
  }
}

function renderReader(message) {
  cleanupIframeObserver();
  state.currentMessage = message;
  const scrollHost = els.reader;

  const toolbar = createReaderToolbar(message);

  const article = document.createElement('article');
  article.className = 'reader-article';
  scrollHost.replaceChildren(toolbar, article);
  scrollHost.scrollTop = 0;

  const subject = document.createElement('h1');
  subject.className = 'reader-subject';
  subject.textContent = displaySubject(message.subject);
  article.append(subject);

  article.append(createReaderHead(message));

  const blockedCount = Number(message.blockedRemoteImages) || 0;
  if (blockedCount > 0) {
    const banner = document.createElement('div');
    banner.className = 'blocked-banner';
    const text = document.createElement('span');
    text.textContent = `已阻止 ${blockedCount} 张远程图片，以保护你的隐私。`;
    banner.append(
      text,
      makeButton('显示远程图片', 'btn ghost', {
        action: 'show-images',
        ariaLabel: '为当前邮件加载远程图片',
      }),
    );
    article.append(banner);
  }

  const attachments = Array.isArray(message.attachments)
    ? message.attachments.filter((attachment) => !attachment.inline)
    : [];
  if (attachments.length > 0) {
    article.append(createAttachmentsSection(attachments, message));
  }

  const body = document.createElement('div');
  body.className = 'mail-body';
  article.append(body);
  const html = typeof message.html === 'string' ? message.html.trim() : '';
  const text = typeof message.text === 'string' ? message.text : '';
  const footer = createReaderFooterActions();
  article.append(footer);

  if (html) {
    // 正文就绪前隐藏底部操作，避免按钮先出现又被内容推走。
    footer.hidden = true;
    renderHtmlBody(body, html, text, () => {
      footer.hidden = false;
    });
  } else if (text.trim()) {
    renderPlainTextBody(body, text);
  } else {
    const empty = document.createElement('div');
    empty.className = 'state-box';
    empty.textContent = '这封邮件没有可显示的正文。';
    body.append(empty);
  }
}

/** 正文末尾的快捷操作：长邮件读到底部后无需滚回顶部再回复。 */
function createReaderFooterActions() {
  const footer = document.createElement('div');
  footer.className = 'reader-footer-actions';
  footer.append(
    makeButton('回复', 'btn ghost', { action: 'reply', ariaLabel: '回复这封邮件' }),
    makeButton('全部回复', 'btn ghost', { action: 'reply-all', ariaLabel: '回复全部收件人' }),
    makeButton('转发', 'btn ghost', { action: 'forward', ariaLabel: '转发这封邮件' }),
    makeButton('打印', 'btn ghost', { action: 'print-message', ariaLabel: '打印这封邮件' }),
    makeButton('上一封', 'btn ghost', { action: 'prev-message', ariaLabel: '阅读上一封邮件' }),
    makeButton('下一封', 'btn ghost', { action: 'next-message', ariaLabel: '阅读下一封邮件' }),
    makeButton('回到顶部', 'btn ghost small back-to-top', {
      action: 'scroll-reader-top',
      ariaLabel: '回到邮件顶部',
    }),
  );
  return footer;
}

function renderHtmlBody(container, html, fallbackText, onReady) {
  const sequence = ++mailBodySequence;
  const wrapper = document.createElement('div');
  wrapper.className = 'mail-html-frame is-loading';
  const placeholder = createMailBodyPlaceholder();
  const iframe = document.createElement('iframe');
  iframe.className = 'mail-html';
  iframe.title = '邮件正文';
  iframe.setAttribute('sandbox', 'allow-same-origin allow-popups allow-popups-to-escape-sandbox');
  iframe.setAttribute('referrerpolicy', 'no-referrer');
  wrapper.append(placeholder, iframe);
  container.append(wrapper);

  try {
    const doc = iframe.contentDocument;
    if (!doc) throw new Error('无法创建邮件正文容器');
    doc.open();
    doc.write(buildMailDocument(html));
    doc.close();
    wireMailLinks(doc);
    // 等图片就绪后再一次性展开正文，避免图片陆续加载把内容反复撑高。
    waitForMailImages(doc, 1000).then(() => {
      if (sequence !== mailBodySequence || !wrapper.isConnected) return;
      revealMailBody(wrapper, iframe, doc, placeholder);
      onReady?.();
    });
  } catch {
    wrapper.remove();
    if (fallbackText && fallbackText.trim()) {
      renderPlainTextBody(container, fallbackText);
    } else {
      const empty = document.createElement('div');
      empty.className = 'state-box';
      empty.textContent = '这封邮件暂时无法显示。';
      container.append(empty);
    }
    onReady?.();
  }
}

/** 正文占位：图片加载完成前用与邮件相近的骨架撑住高度。 */
function createMailBodyPlaceholder() {
  const box = document.createElement('div');
  box.className = 'mail-body-placeholder';
  box.setAttribute('aria-hidden', 'true');
  box.append(createReaderSkeleton({ banner: true }));
  return box;
}

function measureIframeHeight(doc) {
  try {
    const body = doc.body;
    if (!body) return 0;
    return Math.max(body.scrollHeight, doc.documentElement?.scrollHeight || 0);
  } catch {
    return 0;
  }
}

/** 正文就绪：先按最终高度展开，再开启高度过渡处理后续图片加载。 */
function revealMailBody(wrapper, iframe, doc, placeholder) {
  const height = Math.max(measureIframeHeight(doc), 80);
  iframe.style.height = `${height}px`;
  wrapper.classList.remove('is-loading');
  // 强制浏览器先按最终高度完成布局，避免首次展开时播放从 0 拉高的动画。
  void iframe.offsetHeight;
  applyMailSurfaceTheme(doc);
  wrapper.classList.add('is-ready');
  placeholder.remove();
  observeIframeHeight(iframe, doc);
  watchIframeImages(iframe, doc);
}

/**
 * 根据邮件实际底色切换文字颜色：浅色模板用深色字，避免暗色模式下出现浅底浅字。
 * 在正文展开前采样多个位置，透明区域按应用暗色背景处理。
 */
function applyMailSurfaceTheme(doc) {
  try {
    const body = doc.body;
    if (!body) return;
    const width = body.clientWidth || Math.round(body.getBoundingClientRect().width);
    const height = body.clientHeight || body.scrollHeight;
    if (!width || !height) return;
    let light = 0;
    let dark = 0;
    for (const xRatio of [0.5, 0.2, 0.8]) {
      for (const y of [80, 200, 340, 520, 720]) {
        if (y >= height) continue;
        const rgb = sampledBackground(doc, width * xRatio, y);
        if (!rgb) {
          dark += 1;
          continue;
        }
        if (relativeLuminance(rgb) > 0.62) light += 1;
        else dark += 1;
      }
    }
    doc.documentElement.classList.toggle('mail-light', light > dark);
  } catch {
    // 跨文档访问失败时保持默认配色。
  }
}

/** 从采样点向上查找第一个不透明背景色。 */
function sampledBackground(doc, x, y) {
  let node = doc.elementFromPoint(x, y);
  while (node && node !== doc.documentElement) {
    const rgba = parseRgbaColor(getComputedStyle(node).backgroundColor);
    if (rgba && rgba.a > 0.5) return rgba;
    node = node.parentElement;
  }
  return null;
}

function parseRgbaColor(value) {
  const match = String(value || '').match(/^rgba?\(([^)]+)\)$/);
  if (!match) return null;
  const parts = match[1].split(',').map((item) => Number.parseFloat(item));
  if (parts.length < 3 || parts.some((item) => Number.isNaN(item))) return null;
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
}

function relativeLuminance({ r, g, b }) {
  const channel = (value) => {
    const ratio = value / 255;
    return ratio <= 0.03928 ? ratio / 12.92 : ((ratio + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** 等待邮件正文内的图片加载完成；超过时限先展示，剩余图片继续平滑补高。 */
function waitForMailImages(doc, timeoutMs) {
  let images = [];
  try {
    images = Array.from(doc.images || []);
  } catch {
    return Promise.resolve();
  }
  const pending = images.filter((image) => !image.complete);
  if (pending.length === 0) return Promise.resolve();
  const loaded = Promise.all(
    pending.map(
      (image) =>
        new Promise((resolve) => {
          image.addEventListener('load', resolve, { once: true });
          image.addEventListener('error', resolve, { once: true });
        }),
    ),
  );
  return Promise.race([loaded, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
}

/** 纯文本正文：保留换行，并把 http(s) 链接渲染为可点击链接。 */
function renderPlainTextBody(container, text) {
  const pre = document.createElement('pre');
  pre.className = 'mail-text';
  for (const part of splitLinks(text)) {
    if (part.type === 'link') {
      const anchor = document.createElement('a');
      anchor.href = part.value;
      anchor.textContent = part.value;
      anchor.target = '_blank';
      anchor.rel = 'noreferrer noopener';
      pre.append(anchor);
    } else {
      pre.append(document.createTextNode(part.value));
    }
  }
  container.append(pre);
}

/** HTML 正文中的 http(s) 链接改在新标签页打开，避免阅读区被导航离开。 */
function wireMailLinks(doc) {
  doc.addEventListener('click', (event) => {
    const anchor = event.target && typeof event.target.closest === 'function'
      ? event.target.closest('a[href]')
      : null;
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    if (!/^https?:\/\//i.test(href)) return;
    event.preventDefault();
    window.open(href, '_blank', 'noopener,noreferrer');
  });
}

function buildMailDocument(html) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style>
html,body{margin:0;padding:0;background:transparent;}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-size:14.5px;line-height:1.7;color:#1d2431;word-break:break-word;overflow-wrap:anywhere;}
img{max-width:100%!important;height:auto;}
img.mail-image:not(.is-loaded){background-color:#eef1f6;border-radius:4px;}
table{max-width:100%;border-collapse:collapse;}
pre{white-space:pre-wrap;word-break:break-word;}
@media (max-width:600px){
  html,body{width:100%!important;overflow-x:hidden!important;}
  /* 固定宽度排版的邮件在窄屏下改为流式，避免正文被横向裁切。 */
  table{width:100%!important;max-width:100%!important;}
  td{word-break:break-word!important;overflow-wrap:anywhere!important;}
}
a{color:#2563eb;}
blockquote{margin:8px 0;padding-left:12px;border-left:3px solid #d6dbe5;color:#5a6377;}
@media (prefers-color-scheme: dark){body{color:#e6eaf2;}a{color:#8ab4ff;}blockquote{border-left-color:#3a4557;color:#a7b0c0;}img.mail-image:not(.is-loaded){background-color:#2a3242;}}
html.mail-light body{color:#1d2431;}
html.mail-light a{color:#2563eb;}
html.mail-light blockquote{border-left-color:#d6dbe5;color:#5a6377;}
</style></head><body>${html}</body></html>`;
}

function applyIframeHeight(iframe, doc) {
  const height = Math.max(measureIframeHeight(doc), 80);
  if (height > 0 && Math.abs(height - (Number.parseFloat(iframe.style.height) || 0)) > 1) {
    iframe.style.height = `${height}px`;
  }
}

function observeIframeHeight(iframe, doc) {
  const apply = () => applyIframeHeight(iframe, doc);

  if (typeof ResizeObserver === 'function' && doc.body) {
    activeIframeObserver = new ResizeObserver(apply);
    activeIframeObserver.observe(doc.body);
  }
  requestAnimationFrame(apply);
  setTimeout(apply, 150);
  setTimeout(apply, 700);
}

/** 远程图片加载完成后重新计算高度，避免正文被截断；同时维护图片占位状态。 */
function watchIframeImages(iframe, doc) {
  let images = [];
  try {
    images = Array.from(doc.images || []);
  } catch {
    return;
  }
  for (const image of images) {
    decorateMailImage(image);
    if (image.complete) {
      applyIframeHeight(iframe, doc);
      continue;
    }
    const done = () => applyIframeHeight(iframe, doc);
    image.addEventListener('load', done, { once: true });
    image.addEventListener('error', done, { once: true });
  }
}

/** 图片加载前显示浅色占位，加载后移除，减少空白闪烁。 */
function decorateMailImage(image) {
  image.classList.add('mail-image');
  if (image.complete) {
    image.classList.add('is-loaded');
    return;
  }
  const done = () => image.classList.add('is-loaded');
  image.addEventListener('load', done, { once: true });
  image.addEventListener('error', done, { once: true });
}

function cleanupIframeObserver() {
  if (activeIframeObserver) {
    activeIframeObserver.disconnect();
    activeIframeObserver = null;
  }
}

/** 附件类型 → 图标色块与中文分类，参照主流邮箱的附件卡片。 */
const ATTACHMENT_EXT_KINDS = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', bmp: 'image', svg: 'image', heic: 'image',
  pdf: 'pdf',
  doc: 'doc', docx: 'doc', rtf: 'doc', odt: 'doc', pages: 'doc', wps: 'doc',
  xls: 'sheet', xlsx: 'sheet', csv: 'sheet', ods: 'sheet', numbers: 'sheet',
  ppt: 'slide', pptx: 'slide', odp: 'slide', key: 'slide',
  zip: 'archive', rar: 'archive', '7z': 'archive', tar: 'archive', gz: 'archive', bz2: 'archive',
  txt: 'text', md: 'text', json: 'text', xml: 'text', log: 'text',
  mp3: 'audio', wav: 'audio', m4a: 'audio', flac: 'audio', aac: 'audio', ogg: 'audio',
  mp4: 'video', mov: 'video', mkv: 'video', avi: 'video', webm: 'video',
};

const ATTACHMENT_KIND_META = {
  image: { short: 'IMG', label: '图片' },
  pdf: { short: 'PDF', label: 'PDF' },
  doc: { short: 'DOC', label: '文档' },
  sheet: { short: 'XLS', label: '表格' },
  slide: { short: 'PPT', label: '演示文稿' },
  archive: { short: 'ZIP', label: '压缩包' },
  text: { short: 'TXT', label: '文本' },
  audio: { short: 'AUD', label: '音频' },
  video: { short: 'VID', label: '视频' },
  file: { short: 'FILE', label: '文件' },
};

function attachmentKind(contentType, filename) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  const ext = String(filename || '').split('.').pop().toLowerCase();
  let tone = ATTACHMENT_EXT_KINDS[ext] || '';
  if (!tone) {
    if (type === 'application/pdf') tone = 'pdf';
    else if (type.startsWith('image/')) tone = 'image';
    else if (type.startsWith('audio/')) tone = 'audio';
    else if (type.startsWith('video/')) tone = 'video';
    else if (type.includes('zip') || type.includes('compressed') || type.includes('tar')) tone = 'archive';
    else if (type.includes('word') || type.includes('opendocument.text')) tone = 'doc';
    else if (type.includes('sheet') || type.includes('excel')) tone = 'sheet';
    else if (type.includes('presentation') || type.includes('powerpoint')) tone = 'slide';
    else if (type.startsWith('text/')) tone = 'text';
    else tone = 'file';
  }
  return { tone, ...(ATTACHMENT_KIND_META[tone] || ATTACHMENT_KIND_META.file) };
}

function createAttachmentsSection(attachments, message) {
  const section = document.createElement('section');
  section.className = 'attachments';
  const title = document.createElement('h3');
  title.textContent = `附件（${attachments.length}）`;
  const list = document.createElement('ul');
  list.className = 'attachment-list';

  attachments.forEach((attachment, position) => {
    const index = Number.isFinite(attachment.index) ? attachment.index : position;
    const filename = attachment.filename || `附件${index + 1}`;
    const kind = attachmentKind(attachment.contentType, filename);
    const href = attachmentUrl(state.currentAccountId, {
      folder: message.folder || state.currentFolder,
      uid: message.uid,
      index,
    });
    const sizeValue = Number(attachment.size) || 0;
    const sizeText = formatSize(attachment.size) || '大小未知';

    const item = document.createElement('li');
    item.className = 'attachment-item';

    // 卡片主体整块可点击下载，图标 + 文件名 + 分类大小两行信息。
    const link = document.createElement('a');
    link.className = 'attachment-link';
    link.href = href;
    link.download = filename;
    link.title = `下载 ${filename}`;

    const icon = document.createElement('span');
    icon.className = `attachment-icon tone-${kind.tone}`;
    icon.textContent = kind.short;
    icon.setAttribute('aria-hidden', 'true');

    const text = document.createElement('span');
    text.className = 'attachment-text';
    const name = document.createElement('span');
    name.className = 'attachment-name';
    name.textContent = filename;
    const meta = document.createElement('span');
    meta.className = 'attachment-meta';
    meta.textContent = `${kind.label} · ${sizeText}`;
    text.append(name, meta);

    link.append(icon, text);

    const actions = document.createElement('span');
    actions.className = 'attachment-actions';

    if (previewKind(attachment.contentType) && (!sizeValue || sizeValue <= MAX_PREVIEW_BYTES)) {
      const preview = createIconButton(ACTION_ICON_PATHS.eye, {
        ariaLabel: `预览 ${filename}`,
        title: '预览',
        action: 'preview-attachment',
      });
      preview.classList.add('attachment-action');
      Object.assign(preview.dataset, {
        folder: message.folder || state.currentFolder,
        uid: String(message.uid),
        index: String(index),
        filename,
        contentType: attachment.contentType || '',
        size: String(sizeValue),
      });
      actions.append(preview);
    }

    const download = createIconButton(ACTION_ICON_PATHS.download, {
      ariaLabel: `下载 ${filename}`,
      title: '下载',
      href,
    });
    download.setAttribute('download', filename);
    download.classList.add('attachment-action');
    actions.append(download);

    item.append(link, actions);
    list.append(item);
  });

  section.append(title, list);
  return section;
}

function previewKind(contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (IMAGE_PREVIEW_TYPES.has(type)) return 'image';
  if (TEXT_PREVIEW_TYPES.has(type)) return 'text';
  return '';
}

async function previewAttachment({ folder, uid, index, filename, contentType, size }) {
  const kind = previewKind(contentType);
  if (!kind) return;
  if (size > MAX_PREVIEW_BYTES) {
    toast('附件超过 1MB，请下载后查看。', 'error');
    return;
  }

  const url = attachmentUrl(state.currentAccountId, { folder, uid, index });
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    if (blob.size > MAX_PREVIEW_BYTES) {
      toast('附件超过 1MB，请下载后查看。', 'error');
      return;
    }

    if (kind === 'image') {
      const objectUrl = URL.createObjectURL(new Blob([blob], { type: contentType.split(';')[0].trim() }));
      openAttachmentPreview({ kind, filename, url, objectUrl });
    } else {
      let text = await blob.text();
      let truncated = false;
      if (text.length > MAX_TEXT_PREVIEW_CHARS) {
        text = text.slice(0, MAX_TEXT_PREVIEW_CHARS);
        truncated = true;
      }
      openAttachmentPreview({ kind, filename, url, text, truncated });
    }
  } catch (error) {
    toast(`附件预览失败：${error.message}`, 'error');
  }
}

function openAttachmentPreview({ kind, filename, url, objectUrl, text, truncated }) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal wide';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');

  const header = document.createElement('div');
  header.className = 'modal-header';
  const heading = document.createElement('h2');
  heading.textContent = filename;
  const close = makeButton('✕', 'modal-close', { ariaLabel: '关闭附件预览' });
  header.append(heading, close);

  const body = document.createElement('div');
  body.className = 'modal-body preview-body';
  if (kind === 'image') {
    const image = document.createElement('img');
    image.className = 'attachment-image-preview';
    image.alt = filename;
    image.src = objectUrl;
    body.append(image);
  } else {
    const pre = document.createElement('pre');
    pre.className = 'attachment-text-preview';
    pre.textContent = text;
    body.append(pre);
    if (truncated) {
      const note = document.createElement('p');
      note.className = 'preview-note';
      note.textContent = '文件较大，仅显示前 200KB 内容，可下载后查看完整文件。';
      body.append(note);
    }
  }

  const footer = document.createElement('div');
  footer.className = 'modal-footer';
  const download = document.createElement('a');
  download.className = 'btn primary';
  download.href = url;
  download.download = filename;
  download.textContent = '下载附件';
  footer.append(download);

  modal.append(header, body, footer);
  overlay.append(modal);

  close.addEventListener('click', () => closeModal(overlay));
  showModal(overlay, {
    onClose: () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    },
  });
}

/** 窄屏加载态工具栏占位：与加载完成后的按钮行等高，避免正文随工具栏收起而跳动。 */
function createReaderActionsPlaceholder() {
  const actions = document.createElement('div');
  actions.className = 'reader-actions reader-actions-placeholder';
  actions.setAttribute('aria-hidden', 'true');
  for (const paths of [
    ACTION_ICON_PATHS.reply,
    ACTION_ICON_PATHS.replyAll,
    ACTION_ICON_PATHS.forward,
    ACTION_ICON_PATHS.star,
    ACTION_ICON_PATHS.mail,
    ACTION_ICON_PATHS.download,
  ]) {
    const item = document.createElement('span');
    item.className = 'icon-btn';
    item.append(createSvgIcon(paths, 16));
    actions.append(item);
  }
  if (state.folders.some((folder) => folder?.path && folder.path !== state.currentFolder)) {
    const move = document.createElement('span');
    move.className = 'move-select';
    move.textContent = '移动到…';
    actions.append(move);
  }
  const remove = document.createElement('span');
  remove.className = 'icon-btn';
  remove.append(createSvgIcon(ACTION_ICON_PATHS.trash, 16));
  actions.append(remove);
  return actions;
}

function renderReaderLoading(preview = null) {
  cleanupIframeObserver();
  state.currentMessage = null;
  const nodes = [];
  // 工具栏始终占位，避免正文到达后标题被工具栏挤下去。
  const toolbar = document.createElement('div');
  toolbar.className = 'reader-toolbar';
  if (isNarrow()) {
    toolbar.append(
      makeButton('← 返回列表', 'btn ghost back-btn', {
        action: 'back-to-list',
        ariaLabel: '返回邮件列表',
      }),
    );
  }
  const status = document.createElement('span');
  status.className = 'reader-toolbar-status';
  const spinner = document.createElement('span');
  spinner.className = 'spinner';
  status.append(spinner, document.createTextNode('正在加载邮件…'));
  toolbar.append(status);
  if (isNarrow()) toolbar.append(createReaderActionsPlaceholder());
  nodes.push(toolbar);

  if (preview) {
    const article = document.createElement('article');
    article.className = 'reader-article';
    const subject = document.createElement('h1');
    subject.className = 'reader-subject';
    subject.textContent = displaySubject(preview.subject);
    article.append(subject);
    article.append(createReaderHead(preview));
    if (preview.hasAttachments) {
      // 预留附件卡片高度，避免附件区加载完成后把正文整体往下推。
      article.append(createAttachmentSkeleton());
    }
    const loadingBox = document.createElement('div');
    loadingBox.className = 'reader-loading-body';
    loadingBox.append(createReaderSkeleton({ banner: true }));
    article.append(loadingBox);
    nodes.push(article);
  } else {
    const row = document.createElement('div');
    row.className = 'loading-row reader-loading';
    const spinner = document.createElement('span');
    spinner.className = 'spinner';
    row.append(spinner, document.createTextNode('正在加载邮件…'));
    nodes.push(row);
  }
  els.reader.replaceChildren(...nodes);
  els.reader.scrollTop = 0;
}

/** 正文加载中的骨架屏：含大图块与文本行，更接近真实邮件版式。 */
function createReaderSkeleton({ banner = false } = {}) {
  const box = document.createElement('div');
  box.className = 'reader-skeleton';
  box.setAttribute('role', 'status');
  box.setAttribute('aria-label', '正在加载邮件正文');
  if (banner) {
    const block = document.createElement('span');
    block.className = 'skeleton-banner';
    box.append(block);
  }
  for (const width of ['w-55', 'w-90', 'w-80', 'w-95', 'w-70', 'w-85']) {
    const line = document.createElement('span');
    line.className = `skeleton-line ${width}`;
    box.append(line);
  }
  return box;
}

/** 附件区占位卡片，减少附件加载完成后的布局位移。 */
function createAttachmentSkeleton() {
  const row = document.createElement('div');
  row.className = 'attachment-skeleton';
  const icon = document.createElement('span');
  icon.className = 'attachment-skeleton-icon skeleton-line';
  const text = document.createElement('span');
  text.className = 'attachment-skeleton-text';
  const first = document.createElement('span');
  first.className = 'skeleton-line w-55';
  const second = document.createElement('span');
  second.className = 'skeleton-line w-30';
  text.append(first, second);
  row.append(icon, text);
  return row;
}

function renderReaderError(message) {
  cleanupIframeObserver();
  const toolbar = document.createElement('div');
  toolbar.className = 'reader-toolbar';
  toolbar.append(
    makeButton('← 返回列表', 'btn ghost back-btn', {
      action: 'back-to-list',
      ariaLabel: '返回邮件列表',
    }),
  );
  const box = document.createElement('div');
  box.className = 'state-box error';
  box.style.margin = '20px 24px';
  const title = document.createElement('span');
  title.className = 'state-title';
  title.textContent = '邮件打开失败';
  box.append(title, document.createTextNode(message));
  if (state.selectedUid) {
    box.append(
      makeButton('重试', 'btn small', { action: 'retry-open-message', ariaLabel: '重新打开邮件' }),
    );
  }
  els.reader.replaceChildren(toolbar, box);
}

function renderReaderPlaceholder() {
  const placeholder = document.createElement('div');
  placeholder.className = 'reader-placeholder';
  const icon = document.createElement('span');
  icon.className = 'placeholder-icon';
  icon.textContent = '✉';
  icon.setAttribute('aria-hidden', 'true');
  const text = document.createElement('p');
  text.className = 'placeholder-title';
  text.textContent = '选择一封邮件开始阅读';
  const hints = document.createElement('p');
  hints.className = 'placeholder-hints';
  const shortcuts = [
    ['C', '写信'],
    ['/', '搜索'],
    ['?', '快捷键'],
  ];
  shortcuts.forEach(([key, label], index) => {
    if (index > 0) hints.append(document.createTextNode(' · '));
    const kbd = document.createElement('kbd');
    kbd.textContent = key;
    hints.append(kbd, document.createTextNode(` ${label}`));
  });
  placeholder.append(icon, text, hints);
  els.reader.replaceChildren(placeholder);
}

function closeReader() {
  state.currentMessage = null;
  state.selectedUid = null;
  els.app.classList.remove('show-reader');
  cleanupIframeObserver();
  renderReaderPlaceholder();
  updateSelectionInList();
}

function clearReader() {
  closeReader();
}

async function toggleStar() {
  const message = state.currentMessage;
  if (!message) return;
  beginFlagMutation();
  try {
    const result = await api.setFlags(state.currentAccountId, {
      folder: message.folder || state.currentFolder,
      uid: message.uid,
      flagged: !message.flagged,
    });
    message.flagged = Boolean(result?.flagged);
    const listMessage = state.messages.find((item) => item.uid === message.uid);
    if (listMessage) listMessage.flagged = message.flagged;
    updateMessageDom({ ...message, uid: message.uid });
    updateReaderStarButton(message.flagged);
    pruneFilteredMessages([message.uid]);
    toast(message.flagged ? '已加星标' : '已取消星标', 'success');
  } catch (error) {
    toast(`操作失败：${error.message}`, 'error');
  } finally {
    endFlagMutation();
  }
}

/** 列表行悬停快捷星标：不必打开邮件即可加星 / 取消。 */
async function toggleRowStar(uid, button = null) {
  const message = state.messages.find((item) => item.uid === uid);
  if (!message || !state.currentAccountId) return;
  if (button) button.disabled = true;
  beginFlagMutation();
  try {
    const result = await api.setFlags(state.currentAccountId, {
      folder: state.currentFolder,
      uid,
      flagged: !message.flagged,
    });
    // 请求期间列表可能被静默刷新替换，按 UID 取当前对象，避免用旧引用覆盖新状态。
    const current = state.messages.find((item) => item.uid === uid) || message;
    current.flagged = Boolean(result?.flagged);
    if (state.currentMessage && state.currentMessage.uid === uid) {
      state.currentMessage.flagged = current.flagged;
      updateReaderStarButton(current.flagged);
    }
    updateMessageDom(current);
    updateBatchBar();
    pruneFilteredMessages([uid]);
  } catch (error) {
    toast(`操作失败：${error.message}`, 'error');
  } finally {
    if (button) button.disabled = false;
    endFlagMutation();
  }
}

/** 列表行悬停快捷已读切换，同步文件夹未读数与阅读区状态。 */
async function toggleRowSeen(uid, button = null) {
  const message = state.messages.find((item) => item.uid === uid);
  if (!message || !state.currentAccountId) return;
  if (button) button.disabled = true;
  beginFlagMutation();
  try {
    const result = await api.setFlags(state.currentAccountId, {
      folder: state.currentFolder,
      uid,
      seen: !message.seen,
    });
    const seen = Boolean(result?.seen);
    // 静默刷新可能已替换列表对象，用当前对象同步，避免旧引用把行状态改回去。
    const current = state.messages.find((item) => item.uid === uid) || message;
    if (current.seen !== seen) markMessageSeenLocally(uid, seen);
    if (state.currentMessage && state.currentMessage.uid === uid) {
      state.currentMessage.seen = seen;
      updateReaderSeenButton(seen);
    }
    updateMessageDom(current);
  } catch (error) {
    toast(`操作失败：${error.message}`, 'error');
  } finally {
    if (button) button.disabled = false;
    endFlagMutation();
  }
}

async function toggleSeen() {
  const message = state.currentMessage;
  if (!message) return;
  beginFlagMutation();
  try {
    const result = await api.setFlags(state.currentAccountId, {
      folder: message.folder || state.currentFolder,
      uid: message.uid,
      seen: !message.seen,
    });
    message.seen = Boolean(result?.seen);
    const listMessage = state.messages.find((item) => item.uid === message.uid);
    if (listMessage && listMessage.seen !== message.seen) {
      markMessageSeenLocally(message.uid, message.seen);
    }
    updateReaderSeenButton(message.seen);
    pruneFilteredMessages([message.uid]);
    toast(message.seen ? '已标记为已读' : '已标记为未读', 'success');
  } catch (error) {
    toast(`操作失败：${error.message}`, 'error');
  } finally {
    endFlagMutation();
  }
}

function updateReaderStarButton(flagged) {
  const button = els.reader.querySelector('[data-action="toggle-star"]');
  if (!button) return;
  const label = flagged ? '取消星标' : '加星标';
  const icon = button.querySelector('svg');
  if (icon) icon.setAttribute('fill', flagged ? 'currentColor' : 'none');
  button.setAttribute('aria-label', label);
  button.title = label;
}

function updateReaderSeenButton(seen) {
  const button = els.reader.querySelector('[data-action="toggle-seen"]');
  if (!button) return;
  const label = seen ? '标记为未读' : '标记为已读';
  const icon = button.querySelector('svg');
  if (icon) icon.replaceWith(createSvgIcon(seen ? ACTION_ICON_PATHS.mail : ACTION_ICON_PATHS.mailOpen, 17));
  button.setAttribute('aria-label', label);
  button.title = label;
}

async function deleteCurrentMessage() {
  const message = state.currentMessage;
  if (!message) return;
  const folder = message.folder || state.currentFolder;
  const permanent = isTrashFolder(folder);
  const accountId = state.currentAccountId;
  const snapshot = { ...message, folder };
  const index = state.messages.findIndex((item) => item.uid === message.uid);

  // 单封删除与批量删除保持一致，先确认再移入废件箱或永久删除。
  const confirmed = await confirmDialog({
    title: permanent ? '永久删除邮件' : '删除邮件',
    message: permanent
      ? `确定要永久删除「${message.subject || '这封邮件'}」吗？此操作不可恢复。`
      : `确定将「${message.subject || '这封邮件'}」移入废件箱吗？`,
    confirmText: permanent ? '永久删除' : '删除',
    danger: true,
  });
  if (!confirmed) return;

  try {
    const result = await api.deleteMessage(accountId, { folder, uid: message.uid, permanent });
    closeReader();
    removeMessagesFromList([message.uid]);
    loadFolders();
    // 移入废件箱的邮件可在提示条上撤销，永久删除不提供撤销。
    const undoable = !permanent && result?.trash && result?.newUid;
    toast(
      permanent ? '邮件已永久删除' : '邮件已移入废件箱',
      'success',
      undoable
        ? {
            actionLabel: '撤销',
            duration: 8000,
            onAction: async () => {
              const restored = await api.moveMessage(accountId, {
                folder: result.trash,
                uid: result.newUid,
                target: folder,
              });
              restoreMessagesIntoList(folder, [
                { index, message: { ...snapshot, uid: restored?.newUid ?? snapshot.uid, folder } },
              ]);
              await loadFolders();
              toast('已撤销删除', 'success');
            },
          }
        : undefined,
    );
  } catch (error) {
    toast(`删除失败：${error.message}`, 'error');
  }
}

async function reloadWithRemoteImages() {
  const message = state.currentMessage;
  if (!message) return;
  const requestId = ++messageRequestId;
  renderReaderLoading();
  try {
    const full = await api.getMessage(state.currentAccountId, {
      folder: message.folder || state.currentFolder,
      uid: message.uid,
      allowRemoteImages: true,
    });
    if (requestId !== messageRequestId || state.selectedUid !== message.uid) return;
    renderReader(full);
  } catch (error) {
    if (requestId !== messageRequestId || state.selectedUid !== message.uid) return;
    renderReaderError(`远程图片加载失败：${error.message}`);
  }
}

function isTrashFolder(folderPath) {
  const folder = state.folders.find((item) => item.path === folderPath);
  if (folder && typeof folder.specialUse === 'string' && folder.specialUse.toLowerCase() === '\\trash') {
    return true;
  }
  const name = String(folderPath || '').split(/[\\/]/).filter(Boolean).pop() || '';
  return /^(trash|deleted(\s+messages)?|已删除(邮件)?|废件箱)$/i.test(name);
}

/** 已发送 / 草稿箱：列表优先展示收件人。 */
function isOutgoingFolder(folderPath) {
  const folder = state.folders.find((item) => item.path === folderPath);
  const special = typeof folder?.specialUse === 'string' ? folder.specialUse.toLowerCase() : '';
  if (special === '\\sent' || special === '\\drafts') return true;
  const name = String(folderPath || '').split(/[\\/]/).filter(Boolean).pop() || '';
  return /^(sent(\s+messages|\s+mail)?|drafts?|已发送(邮件)?|草稿箱)$/i.test(name);
}

/** 查找「全部邮件」文件夹（Gmail 的 \All），用于跨文件夹搜索。 */
function findAllMailFolder() {
  return (
    state.folders.find((folder) => {
      const special = typeof folder?.specialUse === 'string' ? folder.specialUse.toLowerCase() : '';
      if (special === '\\all') return true;
      const name = folder?.name || folder?.path || '';
      return /^(all mail|所有邮件|全部邮件)$/i.test(name);
    }) || null
  );
}

function isAllMailFolder(folderPath) {
  const all = findAllMailFolder();
  return Boolean(all && all.path === folderPath);
}

/** 当前文件夹没有搜索结果时，切换到「全部邮件」继续搜索。 */
async function searchAllFolders() {
  const all = findAllMailFolder();
  if (!all || all.path === state.currentFolder) return;
  state.currentFolder = all.path;
  saveFolderPreference(state.currentAccountId, all.path);
  state.page = 1;
  state.currentMessage = null;
  state.selectedUid = null;
  closeReader();
  closeSidebar();
  renderFolders();
  updateFolderTitle();
  await loadMessages({ page: 1 });
}

/* ---------------- 写信 / 回复 ---------------- */

function openCompose({ replyTo = null, mode = 'new' } = {}) {
  if (!state.currentAccountId) {
    toast('请先添加账户。', 'error');
    return;
  }

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'compose-title');

  const header = document.createElement('div');
  header.className = 'modal-header';
  const title = document.createElement('h2');
  title.id = 'compose-title';
  title.textContent = replyTo
    ? { reply: '回复邮件', 'reply-all': '全部回复', forward: '转发邮件' }[mode] || '回复邮件'
    : '写新邮件';
  const close = makeButton('✕', 'modal-close', { ariaLabel: '关闭写信窗口' });
  header.append(title, close);

  const form = document.createElement('form');
  form.noValidate = true;
  const body = document.createElement('div');
  body.className = 'modal-body';

  const errorBox = document.createElement('div');
  errorBox.className = 'form-error';
  errorBox.hidden = true;

  const draftNotice = document.createElement('div');
  draftNotice.className = 'draft-notice';
  draftNotice.hidden = true;
  const draftText = document.createElement('span');
  const discardDraft = makeButton('丢弃草稿', 'btn ghost small', { ariaLabel: '丢弃已保存的草稿' });
  draftNotice.append(draftText, discardDraft);

  const toInput = createInput('text', {
    placeholder: 'recipient@example.com，多个地址用逗号分隔',
    autocomplete: 'off',
  });
  const ccInput = createInput('text', {
    placeholder: '可选，多个地址用逗号分隔',
    autocomplete: 'off',
  });
  const bccInput = createInput('text', {
    placeholder: '可选，密送地址不会显示给其他收件人',
    autocomplete: 'off',
  });
  const subjectInput = createInput('text', { placeholder: '邮件主题', autocomplete: 'off' });
  const textArea = document.createElement('textarea');
  textArea.placeholder = '输入正文…';
  textArea.rows = 10;

  if (replyTo) {
    if (mode === 'forward') {
      subjectInput.value = prefixSubject(replyTo.subject, 'Fwd:');
    } else {
      const ownAddress = currentAccountEmail();
      const fromAddresses = addressStrings(replyTo.from);
      const toAddresses = mode === 'reply-all'
        ? uniqueAddressStrings([...fromAddresses, ...addressStrings(replyTo.to)], [ownAddress])
        : uniqueAddressStrings(fromAddresses, [ownAddress]);
      toInput.value = toAddresses.join(', ');
      if (mode === 'reply-all') {
        ccInput.value = uniqueAddressStrings(
          addressStrings(replyTo.cc),
          [ownAddress, ...toAddresses],
        ).join(', ');
      }
      subjectInput.value = prefixSubject(replyTo.subject, 'Re:');
    }
    textArea.value = composeBodyWithSignature(replyTo, mode);
  } else if (mode === 'new') {
    const signature = currentAccountSignature();
    if (signature) textArea.value = `\n\n${signature}`;
  }

  const files = [];
  // 记录初始内容，关闭回复/转发时据此判断是否有需要确认的改动。
  const composeSnapshot = () => ({
    to: toInput.value,
    cc: ccInput.value,
    bcc: bccInput.value,
    subject: subjectInput.value,
    text: textArea.value,
  });
  const initialCompose = composeSnapshot();
  const hasComposeChanges = () => {
    if (files.length > 0) return true;
    const current = composeSnapshot();
    return Object.keys(current).some((key) => current[key] !== initialCompose[key]);
  };
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.multiple = true;
  fileInput.className = 'attachment-input';
  fileInput.hidden = true;
  fileInput.setAttribute('aria-label', '选择附件');

  const pickedList = document.createElement('ul');
  pickedList.className = 'picked-attachments';

  const addFileButton = document.createElement('button');
  addFileButton.type = 'button';
  addFileButton.className = 'btn ghost small attachment-add';
  addFileButton.append(createPaperclipIcon(), document.createTextNode('添加附件'));
  addFileButton.addEventListener('click', () => fileInput.click());

  const dropHint = document.createElement('p');
  dropHint.className = 'attachment-drop-hint';
  dropHint.textContent = `点击添加或直接拖入，最多 ${MAX_ATTACHMENTS} 个、总计 10MB 以内`;

  const pickerHead = document.createElement('div');
  pickerHead.className = 'attachment-head';
  pickerHead.append(addFileButton, dropHint);

  const picker = document.createElement('div');
  picker.className = 'attachment-picker';
  picker.append(fileInput, pickerHead, pickedList);

  const renderPicked = () => {
    pickedList.replaceChildren();
    for (const [index, file] of files.entries()) {
      const item = document.createElement('li');
      item.className = 'picked-attachment';

      const kind = attachmentKind(file.type, file.name);
      const icon = document.createElement('span');
      icon.className = `attachment-icon small tone-${kind.tone}`;
      icon.textContent = kind.short;
      icon.setAttribute('aria-hidden', 'true');

      const text = document.createElement('span');
      text.className = 'picked-text';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = file.name;
      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = `${kind.label} · ${formatSize(file.size)}`;
      text.append(name, meta);

      const remove = makeButton('✕', '', { ariaLabel: `移除附件 ${file.name}` });
      remove.addEventListener('click', () => {
        files.splice(index, 1);
        renderPicked();
      });
      item.append(icon, text, remove);
      pickedList.append(item);
    }

    if (files.length === 0) {
      dropHint.textContent = `点击添加或直接拖入，最多 ${MAX_ATTACHMENTS} 个、总计 10MB 以内`;
    } else {
      const total = files.reduce((sum, file) => sum + file.size, 0);
      dropHint.textContent = `已添加 ${files.length} / ${MAX_ATTACHMENTS} 个附件 · 共 ${formatSize(total)} / 10MB`;
    }
    // 达到数量上限后禁用添加按钮，移除附件后自动恢复。
    addFileButton.disabled = files.length >= MAX_ATTACHMENTS;
  };

  const addFiles = (incoming) => {
    const selected = Array.from(incoming || []);
    let changed = false;
    for (const file of selected) {
      if (files.length >= MAX_ATTACHMENTS) {
        toast(`最多只能添加 ${MAX_ATTACHMENTS} 个附件。`, 'error');
        break;
      }
      if (file.size === 0) {
        toast(`附件「${file.name}」为空，已跳过。`, 'error');
        continue;
      }
      const currentTotal = files.reduce((sum, item) => sum + item.size, 0);
      if (currentTotal + file.size > MAX_ATTACHMENT_TOTAL) {
        toast(`附件总大小不能超过 10MB，「${file.name}」未添加。`, 'error');
        continue;
      }
      files.push(file);
      changed = true;
    }
    if (changed) renderPicked();
  };

  fileInput.addEventListener('change', () => {
    const selected = Array.from(fileInput.files || []);
    fileInput.value = '';
    addFiles(selected);
  });

  // 支持把文件直接拖入附件区域，与点击选择共用同一套数量与体积校验。
  let dragDepth = 0;
  const hasFiles = (dataTransfer) => Array.from(dataTransfer?.types || []).includes('Files');
  const setDragActive = (active) => picker.classList.toggle('is-dragover', active);

  picker.addEventListener('dragenter', (event) => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepth += 1;
    setDragActive(true);
  });
  picker.addEventListener('dragover', (event) => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  picker.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDragActive(false);
  });
  picker.addEventListener('drop', (event) => {
    event.preventDefault();
    dragDepth = 0;
    setDragActive(false);
    if (hasFiles(event.dataTransfer)) addFiles(event.dataTransfer.files);
  });

  const toField = createField({ label: '收件人', input: toInput });
  const ccField = createField({ label: '抄送', optional: true, input: ccInput });
  const bccField = createField({ label: '密送', optional: true, input: bccInput });
  ccField.hidden = true;
  bccField.hidden = true;

  // 默认收起抄送/密送，点击入口或已有内容时再展开，减少写信窗口的纵向占用。
  const extraToggles = document.createElement('div');
  extraToggles.className = 'compose-extra-toggles';
  const ccToggle = makeButton('+ 抄送', 'mini-btn', { type: 'button', ariaLabel: '添加抄送' });
  const bccToggle = makeButton('+ 密送', 'mini-btn', { type: 'button', ariaLabel: '添加密送' });
  extraToggles.append(ccToggle, bccToggle);
  const syncExtraToggles = () => {
    extraToggles.hidden = ccToggle.hidden && bccToggle.hidden;
  };
  const revealCc = ({ focus = false } = {}) => {
    ccField.hidden = false;
    ccToggle.hidden = true;
    syncExtraToggles();
    if (focus) ccInput.focus();
  };
  const revealBcc = ({ focus = false } = {}) => {
    bccField.hidden = false;
    bccToggle.hidden = true;
    syncExtraToggles();
    if (focus) bccInput.focus();
  };
  ccToggle.addEventListener('click', () => revealCc({ focus: true }));
  bccToggle.addEventListener('click', () => revealBcc({ focus: true }));
  // 全部回复或恢复草稿时已带抄送/密送，直接展开对应字段。
  if (ccInput.value.trim()) revealCc();
  if (bccInput.value.trim()) revealBcc();

  const subjectField = createField({ label: '主题', input: subjectInput });
  const bodyField = createField({ label: '正文', input: textArea });
  attachRecipientAutocomplete(toInput, toField, state.currentAccountId);
  attachRecipientAutocomplete(ccInput, ccField, state.currentAccountId);
  attachRecipientAutocomplete(bccInput, bccField, state.currentAccountId);

  body.append(
    errorBox,
    draftNotice,
    toField,
    extraToggles,
    ccField,
    bccField,
    subjectField,
    bodyField,
    createField({
      label: '附件',
      optional: true,
      input: picker,
    }),
  );

  for (const [input, field] of [
    [toInput, toField],
    [ccInput, ccField],
    [bccInput, bccField],
    [subjectInput, subjectField],
    [textArea, bodyField],
  ]) {
    input.addEventListener('input', () => setFieldError(field, ''));
  }
  textArea.addEventListener('input', () => setFieldError(subjectField, ''));

  const footer = document.createElement('div');
  footer.className = 'modal-footer';
  const status = document.createElement('span');
  status.className = 'form-status';
  const sendHint = IS_MAC ? '⌘ + Enter 发送' : 'Ctrl + Enter 发送';
  status.textContent = sendHint;
  const cancel = makeButton('取消', 'btn ghost');
  const send = makeButton('发送', 'btn primary', { type: 'submit' });
  footer.append(status, cancel, send);

  let draftTimer = null;
  let draftAutosave = true;
  let flashDraftSaved = () => {};
  let flushDraft = () => {};
  if (!replyTo && mode === 'new' && state.currentAccountId) {
    const accountId = state.currentAccountId;
    const draft = loadDraft(accountId);
    if (draftHasContent(draft)) {
      toInput.value = draft.to || '';
      ccInput.value = draft.cc || '';
      bccInput.value = draft.bcc || '';
      subjectInput.value = draft.subject || '';
      textArea.value = draft.text || '';
      draftText.textContent = `已恢复 ${formatDraftTime(draft.savedAt)} 保存的草稿，附件不会保存。`;
      draftNotice.hidden = false;
      if (ccInput.value.trim()) revealCc();
      if (bccInput.value.trim()) revealBcc();
    }

    const writeDraftNow = () => {
      if (!draftAutosave) return;
      clearTimeout(draftTimer);
      const value = {
        to: toInput.value,
        cc: ccInput.value,
        bcc: bccInput.value,
        subject: subjectInput.value,
        text: textArea.value,
      };
      if (Object.values(value).some((item) => item.trim())) {
        saveDraft(accountId, value);
        flashDraftSaved();
      } else {
        clearDraft(accountId);
      }
    };
    const persistDraft = () => {
      if (!draftAutosave) return;
      clearTimeout(draftTimer);
      draftTimer = setTimeout(writeDraftNow, 400);
    };
    flushDraft = writeDraftNow;
    activeDraftFlush = writeDraftNow;
    for (const input of [toInput, ccInput, bccInput, subjectInput, textArea]) {
      input.addEventListener('input', persistDraft);
    }

    discardDraft.addEventListener('click', () => {
      clearDraft(accountId);
      toInput.value = '';
      ccInput.value = '';
      bccInput.value = '';
      subjectInput.value = '';
      textArea.value = '';
      draftNotice.hidden = true;
      // 丢弃后回到默认的紧凑布局，重新显示抄送/密送入口。
      ccField.hidden = true;
      bccField.hidden = true;
      ccToggle.hidden = false;
      bccToggle.hidden = false;
      syncExtraToggles();
      toInput.focus();
    });
  }

  form.append(body, footer);
  modal.append(header, form);
  overlay.append(modal);

  const setError = (message) => {
    errorBox.hidden = !message;
    errorBox.textContent = message || '';
  };

  let busy = false;
  let hintTimer = null;
  flashDraftSaved = () => {
    if (busy) return;
    clearTimeout(hintTimer);
    status.textContent = '草稿已自动保存';
    hintTimer = setTimeout(() => {
      if (!busy) status.textContent = sendHint;
    }, 1800);
  };
  const setBusy = (value) => {
    busy = value;
    clearTimeout(hintTimer);
    send.disabled = value;
    cancel.disabled = value;
    close.disabled = value;
    send.textContent = value ? '发送中…' : '发送';
    status.replaceChildren();
    if (value) {
      const spinner = document.createElement('span');
      spinner.className = 'spinner';
      status.append(spinner, document.createTextNode('正在发送邮件…'));
    } else {
      status.textContent = sendHint;
    }
  };

  let discardConfirmed = false;
  let closePending = false;

  const confirmDiscard = async () => {
    if (discardConfirmed) return true;
    const ok = await confirmDialog({
      title: '放弃这封邮件？',
      message: '关闭后，本次编辑的内容不会保存。',
      confirmText: '放弃',
      danger: true,
    });
    if (ok) discardConfirmed = true;
    return ok;
  };

  const requestClose = async () => {
    if (busy || closePending) return;
    // 新邮件会自动保存草稿；回复/转发有改动时先确认，避免误丢内容。
    if (replyTo && hasComposeChanges()) {
      closePending = true;
      const ok = await confirmDiscard();
      closePending = false;
      if (!ok) return;
    }
    closeModal(overlay);
  };
  close.addEventListener('click', requestClose);
  cancel.addEventListener('click', requestClose);

  form.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !busy) {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    setError('');

    const to = normalizeRecipientSeparators(toInput.value);
    const cc = normalizeRecipientSeparators(ccInput.value);
    const bcc = normalizeRecipientSeparators(bccInput.value);
    const subject = subjectInput.value.trim();
    const text = textArea.value;

    for (const field of [toField, ccField, bccField, subjectField]) setFieldError(field, '');

    if (!to && !cc && !bcc) {
      setFieldError(toField, '请填写收件人、抄送或密送。');
      toInput.focus();
      return;
    }
    const invalidTo = invalidRecipientText(to);
    if (invalidTo.length > 0) {
      setFieldError(toField, `地址格式不正确：${invalidTo.join('、')}`);
      toInput.focus();
      return;
    }
    const invalidCc = invalidRecipientText(cc);
    if (invalidCc.length > 0) {
      setFieldError(ccField, `地址格式不正确：${invalidCc.join('、')}`);
      ccInput.focus();
      return;
    }
    const invalidBcc = invalidRecipientText(bcc);
    if (invalidBcc.length > 0) {
      setFieldError(bccField, `地址格式不正确：${invalidBcc.join('、')}`);
      bccInput.focus();
      return;
    }
    if (!subject && !text.trim()) {
      setFieldError(subjectField, '请填写主题或正文。');
      subjectInput.focus();
      return;
    }
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    if (totalBytes > MAX_ATTACHMENT_TOTAL) {
      setError('附件总大小超过 10MB 限制，请移除部分附件后再发送。');
      return;
    }

    setBusy(true);
    try {
      const attachments = await Promise.all(
        files.map(async (file) => ({
          filename: file.name,
          contentType: file.type || 'application/octet-stream',
          contentBase64: await fileToBase64(file),
        })),
      );
      await api.sendMessage(state.currentAccountId, { to, cc, bcc, subject, text, attachments });
      rememberContacts(state.currentAccountId, [
        ...parseRecipientText(to),
        ...parseRecipientText(cc),
        ...parseRecipientText(bcc),
      ]);
      if (!replyTo && mode === 'new' && state.currentAccountId) {
        draftAutosave = false;
        clearTimeout(draftTimer);
        clearDraft(state.currentAccountId);
      }
      closeModal(overlay);
      toast('邮件已发送', 'success');
    } catch (error) {
      setError(`发送失败：${error.message}`);
      setBusy(false);
    }
  });

  showModal(overlay, {
    onClose: () => {
      // 关闭窗口前立即落草稿；发送成功后 draftAutosave 已关闭，不会重复保存。
      flushDraft();
      if (activeDraftFlush === flushDraft) activeDraftFlush = null;
    },
    canClose: () => {
      if (busy) return false;
      if (!replyTo || !hasComposeChanges() || discardConfirmed) return true;
      if (!closePending) {
        closePending = true;
        confirmDiscard().then((ok) => {
          closePending = false;
          if (ok) closeModal(overlay);
        });
      }
      return false;
    },
  });
  requestAnimationFrame(() => {
    if (mode === 'new' || mode === 'forward') {
      toInput.focus();
      return;
    }
    textArea.focus();
    if (textArea.value) textArea.setSelectionRange(0, 0);
  });
}

function currentAccountSignature() {
  const account = state.accounts.find((item) => item.id === state.currentAccountId);
  return typeof account?.signature === 'string' ? account.signature.trim() : '';
}

function composeBodyWithSignature(message, mode) {
  const quote = buildReplyQuote(message, mode);
  const signature = currentAccountSignature();
  return signature ? `${signature}\n\n${quote.trimStart()}` : quote;
}

function currentAccountEmail() {
  const account = state.accounts.find((item) => item.id === state.currentAccountId);
  return typeof account?.email === 'string' ? account.email : '';
}

const DRAFT_PREFIX = 'mailite:draft:';
const DRAFT_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

/** 草稿是否包含可恢复的内容。 */
function draftHasContent(draft) {
  return Boolean(draft) && [draft.to, draft.cc, draft.bcc, draft.subject, draft.text].some(
    (value) => String(value || '').trim(),
  );
}

/** 在写信按钮上提示当前账户存在未发送草稿。 */
function updateDraftIndicator() {
  const hasDraft = state.currentAccountId ? draftHasContent(loadDraft(state.currentAccountId)) : false;
  els.composeBtn.classList.toggle('has-draft', hasDraft);
  els.composeBtn.setAttribute('aria-label', hasDraft ? '写新邮件（有未发送的草稿）' : '写新邮件');
  if (hasDraft) els.composeBtn.title = '有未发送的草稿';
  else els.composeBtn.removeAttribute('title');
}

function loadDraft(accountId) {
  try {
    const raw = localStorage.getItem(`${DRAFT_PREFIX}${accountId}`);
    if (!raw) return null;
    const draft = JSON.parse(raw);
    if (!draft || typeof draft !== 'object') return null;
    if (!Number.isFinite(draft.savedAt) || Date.now() - draft.savedAt > DRAFT_MAX_AGE) {
      clearDraft(accountId);
      return null;
    }
    return draft;
  } catch {
    return null;
  }
}

function saveDraft(accountId, value) {
  try {
    localStorage.setItem(
      `${DRAFT_PREFIX}${accountId}`,
      JSON.stringify({ ...value, savedAt: Date.now() }),
    );
  } catch {
    // localStorage 不可用时静默降级，不影响写信。
  }
  if (accountId === state.currentAccountId) updateDraftIndicator();
}

function clearDraft(accountId) {
  try {
    localStorage.removeItem(`${DRAFT_PREFIX}${accountId}`);
  } catch {
    // localStorage 不可用时忽略。
  }
  if (accountId === state.currentAccountId) updateDraftIndicator();
}

function formatDraftTime(timestamp) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '之前';
  return date.toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/* ---------------- 最近联系人 ---------------- */

const CONTACT_PREFIX = 'mailite:contacts:';
const CONTACT_LIMIT = 100;
const CONTACT_SUGGESTIONS = 6;

function loadContacts(accountId) {
  try {
    const raw = localStorage.getItem(`${CONTACT_PREFIX}${accountId}`);
    if (!raw) return [];
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    return data
      .filter(
        (item) =>
          item &&
          typeof item.address === 'string' &&
          item.address.includes('@') &&
          !/[\s<>]/.test(item.address),
      )
      .slice(0, CONTACT_LIMIT);
  } catch {
    return [];
  }
}

function saveContacts(accountId, contacts) {
  try {
    localStorage.setItem(`${CONTACT_PREFIX}${accountId}`, JSON.stringify(contacts));
  } catch {
    // localStorage 不可用时静默降级，不影响收发邮件。
  }
}

/** 记录联系人：最新使用的排在前面，自动去重并排除当前账户自己的地址。 */
function rememberContacts(accountId, items) {
  if (!accountId) return;
  const own = currentAccountEmail().trim().toLowerCase();
  const incoming = (Array.isArray(items) ? items : [])
    .map((item) => parseContact(item))
    .filter((contact) => contact && contact.address.toLowerCase() !== own);
  if (incoming.length === 0) return;

  const merged = mergeContacts(loadContacts(accountId), incoming, { limit: CONTACT_LIMIT });
  if (merged.length > 0) saveContacts(accountId, merged);
}

function rememberMessageContacts(accountId, messages) {
  if (!Array.isArray(messages)) return;
  rememberContacts(
    accountId,
    messages.map((message) => message?.from).filter(Boolean),
  );
}

function rememberMessageParticipants(accountId, message) {
  if (!message) return;
  const items = [];
  for (const value of [message.from, message.to, message.cc]) {
    if (Array.isArray(value)) items.push(...value);
    else if (value) items.push(value);
  }
  rememberContacts(accountId, items);
}

/** 为收件人 / 抄送输入框挂载最近联系人候选列表。 */
function attachRecipientAutocomplete(input, field, accountId) {
  const contacts = loadContacts(accountId);
  const listId = `${input.id || `mailite-recipient-${++fieldCounter}`}-suggestions`;
  const list = document.createElement('div');
  list.className = 'recipient-suggestions';
  list.id = listId;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', '最近联系人');
  list.hidden = true;
  field.append(list);

  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  input.setAttribute('aria-controls', listId);

  let items = [];
  let activeIndex = -1;

  const close = () => {
    items = [];
    activeIndex = -1;
    list.hidden = true;
    list.replaceChildren();
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  };

  const updateActive = () => {
    const options = Array.from(list.querySelectorAll('.recipient-option'));
    options.forEach((option, index) => {
      const active = index === activeIndex;
      option.classList.toggle('is-active', active);
      option.setAttribute('aria-selected', String(active));
    });
    if (activeIndex >= 0 && options[activeIndex]) {
      input.setAttribute('aria-activedescendant', options[activeIndex].id);
      options[activeIndex].scrollIntoView({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  };

  const choose = (contact) => {
    input.value = applyContact(input.value, contact);
    close();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const end = input.value.length;
    input.setSelectionRange(end, end);
    input.focus();
  };

  const render = () => {
    list.replaceChildren();
    if (items.length === 0) {
      list.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      return;
    }
    items.forEach((contact, index) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'recipient-option';
      option.id = `${listId}-option-${index}`;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');

      const name = document.createElement('span');
      name.className = 'recipient-option-name';
      name.textContent = contact.name || contact.address;
      option.append(name);
      if (contact.name) {
        const address = document.createElement('span');
        address.className = 'recipient-option-address';
        address.textContent = contact.address;
        option.append(address);
      }

      option.addEventListener('mousedown', (event) => {
        // 阻止输入框失焦，保证点击候选后仍能继续输入。
        event.preventDefault();
        choose(contact);
      });
      list.append(option);
    });
    activeIndex = -1;
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    updateActive();
  };

  const update = () => {
    if (input.selectionStart !== input.value.length || input.selectionEnd !== input.value.length) {
      close();
      return;
    }
    const { prefix, fragment } = splitRecipientInput(input.value);
    const needle = fragment.trim();
    if (!needle) {
      close();
      return;
    }
    const used = parseRecipientText(prefix).map((contact) => contact.address);
    items = matchContacts(contacts, needle, {
      limit: CONTACT_SUGGESTIONS,
      exclude: used,
    });
    render();
  };

  input.addEventListener('input', update);
  input.addEventListener('focus', update);
  input.addEventListener('click', update);
  input.addEventListener('blur', () => {
    setTimeout(close, 0);
  });
  input.addEventListener('keydown', (event) => {
    if (list.hidden) {
      if (event.key === 'ArrowDown' && input.value.trim()) update();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      activeIndex = (activeIndex + 1) % items.length;
      updateActive();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      activeIndex = activeIndex <= 0 ? items.length - 1 : activeIndex - 1;
      updateActive();
    } else if (event.key === 'Enter') {
      if (activeIndex >= 0) {
        event.preventDefault();
        choose(items[activeIndex]);
      } else {
        close();
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Tab') {
      close();
    }
  });
}

function addressStrings(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list
    .map((item) => normalizeAddress(item))
    .filter(Boolean)
    .map((item) => item.address || item.name)
    .filter(Boolean);
}

function uniqueAddressStrings(values, excludedValues = []) {
  const excluded = new Set(
    excludedValues.map((item) => String(item || '').trim().toLowerCase()).filter(Boolean),
  );
  const seen = new Set();
  const result = [];
  for (const value of values) {
    const address = String(value || '').trim();
    const key = address.toLowerCase();
    if (!key || seen.has(key) || excluded.has(key)) continue;
    seen.add(key);
    result.push(address);
  }
  return result;
}

function prefixSubject(subject, prefix) {
  const value = typeof subject === 'string' ? subject.trim() : '';
  if (!value) return prefix;
  const pattern = prefix === 'Re:' ? /^re\s*:/i : /^fwd?\s*:/i;
  return pattern.test(value) ? value : `${prefix} ${value}`;
}

function buildReplyQuote(message, mode = 'reply') {
  const from = fromLabel(message.from, { full: true });
  const time = formatFullTime(message.date);
  const body = typeof message.text === 'string' ? message.text : '';
  const heading = mode === 'forward' ? '--------- 转发邮件 ---------' : '--------- 原邮件 ---------';
  const lines = [`发件人：${from}`, `时间：${time}`];
  if (mode === 'forward') {
    const to = joinAddresses(message.to);
    const cc = joinAddresses(message.cc);
    if (to) lines.push(`收件人：${to}`);
    if (cc) lines.push(`抄送：${cc}`);
  }
  return `\n\n${heading}\n${lines.join('\n')}\n\n${body}`;
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : '');
    };
    reader.onerror = () => reject(new Error(`读取附件「${file.name}」失败。`));
    reader.readAsDataURL(file);
  });
}

/* ---------------- 添加账户弹窗 ---------------- */

function openAccountModal(presetProvider = '', account = null) {
  const isEdit = Boolean(account);
  const requestedProvider = account?.provider || presetProvider;
  const initialProvider = ['qq', 'gmail', 'custom'].includes(requestedProvider) ? requestedProvider : 'qq';

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'account-title');

  const header = document.createElement('div');
  header.className = 'modal-header';
  const title = document.createElement('h2');
  title.id = 'account-title';
  title.textContent = isEdit ? '编辑邮箱账户' : '添加邮箱账户';
  const close = makeButton('✕', 'modal-close', {
    ariaLabel: isEdit ? '关闭编辑账户窗口' : '关闭添加账户窗口',
  });
  header.append(title, close);

  const form = document.createElement('form');
  form.noValidate = true;
  const body = document.createElement('div');
  body.className = 'modal-body';

  const errorBox = document.createElement('div');
  errorBox.className = 'form-error';
  errorBox.hidden = true;

  const providerSelect = document.createElement('select');
  for (const [value, label] of [
    ['qq', 'QQ 邮箱'],
    ['gmail', 'Gmail'],
    ['custom', '自定义 IMAP / SMTP'],
  ]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    providerSelect.append(option);
  }
  providerSelect.value = initialProvider;

  const providerHint = document.createElement('p');
  providerHint.className = 'field-hint';

  const guideActions = document.createElement('div');
  guideActions.className = 'field-hint-actions';

  /** 按服务商渲染对应的快捷入口，避免 QQ 账户看到 Gmail 专用链接。 */
  const renderGuideActions = (provider) => {
    guideActions.replaceChildren();
    if (provider === 'gmail') {
      guideActions.append(
        createExternalLink('打开应用专用密码页面', GMAIL_LINKS.appPasswords, 'btn ghost small'),
        makeButton('查看完整配置教程', 'btn ghost small', { action: 'open-gmail-guide' }),
      );
      guideActions.hidden = false;
    } else if (provider === 'qq') {
      guideActions.append(
        createExternalLink('打开 QQ 邮箱网页版', 'https://mail.qq.com/', 'btn ghost small'),
      );
      guideActions.hidden = false;
    } else {
      guideActions.hidden = true;
    }
  };

  const labelInput = createInput('text', { placeholder: '例如：工作邮箱', autocomplete: 'off' });
  const emailInput = createInput('email', { placeholder: 'you@example.com', autocomplete: 'off' });
  const secretInput = createInput('password', { autocomplete: 'new-password' });
  const signatureInput = document.createElement('textarea');
  signatureInput.className = 'signature-input';
  signatureInput.rows = 3;
  signatureInput.placeholder = '例如：\n张三\n产品部';

  const advanced = document.createElement('details');
  advanced.className = 'advanced';
  const summary = document.createElement('summary');
  const advancedBody = document.createElement('div');
  advancedBody.className = 'advanced-body';
  advanced.append(summary, advancedBody);

  const imapHost = createInput('text', { placeholder: 'imap.example.com', autocomplete: 'off' });
  const imapPort = createInput('number', { min: '1', max: '65535', placeholder: '993' });
  const imapSecureBox = createCheckbox('使用 SSL/TLS');
  const imapSecure = imapSecureBox.querySelector('input');
  const smtpHost = createInput('text', { placeholder: 'smtp.example.com', autocomplete: 'off' });
  const smtpPort = createInput('number', { min: '1', max: '65535', placeholder: '465' });
  const smtpSecureBox = createCheckbox('使用 SSL/TLS');
  const smtpSecure = smtpSecureBox.querySelector('input');

  const imapRow = document.createElement('div');
  imapRow.className = 'field-row three';
  imapRow.append(imapHost, imapPort, imapSecureBox);

  const smtpRow = document.createElement('div');
  smtpRow.className = 'field-row three';
  smtpRow.append(smtpHost, smtpPort, smtpSecureBox);

  advancedBody.append(
    createField({ label: 'IMAP 服务器', input: imapRow }),
    createField({ label: 'SMTP 服务器', input: smtpRow }),
  );

  const secretField = createField({
    label: PROVIDERS[initialProvider].secretLabel,
    input: secretInput,
  });
  const secretLabel = secretField.querySelector('.field-label');

  body.append(
    errorBox,
    createField({ label: '服务商', input: providerSelect }),
    providerHint,
    guideActions,
    createField({ label: '显示名称', optional: true, input: labelInput }),
    createField({ label: '邮箱地址', input: emailInput }),
    secretField,
    createField({ label: '邮件签名', optional: true, input: signatureInput }),
    advanced,
  );

  let lastProvider = null;
  const applyProvider = (provider, serverValues = null) => {
    const preset = PROVIDERS[provider] || PROVIDERS.custom;
    providerHint.textContent = preset.hint;
    renderGuideActions(provider);
    secretInput.placeholder = preset.secretPlaceholder;
    if (secretLabel) secretLabel.textContent = preset.secretLabel;

    const isPreset = provider !== 'custom';
    if (serverValues) {
      imapHost.value = serverValues.imap.host;
      imapPort.value = String(serverValues.imap.port);
      imapSecure.checked = Boolean(serverValues.imap.secure);
      smtpHost.value = serverValues.smtp.host;
      smtpPort.value = String(serverValues.smtp.port);
      smtpSecure.checked = Boolean(serverValues.smtp.secure);
    } else if (isPreset) {
      imapHost.value = preset.imap.host;
      imapPort.value = String(preset.imap.port);
      imapSecure.checked = Boolean(preset.imap.secure);
      smtpHost.value = preset.smtp.host;
      smtpPort.value = String(preset.smtp.port);
      smtpSecure.checked = Boolean(preset.smtp.secure);
    } else if (lastProvider !== 'custom') {
      imapHost.value = '';
      imapPort.value = '';
      imapSecure.checked = true;
      smtpHost.value = '';
      smtpPort.value = '';
      smtpSecure.checked = true;
    }
    for (const input of [imapHost, imapPort, imapSecure, smtpHost, smtpPort, smtpSecure]) {
      input.disabled = isPreset;
    }
    lastProvider = provider;
    advanced.open = !isPreset;
    summary.textContent = isPreset ? '查看服务器配置' : '服务器配置（必填）';
  };

  providerSelect.addEventListener('change', () => applyProvider(providerSelect.value));
  applyProvider(initialProvider, isEdit ? account : null);

  if (isEdit) {
    providerSelect.disabled = true;
    emailInput.disabled = true;
    labelInput.value = typeof account.label === 'string' ? account.label : '';
    emailInput.value = account.email || '';
    signatureInput.value = typeof account.signature === 'string' ? account.signature : '';
    secretInput.placeholder = '留空表示不修改授权码/密码';
  }

  const footer = document.createElement('div');
  footer.className = 'modal-footer';
  const status = document.createElement('span');
  status.className = 'form-status';
  const cancel = makeButton('取消', 'btn ghost');
  const submitText = isEdit ? '验证并保存' : '验证并添加';
  const submit = makeButton(submitText, 'btn primary', { type: 'submit' });
  footer.append(status, cancel, submit);

  form.append(body, footer);
  modal.append(header, form);
  overlay.append(modal);

  const setError = (message) => {
    errorBox.hidden = !message;
    errorBox.textContent = message || '';
  };

  let busy = false;
  const setBusy = (value, busyLabel = '正在验证连接…') => {
    busy = value;
    submit.disabled = value;
    cancel.disabled = value;
    close.disabled = value;
    submit.textContent = value ? busyLabel : submitText;
    status.replaceChildren();
    if (value) {
      const spinner = document.createElement('span');
      spinner.className = 'spinner';
      status.append(spinner, document.createTextNode(busyLabel));
    }
  };

  const requestClose = () => {
    if (busy) return;
    closeModal(overlay);
  };

  close.addEventListener('click', requestClose);
  cancel.addEventListener('click', requestClose);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    setError('');

    const provider = providerSelect.value;

    if (isEdit) {
      const secret = secretInput.value.trim();
      const payload = {
        label: labelInput.value.trim(),
        signature: signatureInput.value.trim(),
      };
      if (secret) payload.secret = secret;

      if (provider === 'custom') {
        const servers = {
          imap: { host: imapHost.value.trim(), port: imapPort.value, secure: imapSecure.checked },
          smtp: { host: smtpHost.value.trim(), port: smtpPort.value, secure: smtpSecure.checked },
        };
        for (const [name, server] of Object.entries(servers)) {
          if (!server.host) {
            setError(`请填写 ${name.toUpperCase()} 服务器地址。`);
            return;
          }
          const port = Number(server.port);
          if (!Number.isInteger(port) || port < 1 || port > 65535) {
            setError(`${name.toUpperCase()} 端口必须是 1-65535 之间的整数。`);
            return;
          }
        }
        payload.imap = { host: servers.imap.host, port: Number(servers.imap.port), secure: servers.imap.secure };
        payload.smtp = { host: servers.smtp.host, port: Number(servers.smtp.port), secure: servers.smtp.secure };
      }

      const needsValidation = Boolean(payload.secret || payload.imap || payload.smtp);
      setBusy(true, needsValidation ? '正在验证连接…' : '正在保存…');
      try {
        await api.updateAccount(account.id, payload);
        closeModal(overlay);
        toast('账户已更新', 'success');
        await loadAccounts();
      } catch (error) {
        setError(error.message || '保存账户失败，请稍后重试。');
        setBusy(false);
      }
      return;
    }

    const email = emailInput.value.trim();
    const secret = secretInput.value.trim();
    const label = labelInput.value.trim();

    if (!email) {
      setError('请填写邮箱地址。');
      emailInput.focus();
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      setError('邮箱地址格式不正确，请检查后再试。');
      emailInput.focus();
      return;
    }
    if (!secret) {
      setError(`请填写${PROVIDERS[provider].secretLabel}。`);
      secretInput.focus();
      return;
    }

    const payload = {
      provider,
      email,
      secret,
      label,
      signature: signatureInput.value.trim(),
    };
    if (provider === 'custom') {
      const servers = {
        imap: { host: imapHost.value.trim(), port: imapPort.value, secure: imapSecure.checked },
        smtp: { host: smtpHost.value.trim(), port: smtpPort.value, secure: smtpSecure.checked },
      };
      for (const [name, server] of Object.entries(servers)) {
        if (!server.host) {
          setError(`请填写 ${name.toUpperCase()} 服务器地址。`);
          return;
        }
        const port = Number(server.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          setError(`${name.toUpperCase()} 端口必须是 1-65535 之间的整数。`);
          return;
        }
      }
      payload.imap = { host: servers.imap.host, port: Number(servers.imap.port), secure: servers.imap.secure };
      payload.smtp = { host: servers.smtp.host, port: Number(servers.smtp.port), secure: servers.smtp.secure };
    }

    setBusy(true);
    try {
      const data = await api.addAccount(payload);
      closeModal(overlay);
      toast(`账户 ${email} 已添加`, 'success');
      await loadAccounts({ selectId: data?.account?.id });
    } catch (error) {
      setError(error.message || '添加账户失败，请稍后重试。');
      setBusy(false);
    }
  });

  showModal(overlay, { canClose: () => !busy });
  requestAnimationFrame(() => (isEdit ? labelInput : emailInput).focus());
}

/* ---------------- 通用弹窗 / 提示 ---------------- */

const SHORTCUT_GROUPS = [
  {
    title: '列表导航',
    items: [
      { keys: ['/'], label: '聚焦搜索框' },
      { keys: ['j', '↓'], label: '下移高亮' },
      { keys: ['k', '↑'], label: '上移高亮' },
      { keys: ['Enter'], label: '打开高亮的邮件' },
      { keys: ['s'], label: '给高亮邮件加星/取消星标' },
      { keys: ['Shift', 'I'], label: '将高亮邮件标为已读' },
      { keys: ['Shift', 'U'], label: '将高亮邮件标为未读' },
      { keys: [IS_MAC ? '⌘' : 'Ctrl', 'A'], label: '全选已加载邮件' },
      { keys: ['u'], label: '关闭阅读区，返回列表' },
      { keys: ['Esc'], label: '关闭弹窗、侧栏或取消选择' },
    ],
  },
  {
    title: '阅读邮件',
    items: [
      { keys: ['j', '↓'], label: '下一封邮件' },
      { keys: ['k', '↑'], label: '上一封邮件' },
      { keys: ['r'], label: '回复' },
      { keys: ['a'], label: '全部回复' },
      { keys: ['f'], label: '转发' },
      { keys: ['p'], label: '打印预览' },
      { keys: ['s'], label: '切换星标' },
      { keys: ['Shift', 'I'], label: '标为已读' },
      { keys: ['Shift', 'U'], label: '标为未读' },
    ],
  },
  {
    title: '写信',
    items: [
      { keys: [IS_MAC ? '⌘' : 'Ctrl', 'Enter'], label: '发送邮件' },
    ],
  },
  {
    title: '其他',
    items: [
      { keys: ['c'], label: '写新邮件' },
      { keys: ['?'], label: '打开本帮助' },
    ],
  },
];

/** 转义文本，避免主题或地址中的特殊字符破坏打印文档结构。 */
function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]),
  );
}

/** 生成打印文档：包含邮件头信息与正文，窄屏下同样流式适配。 */
function buildPrintDocument(message) {
  const from = joinAddresses(message.from);
  const to = joinAddresses(message.to);
  const cc = joinAddresses(message.cc);
  const meta = [
    from ? `<div><strong>发件人：</strong>${escapeHtml(from)}</div>` : '',
    to ? `<div><strong>收件人：</strong>${escapeHtml(to)}</div>` : '',
    cc ? `<div><strong>抄送：</strong>${escapeHtml(cc)}</div>` : '',
    `<div><strong>时间：</strong>${escapeHtml(formatFullTime(message.date))}</div>`,
  ].join('');
  const body =
    typeof message.html === 'string' && message.html.trim()
      ? message.html
      : `<pre>${escapeHtml(message.text || '（无正文）')}</pre>`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><base target="_blank">
<title>${escapeHtml(displaySubject(message.subject))}</title>
<style>
@page{margin:14mm;}
html,body{margin:0;padding:0;background:#fff;color:#111;}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-size:13.5px;line-height:1.65;word-break:break-word;overflow-wrap:anywhere;}
.print-head{padding-bottom:12px;margin-bottom:16px;border-bottom:1px solid #d9dde5;}
.print-head h1{font-size:19px;line-height:1.4;margin:0 0 10px;}
.print-meta{display:grid;gap:3px;font-size:12.5px;color:#333;}
.print-meta strong{font-weight:600;color:#111;}
img{max-width:100%!important;height:auto;}
table{max-width:100%;border-collapse:collapse;}
pre{white-space:pre-wrap;word-break:break-word;font-family:inherit;}
a{color:#1a4f9c;}
blockquote{margin:8px 0;padding-left:12px;border-left:3px solid #d6dbe5;color:#555;}
@media screen{body{padding:18px 22px;}}
@media (max-width:600px){
  html,body{width:100%!important;overflow-x:hidden!important;}
  table{width:100%!important;max-width:100%!important;}
  td{word-break:break-word!important;overflow-wrap:anywhere!important;}
}
@media print{body{font-size:12pt;}}
</style></head><body>
<header class="print-head"><h1>${escapeHtml(displaySubject(message.subject))}</h1><div class="print-meta">${meta}</div></header>
<main class="print-body">${body}</main>
</body></html>`;
}

/** 打印预览弹窗：先确认排版，再调用浏览器打印对话框。 */
function openPrintPreview(message) {
  if (!message) return;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';

  const modal = document.createElement('div');
  modal.className = 'modal print-preview-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', '打印邮件');

  const header = document.createElement('div');
  header.className = 'modal-header';
  const title = document.createElement('h2');
  title.textContent = '打印邮件';
  const close = makeButton('✕', 'modal-close', { ariaLabel: '关闭打印预览' });
  header.append(title, close);

  const body = document.createElement('div');
  body.className = 'modal-body print-preview-body';
  const frame = document.createElement('iframe');
  frame.className = 'print-preview-frame';
  frame.title = '打印预览';
  frame.setAttribute('sandbox', 'allow-same-origin allow-modals allow-popups allow-popups-to-escape-sandbox');
  frame.srcdoc = buildPrintDocument(message);
  body.append(frame);

  const footer = document.createElement('div');
  footer.className = 'modal-footer';
  const hint = document.createElement('span');
  hint.className = 'form-status';
  hint.textContent = '将使用浏览器打印对话框';
  const cancel = makeButton('关闭', 'btn ghost');
  const print = makeButton('打印', 'btn primary');
  footer.append(hint, cancel, print);

  modal.append(header, body, footer);
  overlay.append(modal);
  close.addEventListener('click', () => closeModal(overlay));
  cancel.addEventListener('click', () => closeModal(overlay));
  print.addEventListener('click', () => {
    try {
      const win = frame.contentWindow;
      if (!win) throw new Error('预览尚未就绪');
      win.focus();
      win.print();
    } catch (error) {
      toast(`无法打开打印：${error.message}`, 'error');
    }
  });
  showModal(overlay);
}

/** 展示键盘快捷键帮助弹窗；可通过右上角 ? 按钮或 ? 键打开。 */
function openShortcutsHelp() {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';

  const modal = document.createElement('div');
  modal.className = 'modal narrow';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', '键盘快捷键');

  const header = document.createElement('div');
  header.className = 'modal-header';
  const heading = document.createElement('h2');
  heading.textContent = '键盘快捷键';
  const close = makeButton('✕', 'modal-close', { ariaLabel: '关闭快捷键帮助' });
  header.append(heading, close);

  const body = document.createElement('div');
  body.className = 'modal-body';
  for (const group of SHORTCUT_GROUPS) {
    const section = document.createElement('section');
    section.className = 'shortcut-section';
    const title = document.createElement('h3');
    title.textContent = group.title;
    const list = document.createElement('dl');
    list.className = 'shortcut-list';
    for (const item of group.items) {
      const row = document.createElement('div');
      row.className = 'shortcut-row';
      const keys = document.createElement('dt');
      item.keys.forEach((key, index) => {
        if (index > 0) {
          const separator = document.createElement('span');
          separator.className = 'shortcut-sep';
          separator.textContent = '/';
          keys.append(separator);
        }
        const kbd = document.createElement('kbd');
        kbd.textContent = key;
        keys.append(kbd);
      });
      const label = document.createElement('dd');
      label.textContent = item.label;
      row.append(keys, label);
      list.append(row);
    }
    section.append(title, list);
    body.append(section);
  }
  const note = document.createElement('p');
  note.className = 'shortcut-note';
  note.textContent = '快捷键在输入框或编辑区中不会触发。';
  body.append(note);

  modal.append(header, body);
  overlay.append(modal);
  close.addEventListener('click', () => closeModal(overlay));
  showModal(overlay);
}

function createExternalLink(label, href, className = '') {
  const link = document.createElement('a');
  link.href = href;
  link.target = '_blank';
  link.rel = 'noreferrer noopener';
  link.textContent = label;
  if (className) link.className = className;
  return link;
}

function guideCode(text) {
  const code = document.createElement('code');
  code.className = 'guide-code';
  code.textContent = text;
  return code;
}

function guideStep(title, parts) {
  const item = document.createElement('li');
  const heading = document.createElement('span');
  heading.className = 'guide-step-title';
  heading.textContent = title;
  const text = document.createElement('p');
  text.className = 'guide-step-text';
  for (const part of parts) {
    text.append(typeof part === 'string' ? document.createTextNode(part) : part);
  }
  item.append(heading, text);
  return item;
}

/** Gmail 配置详细教程：解决「应用专用密码」入口难找的问题。 */
function openGmailGuide() {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal wide';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', 'Gmail 配置教程');

  const header = document.createElement('div');
  header.className = 'modal-header';
  const heading = document.createElement('h2');
  heading.textContent = 'Gmail 配置教程';
  const close = makeButton('✕', 'modal-close', { ariaLabel: '关闭 Gmail 配置教程' });
  header.append(heading, close);

  const body = document.createElement('div');
  body.className = 'modal-body guide-body';

  const lead = document.createElement('p');
  lead.className = 'guide-lead';
  lead.textContent = '按下面 5 步操作即可连接 Gmail。最关键的是先开启两步验证，再生成 16 位应用专用密码。';
  body.append(lead);

  const steps = document.createElement('ol');
  steps.className = 'guide-steps';
  steps.append(
    guideStep('1. 开启两步验证', [
      '打开 ',
      createExternalLink('Google 账号安全性', GMAIL_LINKS.security),
      '，找到「两步验证」并按提示开启（可使用手机号或验证器）。只有开启后，「应用专用密码」入口才会出现。',
    ]),
    guideStep('2. 打开应用专用密码页面', [
      '直接访问 ',
      createExternalLink('应用专用密码', GMAIL_LINKS.appPasswords),
      '。如果页面提示不可用或打不开：进入「安全性 → 两步验证」，向下滚动到页面最下方的「应用专用密码」。',
    ]),
    guideStep('3. 创建 16 位密码', [
      '输入名称（例如 ',
      guideCode('Mailite'),
      '）并点击「创建」，复制显示的 16 位密码（显示为 4 组，例如 ',
      guideCode('abcd efgh ijkl mnop'),
      '）。密码只显示一次；填到轻邮时去掉空格，共 16 位。',
    ]),
    guideStep('4. 在 Gmail 中启用 IMAP', [
      '打开 ',
      createExternalLink('Gmail「转发和 POP/IMAP」设置', GMAIL_LINKS.imapSettings),
      '，在「IMAP 访问」中选择「启用 IMAP」，并点击底部「保存更改」。',
    ]),
    guideStep('5. 回到轻邮填写', [
      '邮箱地址填写完整 Gmail 地址；密码填写上一步复制的应用专用密码；服务器保持默认（imap.gmail.com:993 / smtp.gmail.com:465）。',
    ]),
  );
  body.append(steps);

  const note = document.createElement('div');
  note.className = 'guide-note';
  const noteTitle = document.createElement('h3');
  noteTitle.textContent = '找不到「应用专用密码」？';
  const reasons = document.createElement('ul');
  for (const reason of [
    '两步验证尚未开启（最常见原因）',
    '公司或学校 Google Workspace 账号，管理员可能禁用了该功能',
    '账号已加入「高级保护计划」，不支持应用专用密码',
    '账号是受监督的儿童账号',
    '页面要求重新验证身份，按提示重新输入 Google 密码即可',
  ]) {
    const item = document.createElement('li');
    item.textContent = reason;
    reasons.append(item);
  }
  note.append(noteTitle, reasons);
  body.append(note);

  const privacy = document.createElement('p');
  privacy.className = 'guide-lead guide-privacy';
  privacy.textContent =
    '安全提示：应用专用密码等同于该邮箱的完整访问权限，只填写在本工具中；不再使用时可在同一页面撤销，修改 Google 主密码也会使其自动失效。';
  body.append(privacy);

  const footer = document.createElement('div');
  footer.className = 'modal-footer';
  const closeFooter = makeButton('关闭', 'btn ghost');
  closeFooter.addEventListener('click', () => closeModal(overlay));
  footer.append(
    createExternalLink('打开应用专用密码页面', GMAIL_LINKS.appPasswords, 'btn primary'),
    createExternalLink('打开 Gmail IMAP 设置', GMAIL_LINKS.imapSettings, 'btn ghost'),
    closeFooter,
  );

  modal.append(header, body, footer);
  overlay.append(modal);
  close.addEventListener('click', () => closeModal(overlay));
  showModal(overlay);
}

function confirmDialog({ title, message, confirmText = '确定', cancelText = '取消', danger = false }) {  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    const modal = document.createElement('div');
    modal.className = 'modal narrow';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');

    const header = document.createElement('div');
    header.className = 'modal-header';
    const heading = document.createElement('h2');
    heading.textContent = title;
    const close = makeButton('✕', 'modal-close', { ariaLabel: '关闭确认窗口' });
    header.append(heading, close);

    const body = document.createElement('div');
    body.className = 'modal-body';
    const text = document.createElement('p');
    text.className = 'confirm-message';
    text.textContent = message;
    body.append(text);

    const footer = document.createElement('div');
    footer.className = 'modal-footer';
    const cancel = makeButton(cancelText, 'btn ghost');
    const confirm = makeButton(confirmText, danger ? 'btn danger' : 'btn primary');
    footer.append(cancel, confirm);

    modal.append(header, body, footer);
    overlay.append(modal);

    let result = false;
    const finish = (value) => {
      result = value;
      closeModal(overlay);
    };

    close.addEventListener('click', () => finish(false));
    cancel.addEventListener('click', () => finish(false));
    confirm.addEventListener('click', () => finish(true));

    showModal(overlay, { onClose: () => resolve(result) });
    requestAnimationFrame(() => cancel.focus());
  });
}

function showModal(overlay, { onClose, canClose } = {}) {
  overlay.addEventListener('mousedown', (event) => {
    if (event.target !== overlay) return;
    if (canClose && !canClose()) return;
    closeModal(overlay);
  });
  // Tab 键在弹窗内循环，避免焦点跑到背后的页面上。
  overlay.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const modal = overlay.querySelector('.modal') || overlay;
    const focusables = Array.from(
      modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'),
    ).filter((node) => !node.disabled && node.getClientRects().length > 0);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!modal.contains(document.activeElement)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  els.modalRoot.append(overlay);
  const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  modalStack.push({ overlay, onClose, canClose, returnFocus });
  // 优先聚焦第一个可输入字段，其次才退到按钮（关闭按钮不再抢占初始焦点）。
  const focusTarget =
    overlay.querySelector('[data-autofocus]') ||
    overlay.querySelector('input:not([type="hidden"]), textarea, select') ||
    overlay.querySelector('button, [href]');
  requestAnimationFrame(() => focusTarget?.focus());
}

function restoreModalFocus(node) {
  if (node && node !== document.body && node.isConnected) {
    requestAnimationFrame(() => node.focus());
  }
}

function closeModal(overlay) {
  const index = modalStack.findIndex((entry) => entry.overlay === overlay);
  if (index === -1) {
    overlay.remove();
    return;
  }
  const [entry] = modalStack.splice(index, 1);
  entry.overlay.remove();
  entry.onClose?.();
  restoreModalFocus(entry.returnFocus);
}

function dismissTopModal() {
  const entry = modalStack[modalStack.length - 1];
  if (!entry) return false;
  if (entry.canClose && !entry.canClose()) return true;
  modalStack.pop();
  entry.overlay.remove();
  entry.onClose?.();
  restoreModalFocus(entry.returnFocus);
  return true;
}

let toastId = 0;
function toast(message, type = 'info', { actionLabel = '', onAction = null, duration } = {}) {
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  const text = document.createElement('span');
  text.className = 'toast-text';
  text.textContent = message;
  node.append(text);

  let timer = null;
  if (actionLabel && typeof onAction === 'function') {
    const action = makeButton(actionLabel, 'toast-action', { ariaLabel: actionLabel });
    action.addEventListener('click', async () => {
      if (action.disabled) return;
      action.disabled = true;
      clearTimeout(timer);
      try {
        await onAction();
        node.remove();
      } catch (error) {
        node.remove();
        toast(`撤销失败：${error.message}`, 'error');
      }
    });
    node.append(action);
  }

  node.dataset.toastId = String(++toastId);
  els.toasts.append(node);
  timer = setTimeout(() => {
    node.remove();
  }, duration ?? (type === 'error' ? 5200 : 3200));
}

/* ---------------- 基础工具 ---------------- */

function makeButton(label, className, options = {}) {
  const button = document.createElement('button');
  button.type = options.type || 'button';
  if (className) button.className = className;
  if (label) button.textContent = label;
  if (options.action) button.dataset.action = options.action;
  if (options.ariaLabel) button.setAttribute('aria-label', options.ariaLabel);
  if (options.title) button.title = options.title;
  if (options.dataset) Object.assign(button.dataset, options.dataset);
  return button;
}

function createInput(type, attributes = {}) {
  const input = document.createElement('input');
  input.type = type;
  for (const [key, value] of Object.entries(attributes)) {
    if (key === 'min' || key === 'max') input[key] = value;
    else input.setAttribute(key, value);
  }
  return input;
}

function createCheckbox(labelText) {
  const wrapper = document.createElement('label');
  wrapper.className = 'checkbox-field';
  const input = document.createElement('input');
  input.type = 'checkbox';
  const span = document.createElement('span');
  span.textContent = labelText;
  wrapper.append(input, span);
  return wrapper;
}

function createField({ label, input, optional = false, hint = '' }) {
  const field = document.createElement('div');
  field.className = 'field';

  const id = input.id || `mailite-field-${++fieldCounter}`;
  if ('id' in input) input.id = id;

  const labelNode = document.createElement('label');
  labelNode.className = 'field-label';
  labelNode.htmlFor = id;
  labelNode.textContent = optional ? `${label}（可选）` : label;

  field.append(labelNode, input);
  if (hint) {
    const hintNode = document.createElement('p');
    hintNode.className = 'field-hint';
    hintNode.textContent = hint;
    field.append(hintNode);
  }
  return field;
}

/** 统一全角分隔符为半角逗号，避免中文逗号被当作地址的一部分。 */
function normalizeRecipientSeparators(value) {
  return String(value || '')
    .replace(/[，；]/g, ',')
    .trim();
}

/** 找出收件人文本中格式不正确的片段。 */
function invalidRecipientText(value) {
  const invalid = [];
  for (const part of String(value || '').split(/[,;\n，；]+/)) {
    const text = part.trim();
    if (!text) continue;
    const contact = parseContact(text);
    if (!contact || !EMAIL_PATTERN.test(contact.address)) invalid.push(text);
  }
  return invalid;
}

/** 在字段下方显示或清除校验错误。 */
function setFieldError(field, message) {
  field.classList.toggle('has-error', Boolean(message));
  const current = field.querySelector('.field-error');
  if (!message) {
    current?.remove();
    return;
  }
  if (current) {
    current.textContent = message;
    return;
  }
  const node = document.createElement('p');
  node.className = 'field-error';
  node.textContent = message;
  field.append(node);
}

/** 阅读区头部：头像、发件人身份与收件人摘要，参考主流邮件客户端的展示方式。 */
function createReaderHead(message) {
  const head = document.createElement('div');
  head.className = 'reader-head';

  const sender = normalizeAddress(message.from);
  const displayName = sender?.name || sender?.address || '未知发件人';
  head.append(createAvatar(displayName, sender?.address || displayName, 'avatar-lg'));

  const identity = document.createElement('div');
  identity.className = 'reader-identity';

  const fromLine = document.createElement('div');
  fromLine.className = 'reader-from-line';
  const name = document.createElement('span');
  name.className = 'reader-from-name';
  name.textContent = displayName;
  fromLine.append(name);
  if (sender?.name && sender.address) {
    const email = document.createElement('span');
    email.className = 'reader-from-email';
    email.textContent = `<${sender.address}>`;
    fromLine.append(email);
  }
  identity.append(fromLine);

  const to = joinAddresses(message.to);
  const cc = joinAddresses(message.cc);
  if (to || cc) {
    const recipients = document.createElement('div');
    recipients.className = 'reader-recipients';
    const parts = [];
    if (to) parts.push(`收件人：${to}`);
    if (cc) parts.push(`抄送：${cc}`);
    recipients.textContent = parts.join('　·　');
    identity.append(recipients);
  }

  const date = document.createElement('time');
  date.className = 'reader-date';
  date.textContent = formatFullTime(message.date);
  const parsed = parseDate(message.date);
  if (parsed) date.dateTime = parsed.toISOString();

  head.append(identity, date);
  return head;
}

function normalizeAddress(value) {
  let item = Array.isArray(value) ? value[0] : value;
  if (typeof value === 'string') item = value;
  if (typeof item === 'string') {
    const address = item.trim();
    return address ? { name: '', address } : null;
  }
  if (!item || typeof item !== 'object') return null;
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  const address = typeof item.address === 'string' ? item.address.trim() : '';
  if (!name && !address) return null;
  return { name, address };
}

function fromLabel(value, { full = false } = {}) {
  const address = normalizeAddress(value);
  if (!address) return '未知发件人';
  if (full) {
    return address.name && address.address
      ? `${address.name} <${address.address}>`
      : address.address || address.name;
  }
  return address.name || address.address || '未知发件人';
}

/** 将搜索词在文本中高亮显示，命中部分使用 <mark>。 */
function fillHighlightedText(node, text, term) {
  node.replaceChildren();
  const source = String(text || '');
  const query = String(term || '').trim();
  if (!query) {
    node.textContent = source;
    return;
  }
  const lowered = source.toLowerCase();
  const needle = query.toLowerCase();
  let cursor = 0;
  let index = lowered.indexOf(needle);
  if (index === -1) {
    node.textContent = source;
    return;
  }
  while (index !== -1) {
    if (index > cursor) node.append(document.createTextNode(source.slice(cursor, index)));
    const mark = document.createElement('mark');
    mark.className = 'search-hit';
    mark.textContent = source.slice(index, index + needle.length);
    node.append(mark);
    cursor = index + needle.length;
    index = lowered.indexOf(needle, cursor);
  }
  if (cursor < source.length) node.append(document.createTextNode(source.slice(cursor)));
}

/** 清理主题里的不可见控制字符，避免列表和阅读区出现方块占位。 */
function displaySubject(value) {
  const text = String(value || '')
    .replace(/[\u200b-\u200d\ufeff\ufffc]/g, '')
    .trim();
  return text || '（无主题）';
}

/** 收件人展示名：优先姓名，其次地址，多个用顿号连接。 */
function recipientNames(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list
    .map((item) => normalizeAddress(item))
    .filter(Boolean)
    .map((address) => address.name || address.address)
    .join('、');
}

function joinAddresses(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list
    .map((item) => normalizeAddress(item))
    .filter(Boolean)
    .map((address) =>
      address.name && address.address ? `${address.name} <${address.address}>` : address.address || address.name,
    )
    .join('、');
}

function parseDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function pad2(number) {
  return String(number).padStart(2, '0');
}

function formatListTime(value) {
  const date = parseDate(value);
  if (!date) return '未知时间';
  const now = new Date();
  const startOfDay = (item) => new Date(item.getFullYear(), item.getMonth(), item.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(date)) / 86400000);
  if (diffDays === 0) return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (diffDays === 1) return '昨天';
  if (date.getFullYear() === now.getFullYear()) return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatFullTime(value) {
  const date = parseDate(value);
  if (!date) return '未知时间';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`;
}

function formatSize(bytes) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size < 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function isNarrow() {
  return window.matchMedia(NARROW_QUERY).matches;
}

function closeSidebar() {
  els.app.classList.remove('show-sidebar');
}

async function markAllRead() {
  if (!state.currentAccountId) return;
  const folder = state.folders.find((item) => item.path === state.currentFolder);
  const folderName = folder?.name || state.currentFolder;
  const confirmed = await confirmDialog({
    title: '全部标为已读',
    message: `将「${folderName}」中的所有邮件标记为已读？`,
    confirmText: '标记已读',
  });
  if (!confirmed) return;

  const button = els.markAllRead;
  const original = button.textContent;
  button.disabled = true;
  button.textContent = '处理中…';
  beginFlagMutation();
  try {
    await api.markFolderRead(state.currentAccountId, state.currentFolder);
    for (const message of state.messages) {
      if (!message.seen) {
        message.seen = true;
        updateMessageDom(message);
      }
    }
    if (state.currentMessage) {
      state.currentMessage.seen = true;
      updateReaderSeenButton(true);
    }
    if (folder) folder.unread = 0;
    renderFolders();
    lastInboxUnread = inboxUnreadCount();
    updateDocumentTitle();
    await loadFolders();
    // 只看未读时全部已读，列表应按最新筛选结果清空。
    if (state.unreadOnly) await loadMessages({ page: 1 });
    toast('当前文件夹已全部标为已读', 'success');
  } catch (error) {
    toast(`标记已读失败：${error.message}`, 'error');
  } finally {
    button.disabled = false;
    button.textContent = original;
    endFlagMutation();
  }
}

function setBatchBusy(busy) {
  for (const control of els.batchBar.querySelectorAll('button, select')) {
    control.disabled = busy;
  }
}

async function batchSetSeen(seen) {
  if (!state.currentAccountId || state.checkedUids.size === 0) return;
  const uids = [...state.checkedUids];
  setBatchBusy(true);
  beginFlagMutation();
  try {
    await api.batchSetFlags(state.currentAccountId, {
      folder: state.currentFolder,
      uids,
      seen,
    });
    const affected = new Set(uids);
    for (const message of state.messages) {
      if (affected.has(message.uid)) message.seen = seen;
    }
    if (state.currentMessage && affected.has(state.currentMessage.uid)) {
      state.currentMessage.seen = seen;
      updateReaderSeenButton(seen);
    }
    state.checkedUids.clear();
    pruneFilteredMessages(uids);
    renderMessages();
    await loadFolders({ silent: true });
    toast(`已将 ${uids.length} 封邮件标为${seen ? '已读' : '未读'}`, 'success');
  } catch (error) {
    toast(`批量操作失败：${error.message}`, 'error');
  } finally {
    setBatchBusy(false);
    endFlagMutation();
  }
}

async function batchToggleStar() {
  if (!state.currentAccountId || state.checkedUids.size === 0) return;
  const uids = [...state.checkedUids];
  const affected = new Set(uids);
  const selected = state.messages.filter((message) => affected.has(message.uid));
  const flagged = !selected.every((message) => message.flagged);

  setBatchBusy(true);
  beginFlagMutation();
  try {
    await api.batchSetFlags(state.currentAccountId, {
      folder: state.currentFolder,
      uids,
      flagged,
    });
    for (const message of state.messages) {
      if (affected.has(message.uid)) message.flagged = flagged;
    }
    if (state.currentMessage && affected.has(state.currentMessage.uid)) {
      state.currentMessage.flagged = flagged;
      updateReaderStarButton(flagged);
    }
    for (const message of state.messages) {
      if (affected.has(message.uid)) updateMessageDom(message);
    }
    updateBatchBar();
    pruneFilteredMessages(uids);
    toast(
      flagged ? `已为 ${uids.length} 封邮件加星标` : `已取消 ${uids.length} 封邮件的星标`,
      'success',
    );
  } catch (error) {
    toast(`批量操作失败：${error.message}`, 'error');
  } finally {
    setBatchBusy(false);
    endFlagMutation();
  }
}

async function batchDeleteMessages() {
  if (!state.currentAccountId || state.checkedUids.size === 0) return;
  const accountId = state.currentAccountId;
  const folder = state.currentFolder;
  const uids = [...state.checkedUids];
  const permanent = isTrashFolder(folder);
  // 记录原位置与内容，撤销时按原位放回。
  const positions = collectCheckedPositions(folder);
  const confirmed = await confirmDialog({
    title: permanent ? '永久删除邮件' : '删除邮件',
    message: permanent
      ? `确定永久删除已选的 ${uids.length} 封邮件吗？此操作不可恢复。`
      : `确定将已选的 ${uids.length} 封邮件移入废件箱吗？`,
    confirmText: permanent ? '永久删除' : '删除',
    danger: true,
  });
  if (!confirmed) return;

  setBatchBusy(true);
  try {
    const result = await api.batchDeleteMessages(accountId, { folder, uids, permanent });
    if (state.currentMessage && state.checkedUids.has(state.currentMessage.uid)) closeReader();
    state.checkedUids.clear();
    removeMessagesFromList(uids);
    await loadFolders();
    const undoable = !permanent && result?.trash && Array.isArray(result?.items);
    toast(
      permanent ? `已永久删除 ${uids.length} 封邮件` : `已将 ${uids.length} 封邮件移入废件箱`,
      'success',
      undoable
        ? {
            actionLabel: '撤销',
            duration: 8000,
            onAction: async () => {
              const count = await restoreMovedBatch({
                accountId,
                from: result.trash,
                to: folder,
                items: result.items,
                positions,
              });
              await loadFolders();
              toast(count ? '已撤销删除' : '邮件仍在废件箱中，未恢复', count ? 'success' : 'error');
            },
          }
        : undefined,
    );
  } catch (error) {
    toast(`批量删除失败：${error.message}`, 'error');
  } finally {
    setBatchBusy(false);
  }
}

async function batchMoveMessages(target) {
  if (!state.currentAccountId || state.checkedUids.size === 0 || !target) return;
  const accountId = state.currentAccountId;
  const folder = state.currentFolder;
  const uids = [...state.checkedUids];
  const positions = collectCheckedPositions(folder);
  setBatchBusy(true);
  try {
    const result = await api.batchMoveMessages(accountId, {
      folder,
      uids,
      target,
    });
    if (state.currentMessage && state.checkedUids.has(state.currentMessage.uid)) closeReader();
    state.checkedUids.clear();
    removeMessagesFromList(uids);
    await loadFolders();
    const undoable = target !== folder && Array.isArray(result?.items);
    toast(
      `已移动 ${uids.length} 封邮件`,
      'success',
      undoable
        ? {
            actionLabel: '撤销',
            duration: 8000,
            onAction: async () => {
              const count = await restoreMovedBatch({
                accountId,
                from: target,
                to: folder,
                items: result.items,
                positions,
              });
              await loadFolders();
              toast(count ? '已撤销移动' : '邮件未能移回，请手动检查', count ? 'success' : 'error');
            },
          }
        : undefined,
    );
  } catch (error) {
    toast(`批量移动失败：${error.message}`, 'error');
    els.batchMove.value = '';
  } finally {
    setBatchBusy(false);
  }
}

async function refreshAll() {
  if (!state.currentAccountId) {
    await loadAccounts();
    return;
  }
  const original = els.refreshBtn.textContent;
  els.refreshBtn.disabled = true;
  els.refreshBtn.textContent = '刷新中…';
  try {
    await Promise.all([loadFolders(), loadMessages({ page: 1 })]);
  } finally {
    els.refreshBtn.disabled = false;
    els.refreshBtn.textContent = original;
  }
}
