import { createUpdates } from './updates.js';
import { ui, localize } from './interface-language.js';
import { defaults, shortcuts, quietNow } from './preferences.js';
import { openSettings, applyAppearance, installDividers } from './settings.js';
import { createMailboxCache } from './mailbox-cache.js';
import { openInboxSearch } from './inbox-search.js';
import { reconcileMessages, resetMessageWindow, revealMessage } from './message-list.js';
import { mergeInboxHead, mergePage, resumePage, refreshLoadedPages } from './pagination.js';
import {
  normalizeAddress,
  fromLabel,
  fillHighlightedText,
  displaySubject,
  recipientNames,
  joinAddresses,
  parseDate,
  formatListTime,
  formatFullTime,
} from './mail-format.js';
import { removeAccountData } from './account-data.js';
import { createReaderCache } from './loading.js';
import { api, finishWrites, watchInboxes, initSession, rawMessageUrl } from './api.js';
import { createContactsStore } from './contacts-store.js';
import { openCompose as openComposeModal } from './compose-modal.js';
import { openAccountModal as openAccountDialog } from './account-modal.js';
import {
  makeButton,
  createInput,
  createCheckbox,
  createField,
  setFieldError,
  createModalManager,
} from './modal-ui.js';
import {
  attachmentKind,
  createAttachmentsSection,
  createAttachmentPreviewer,
} from './attachment-preview.js';
import { inboxUnreadFromFolders, createNotificationManager } from './notifications.js';
import { createAccountMenuController } from './account-menu.js';
import { clearImages, imageBytes, messageImages } from './image-cache.js';
import { renderHtmlBody, renderPlainTextBody } from './mail-body.js';
import {
  ACTION_ICON_PATHS,
  createAvatar,
  createFolderIcon,
  createIconButton,
  createPaperclipIcon,
  createSvgIcon,
} from './ui-icons.js';
import { openPrintPreview as openPrintPreviewModal } from './print-preview.js';
import { openShortcutsHelp as openShortcutsHelpModal } from './shortcuts-help.js';
import { openGmailGuide as openGmailGuideModal } from './gmail-guide.js';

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
  '163': {
    label: '网易 163 邮箱',
    badge: '163',
    imap: { host: 'imap.163.com', port: 993, secure: true },
    smtp: { host: 'smtp.163.com', port: 465, secure: true },
    secretLabel: '客户端授权码',
    secretPlaceholder: '网易邮箱授权码（非登录密码）',
    hint: '登录网易 163 邮箱网页版，在「设置 → POP3/SMTP/IMAP」中开启 IMAP/SMTP 服务，生成客户端授权码。',
  },
  '126': {
    label: '网易 126 邮箱',
    badge: '126',
    imap: { host: 'imap.126.com', port: 993, secure: true },
    smtp: { host: 'smtp.126.com', port: 465, secure: true },
    secretLabel: '客户端授权码',
    secretPlaceholder: '网易邮箱授权码（非登录密码）',
    hint: '登录网易 126 邮箱网页版，在「设置 → POP3/SMTP/IMAP」中开启 IMAP/SMTP 服务，生成客户端授权码。',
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

// 账户分组顺序：同类型邮箱始终挨在一起。
const ACCOUNT_PROVIDER_ORDER = ['gmail', 'qq', '163', '126', 'custom'];
const ACCOUNT_GROUP_LABELS = {
  gmail: 'Gmail',
  qq: 'QQ 邮箱',
  '163': '网易 163 邮箱',
  '126': '网易 126 邮箱',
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

// 与邮件服务 normalizeUidList 的单次操作上限一致。
const MAX_BATCH_UIDS = 100;
const NARROW_QUERY = '(max-width: 900px)';
const IS_MAC = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

const state = {
  accounts: [],
  currentAccountId: null,
  folders: [],
  folderError: '',
  currentFolder: 'INBOX',
  messages: [],
  page: 1,
  nextPage: 2,
  listCursor: null,
  pageError: '',
  pageSize: 20,
  hasMore: false,
  total: 0,
  search: '',
  unreadOnly: false,
  flaggedOnly: false,
  selectedUid: null,
  checkedUids: new Set(),
  checkAnchor: null,
  currentMessage: null,
  loadingMessages: false,
  loadingFolders: false,
  activeUid: null,
};

const els = {};
const prefs = structuredClone(defaults);
let updates;
const lastSync = new Map(), connectionResults = new Map(), positions = new Map();
let seenTimer, waitingToRead, saveQueue = Promise.resolve(true);
let mailboxCache = createMailboxCache(api);
let readerCache = createReaderCache(fetchReader);
const {
  hydrateContacts,
  loadContacts,
  rememberContacts,
  rememberMessageContacts,
  rememberMessageParticipants,
  clearContacts,
} = createContactsStore({
  getAccounts: () => state.accounts,
  getPrefs: () => prefs,
});
let listController;
let pendingPage;
let mailboxVersion = 0;
let accountsRequestId = 0;
let messagesRequestId = 0;
let foldersRequestId = 0;
let messageRequestId = 0;
let flagMutationVersion = 0;
let flagMutationsInFlight = 0;
let lastFlagMutationAt = 0;
let searchTimer = null;
let releaseMailBody = null;
let navigationTimer = null;
let readerPending = false;
let readerController;
let lowPriority = new AbortController();
let lastInboxUnread = null;
let lastAutoRefreshAt = 0;
let autoRefreshInFlight = false;
let autoRefreshTimer = null;
let foldersController = null;
const inboxUnreadSnapshot = new Map();
const accountSyncErrors = new Map();
const accountRows = new Map();
const pendingInboxChecks = new WeakSet();
let accountOrder = [];

const {
  confirmDialog,
  showModal,
  closeModal,
  dismissTopModal,
  toast,
  hasOpenModal,
} = createModalManager({
  els,
  prefs,
  onOpen: () => clearTimeout(seenTimer),
  onAllClosed: () => {
    if (waitingToRead === state.currentMessage && waitingToRead) scheduleSeen();
  },
});

const previewAttachment = createAttachmentPreviewer({ state, showModal, closeModal, toast });

const {
  notificationSupported,
  isNotifyEnabled,
  initNotifications,
  updateNotifyButton,
  toggleNotifications,
  trackInboxUnread,
  notifyNewInboxMail,
} = createNotificationManager({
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
});

const {
  isOpen: isAccountMenuOpen,
  openAccountId: openAccountMenuId,
  openAccountMenu,
  closeAccountMenu,
  clearAccountDragState,
  handleAccountDragStart,
  handleAccountDragOver,
  handleAccountDragLeave,
  handleAccountDrop,
  moveAccountWithinGroup,
} = createAccountMenuController({
  els,
  state,
  groupedAccounts,
  persistAccountOrder,
});


let realtimeAvailable = false;
let progressiveFolders = false;
const listening = new Set();
const verifiedAt = new Map();
const retryAfter = new Map();
const performanceStats = new Map();

function recordRead(id, elapsed, source) {
  const samples = performanceStats.get(id) || [];
  samples.push({ elapsed, source });
  if (samples.length > 50) samples.shift();
  performanceStats.set(id, samples);
}

function readStats(id) {
  const samples = performanceStats.get(id);
  if (!samples?.length) return null;
  const average = samples.reduce((sum, item) => sum + item.elapsed, 0) / samples.length;
  const hits = samples.filter(item => item.source !== 'network').length;
  return { average: Math.round(average), percent: Math.round(hits * 100 / samples.length), count: samples.length };
}
const unreadChecks = new Map();
let reconnecting = false;
function needsCheck(id) {
  return !listening.has(id) || Date.now() - (verifiedAt.get(id) || 0) >= 300000;
}
async function reconnectMail(manual = false, alreadyReset = false) {
  if (reconnecting || !navigator.onLine || !state.currentAccountId) return;
  if (!manual && (!prefs.refresh || (document.hidden && (!isNotifyEnabled() || !prefs.background)))) return;
  reconnecting = true;
  cancelInboxPoll();
  stopPrefetch();
  verifiedAt.clear();
  retryAfter.clear();
  try {
    if (!alreadyReset) await api.resetNetwork();
    syncInboxStream();
    if (manual || prefs.profiles[state.currentAccountId]?.sync !== false) {
      await Promise.all([loadFolders({ silent: true }), !state.search && loadMessages({ restore: true })]);
    }
    if (prefs.refresh) void pollAccountInboxes();
  } catch (error) {
    if (manual) toast(error.message, 'error');
  } finally { reconnecting = false; }
}

function syncInboxUnread(id) {
  if (unreadChecks.has(id) || flagMutationsInFlight) {
    pendingUnread.add(id);
    return;
  }
  const version = mailboxVersion;
  const flags = flagMutationVersion;
  const check = api.listFolders(id, true, liveController?.signal).then(({ folders }) => {
    if (version !== mailboxVersion) return;
    if (flags !== flagMutationVersion || flagMutationsInFlight) {
      pendingUnread.add(id);
      return;
    }
    const unread = inboxUnreadFromFolders(folders);
    mailboxCache.updateInboxUnread(id, unread);
    trackInboxUnread(id, unread);
    if (id === state.currentAccountId) {
      const inbox = state.folders.find(folder => folder.path.toUpperCase() === 'INBOX');
      if (inbox) inbox.unread = unread;
      lastInboxUnread = unread;
      renderFolders();
      updateDocumentTitle();
    }
  }).catch(() => {}).finally(() => {
    unreadChecks.delete(id);
    flushUnreadChecks();
  });
  unreadChecks.set(id, check);
}
const pendingUnread = new Set();
function flushUnreadChecks() {
  if (flagMutationsInFlight) return;
  for (const id of pendingUnread) {
    if (unreadChecks.has(id)) continue;
    pendingUnread.delete(id);
    if (navigator.onLine && id === state.currentAccountId) syncInboxUnread(id);
  }
}

let liveController;
let liveTimer;
const pendingChanges = new Map();
let unseenInsertions = 0;
let hiddenInboxId = null;

function updateNewMailButton(count = 0) {
  unseenInsertions = count;
  const button = document.getElementById('new-mail');
  button.hidden = !count;
  button.textContent = prefs.language === 'en' ? `↑ ${count} new message${count === 1 ? '' : 's'}` : `↑ ${count} 封新邮件`;
}

function syncInboxStream(stop = false) {
  const enabled = !stop && navigator.onLine && realtimeAvailable && prefs.refresh && state.accounts.length &&
    (!document.hidden || (prefs.background && isNotifyEnabled()));
  if (!enabled) {
    liveController?.abort();
    liveController = null;
    clearTimeout(liveTimer);
    liveTimer = null;
    pendingChanges.clear();
    pendingUnread.clear();
    listening.clear();
    updateConnectionPill();
    return;
  }
  if (liveController) return;
  liveController = new AbortController();
  const disconnected = new Set();
  void watchInboxes(liveController.signal, event => {
    if (event.networkChanged) return void reconnectMail(false, true);
    if (event.disconnected) {
      if (listening.delete(event.id)) disconnected.add(event.id);
      updateConnectionPill();
      return;
    }
    listening.add(event.id);
    updateConnectionPill();
    retryAfter.delete(event.id);
    if (event.ready) verifiedAt.set(event.id, Date.now());
    if (event.ready && disconnected.delete(event.id)) event.reconcile = true;
    queueInboxChange(event);
  }, () => {
    for (const id of listening) disconnected.add(id);
    listening.clear();
    updateConnectionPill();
  });
}

function queueInboxChange(event) {
  // 同一批 EXISTS 合并一次，连接就绪事件不能覆盖已经收到的新信事件。
  const prior = pendingChanges.get(event.id);
  if (!event.ready || !prior) pendingChanges.set(event.id, { ...event, reconcile: event.reconcile || prior?.reconcile });
  liveTimer ??= setTimeout(flushInboxChanges, 60);
}

const inserting = new Set();

async function refreshInbox(id, event) {
  const folder = state.currentFolder;
  const validity = state.listCursor?.validity;
  const previousTotal = state.total;
  const requestId = messagesRequestId;
  const signal = listController?.signal;
  const afterUid = state.messages.reduce((max, row) => Math.max(max, row.uid), 0);
  const stream = liveController;
  const version = mailboxVersion;
  const current = () => liveController === stream && !stream.signal.aborted && version === mailboxVersion &&
    id === state.currentAccountId && folder === state.currentFolder;
  inserting.add(id);
  try {
    if (!event.reconcile && !event.ready && !prefs.oldest && !state.unreadOnly && !state.flaggedOnly &&
        validity && afterUid && signal && event.count > previousTotal && event.count <= previousTotal + 50) {
      const data = await api.listMessages(id, { folder, page: 1, pageSize: state.pageSize, signal,
        sync: { validity, afterUid, previousTotal, deferStructure: prefs.snippets } }).catch(() => null);
      if (!current()) return;
      if (signal.aborted || requestId !== messagesRequestId) {
        // 翻页中止了增量请求，翻页结束后重新检查，避免丢掉唯一的到信事件。
        if (state.total < event.count && !pendingChanges.has(id)) queueInboxChange(event);
        return;
      }
      const fresh = data?.messages;
      if (data?.incremental && validity === data.validity && state.listCursor?.validity === validity &&
          previousTotal === state.total && fresh?.length && data.total === previousTotal + fresh.length &&
          fresh.every((row, i) => row.uid > afterUid && (!i || row.uid < fresh[i - 1].uid))) {
        // Keep the oldest loaded UID as the pagination boundary.
        state.messages = [...fresh, ...state.messages];
        state.total = data.total;
        const head = state.messages.slice(0, state.pageSize);
        mailboxCache.seed(id, folder, state.pageSize, { messages: head, validity, total: data.total,
          page: 1, pageSize: state.pageSize, nextBeforeUid: head.at(-1).uid, hasMore: data.total > head.length });
        if (els.messageList.scrollTop > 1) updateNewMailButton(unseenInsertions + fresh.length);
        renderMessages({ keepPosition: true });
        updateLoadMore();
        rememberMessageContacts(id, fresh);
        lastSync.set(id, Date.now());
        verifiedAt.set(id, Date.now());
        schedulePreviews(id, folder, data, requestId, signal);
        return;
      }
    }
    if (current()) await loadMessages({ silent: true, live: true, reconcile: event.reconcile || !event.count || event.count <= previousTotal });
  } finally {
    inserting.delete(id);
  }
}

function flushInboxChanges() {
  liveTimer = null;
  const background = new Set();
  for (const [id, event] of pendingChanges) {
    if (!state.accounts.some(account => account.id === id) || prefs.profiles[id]?.sync === false) {
      pendingChanges.delete(id);
      continue;
    }
    if (id !== state.currentAccountId) {
      if (inboxPoll) continue;
      pendingChanges.delete(id);
      if (event.ready && !event.reconcile && Date.now() - (lastSync.get(id) || 0) < 2000) continue;
      mailboxCache.invalidate(id);
      background.add(id);
      continue;
    }
    if (state.loadingMessages || inserting.has(id) || (flagMutationsInFlight && (event.reconcile || !(event.count > state.total)))) continue;
    pendingChanges.delete(id);
    const inbox = state.currentFolder.toUpperCase() === 'INBOX' && !state.search;
    if (event.ready && !event.reconcile && inbox && !state.unreadOnly && !state.flaggedOnly && state.total === event.count) continue;
    if (inbox && !document.hidden) {
      void refreshInbox(id, event);
      syncInboxUnread(id);
      continue;
    }
    if (inbox) hiddenInboxId = id;
    mailboxCache.invalidate(id);
    void loadFolders({ silent: true, live: true });
  }
  if (background.size) void pollAccountInboxes(undefined, background);
  if (pendingChanges.size) liveTimer = setTimeout(flushInboxChanges, 100);
}


// 会话内保留最近浏览过的列表，搜索词不写入本地数据库。
const mailboxViews = new Map();
const viewKey = () => JSON.stringify([state.currentAccountId, state.currentFolder]);
let localCacheAvailable = false;
let prefetchAvailable = false;
let prefetchTimer;
let prefetchController;
let prefetchAfter = 0;

function rememberView() {
  if (!state.currentAccountId || !state.listCursor || !state.messages.length) return;
  rememberPosition();
  const { messages, page, nextPage, total, hasMore, listCursor, search, unreadOnly, flaggedOnly, selectedUid } = state;
  const key = viewKey();
  mailboxViews.delete(key);
  const size = 2 * JSON.stringify(messages).length;
  if (size > 12 * 1024 * 1024) return;
  mailboxViews.set(key, { size, list: { messages, page, nextPage, total, hasMore, listCursor, search, unreadOnly, flaggedOnly },
    selectedUid, top: els.messageList.scrollTop });
  let bytes = [...mailboxViews.values()].reduce((sum, view) => sum + view.size, 0);
  while (mailboxViews.size > 12 || bytes > 12 * 1024 * 1024) {
    const oldest = mailboxViews.keys().next().value;
    bytes -= mailboxViews.get(oldest).size;
    mailboxViews.delete(oldest);
  }
}

function restoreView() {
  const view = mailboxViews.get(viewKey());
  mailboxViews.delete(viewKey());
  state.unreadOnly = view?.list.unreadOnly ?? false;
  state.flaggedOnly = view?.list.flaggedOnly ?? false;
  updateFilterToggles();
  if (!view) return;
  Object.assign(state, view.list);
  els.searchInput.value = state.search;
  els.searchClear.hidden = !state.search;
  renderMessages();
  updateLoadMore();
  els.messageList.scrollTop = view.top;
  if (view.selectedUid && state.messages.some(row => row.uid === view.selectedUid)) {
    void openMessage(view.selectedUid, { restoring: true });
  }
}

function forgetViews(id) {
  for (const key of mailboxViews.keys()) {
    if (!id || JSON.parse(key)[0] === id) mailboxViews.delete(key);
  }
}

async function fetchReader(id, options) {
  const { folder, uid, validity, signal, allowRemoteImages } = options;
  if (localCacheAvailable && prefs.diskCache && prefs.bodyCache && validity && !options.force) {
    const data = await api.localMail({ id, folder, uid, validity, remote: Number(allowRemoteImages) }, signal)
      .catch(() => null);
    signal?.throwIfAborted();
    if (data?.message?.uid === uid) return { ...data.message, fromCache: true };
  }
  if (!navigator.onLine) throw new Error('网络离线，这封邮件还没有缓存。');
  return api.getMessage(id, options);
}

function stopPrefetch() {
  clearTimeout(prefetchTimer);
  prefetchController?.abort();
}

function planPrefetch(rows, delay = 800) {
  if (!prefetchAvailable || !prefs.prefetch || !prefs.bodyCache || !state.listCursor ||
      !prefs.refresh || prefs.profiles[state.currentAccountId]?.sync === false) return;
  clearTimeout(prefetchTimer);
  const version = mailboxVersion;
  const id = state.currentAccountId;
  const folder = state.currentFolder;
  const validity = state.listCursor.validity;
  prefetchTimer = setTimeout(async () => {
    const connection = navigator.connection;
    if (connection?.saveData || ['slow-2g','2g'].includes(connection?.effectiveType)) return;
    prefetchController?.abort();
    prefetchController = new AbortController();
    const { signal } = prefetchController;
    for (const row of rows) {
      if (version !== mailboxVersion || document.hidden || !navigator.onLine || readerPending || signal.aborted ||
          state.loadingMessages || Date.now() < prefetchAfter || state.listCursor?.validity !== validity) break;
      if (!row || row.uid === state.selectedUid || !state.messages.includes(row)) continue;
      const start = performance.now();
      try {
        await readerCache.read(id, { folder, validity, uid: row.uid, allowRemoteImages: prefs.remote,
          signal, prefetch: true, peek: true }, row);
        if (performance.now() - start > 3000) prefetchAfter = Date.now() + 60000;
      } catch (error) {
        if (!signal.aborted && error.status !== 413) prefetchAfter = Date.now() + 60000;
      }
    }
  }, delay);
}


init();

async function init() {
  cacheElements();
  bindEvents();
  updateFilterToggles();
  initSession();
  await initSettings();
  updates = createUpdates({
    prefs, sidebarUpdate: els.sidebarUpdate, save: saveSettings, show: showModal, close: closeModal,
    async prepare(version) {
      if (document.querySelector('.compose-modal')) throw 'busy';
      if (!await saveQueue) throw 'save';
      await finishWrites();
      if (flagMutationsInFlight || document.querySelector('.compose-modal')) throw 'busy';
      const updateResume = state.currentAccountId ? {
        version, account:state.currentAccountId, folder:state.currentFolder,
        validity:String(state.listCursor?.validity || ''), uid:prefs.position ? state.selectedUid || 0 : 0,
        top:Math.max(0, Math.round(els.reader.scrollTop)),
      } : null;
      if (!await saveSettings({updateResume})) throw 'save';
      stopPrefetch();
      cancelInboxPoll();
      syncInboxStream(true);
    },
    async resume() {
      syncInboxStream();
      if (prefs.updateResume) await saveSettings({updateResume:null});
    },
  });
  startAutoRefresh();
  installDividers(saveSettings);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (prefs.theme === 'system') applyAppearance(prefs);
  });
  els.reader.addEventListener('scroll', rememberPosition, { passive: true });
  const resume = prefs.updateResume;
  if (resume) void saveSettings({updateResume:null});
  const restored = resume && (await api.settingsInfo().catch(() => null))?.version === resume.version;
  await loadAccounts({ selectId:restored ? resume.account : null, initialFolder:restored ? resume.folder : null });
  if (restored && resume.uid && !state.selectedUid && state.currentAccountId === resume.account &&
      state.currentFolder === resume.folder && resume.validity && String(state.listCursor?.validity) === resume.validity) {
    positions.set(positionKey(resume),resume.top);
    void openMessage(resume.uid,{restoring:true});
  }
}

function cacheElements() {
  const ids = [
    'app',
    'sidebar',
    'sidebar-update',
    'sidebar-toggle',
    'drawer-backdrop',
    'offline-banner',
    'search-input',
    'search-clear',
    'select-all',
    'mark-all-read',
    'unread-toggle',
    'flagged-toggle',
    'refresh-btn',
    'notify-btn',
    'compose-btn',
    'connection-pill',
    'advanced',
    'account-list',
    'folder-list',
    'folder-status',
    'folder-warning',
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
    'list-pane',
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
  els.advanced.addEventListener('click', () => {
    const version = mailboxVersion;
    openInboxSearch({
      accountId: state.currentAccountId, folder: state.currentFolder, pageSize: prefs.pageSize, oldest: prefs.oldest,
      folderTitle: els.folderTitle.textContent, outgoing: isOutgoingFolder(state.currentFolder),
      showModal, closeModal, createSvgIcon, createPaperclipIcon, starPath: ACTION_ICON_PATHS.star,
      openResult(message) {
        if (version !== mailboxVersion) return;
        // 同一文件夹内直接打开，保留列表、筛选、已加载页和阅读缓存。
        void openMessage(message.uid, { preview: message });
      },
    });
  });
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

  // 输入法选词时不查询拼音，候选确认后的 input 和 compositionend 共用一个计时器。
  let composing = false;
  const scheduleSearch = event => {
    clearTimeout(searchTimer);
    els.searchClear.hidden = !els.searchInput.value;
    if (composing || event.isComposing) return;
    if (!els.searchInput.value.trim()) applySearch('');
    else searchTimer = setTimeout(() => applySearch(els.searchInput.value), 350);
  };
  els.searchInput.addEventListener('compositionstart', () => {
    composing = true;
    clearTimeout(searchTimer);
  });
  els.searchInput.addEventListener('compositionend', event => {
    composing = false;
    scheduleSearch(event);
  });
  els.searchInput.addEventListener('input', scheduleSearch);
  els.searchInput.addEventListener('keydown', event => {
    if (composing || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      applySearch(els.searchInput.value);
    } else if (event.key === 'ArrowDown' && !state.loadingMessages &&
        els.searchInput.value.trim() === state.search && state.messages.length) {
      event.preventDefault();
      state.activeUid = state.messages[0].uid;
      revealMessage(els.messageList, 0);
      updateActiveInList();
      els.messageList.querySelector('.message-item')?.focus();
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

  els.messageList.addEventListener('scroll', () => {
    stopPrefetch();
    scheduleAutoLoadMore();
  }, { passive: true });
  els.messageList.addEventListener('pointerover', event => {
    const item = event.target.closest('.message-row');
    if (!item || item.contains(event.relatedTarget)) return;
    planPrefetch([state.messages.find(row => row.uid === Number(item.dataset.uid))], 300);
  });
  els.messageList.addEventListener('pointerleave', () => clearTimeout(prefetchTimer));

  document.addEventListener('click', handleDelegatedClick);
  window.addEventListener('mailite-link-failed', event => showLinkError(event.detail));
  document.addEventListener('keydown', handleKeydown);

  const narrow = window.matchMedia(NARROW_QUERY);
  if (typeof narrow.addEventListener === 'function') {
    narrow.addEventListener('change', (event) => {
      if (!event.matches && prefs.pane !== "hidden") els.app.classList.remove('show-reader', 'show-sidebar');
      else if (state.selectedUid != null) els.app.classList.add('show-reader');
    });
  }
}

function handleKeydown(event) {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape') {
    if (isAccountMenuOpen()) {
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

  if (!hasModal && (event.metaKey || event.ctrlKey) && event.key === ',') {
    event.preventDefault();
    showSettings();
    return;
  }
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

  if (!hasModal && !typing && !event.altKey && (event.metaKey || event.ctrlKey) &&
      event.key.toLowerCase() === 'f' && state.currentAccountId) {
    event.preventDefault();
    if (event.shiftKey) els.advanced.click();
    else {
      els.searchInput.focus();
      els.searchInput.select();
    }
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (typing || hasModal) return;

  const raw = event.key.toLowerCase();
  const key = event.shiftKey && ['i','u'].includes(raw) ? raw :
    prefs.singleKeys && Object.keys(shortcuts).find(k => (prefs.keys[k] || k) === raw);
  if (key === '?') {
    event.preventDefault();
    openShortcutsHelp();
    return;
  }
  if (key === '/') {
    event.preventDefault();
    els.searchInput.focus();
    return;
  }
  if (key === 'c') {
    event.preventDefault();
    openCompose();
    return;
  }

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
    if (state.selectedUid != null) {
      navigateMessage(direction, { keyboard: true });
    } else {
      moveActiveMessage(direction);
    }
    return;
  }
  if (
    event.key === 'Enter' &&
    state.activeUid &&
    !(target instanceof HTMLElement && target.closest('button, a, summary, [role="button"]'))
  ) {
    event.preventDefault();
    openMessage(state.activeUid);
    return;
  }
  if (key === 'u' && state.selectedUid != null) {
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
  if (key === 'r') {
    event.preventDefault();
    openCompose({ replyTo: state.currentMessage, mode: 'reply' });
  } else if (key === 'a') {
    event.preventDefault();
    openCompose({ replyTo: state.currentMessage, mode: 'reply-all' });
  } else if (key === 'f') {
    event.preventDefault();
    openCompose({ replyTo: state.currentMessage, mode: 'forward' });
  } else if (key === 'p') {
    event.preventDefault();
    openPrintPreview(state.currentMessage);
  }
}

/** 快捷键切换已读状态：阅读中作用于当前邮件，列表中作用于高亮邮件。 */
function setActiveSeen(seen) {
  if (state.currentMessage) {
    if (!seen) { waitingToRead = null; clearTimeout(seenTimer); }
    if (state.currentMessage.seen !== seen) toggleSeen();
    return;
  }
  const uid = state.activeUid ?? state.selectedUid;
  if (!uid) return;
  const message = state.messages.find((item) => item.uid === uid);
  if (!message || message.seen === seen) return;
  toggleRowSeen(uid);
}

function showLinkError(url) {
  toast('无法打开链接，请复制后手动打开。', 'error', {
    actionLabel: '复制链接', duration: 9000,
    onAction: async () => {
      try {
        await navigator.clipboard.writeText(url);
        toast('已复制链接', 'success');
      } catch {
        toast('无法访问剪贴板，请右键复制链接。', 'error');
      }
    },
  });
}

async function handleDelegatedClick(event) {
  const target = event.target.closest('[data-action]');
  // 点击菜单以外的任何位置都先收起账户菜单；点击「⋯」本身则由下方逻辑切换。
  if (isAccountMenuOpen() && !(target && target.dataset.action === 'open-account-menu')) {
    closeAccountMenu();
  }
  if (!target || target.disabled) return;
  const action = target.dataset.action;

  switch (action) {
    case 'open-add-account':
      openAccountModal(target.dataset.provider || '');
      break;
    case 'select-account':
      if (target.dataset.id === state.currentAccountId) {
        closeSidebar();
        break;
      }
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
      if (target.dataset.path === state.currentFolder && !state.search && els.listStatus.hidden) {
        closeSidebar();
        break;
      }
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
      await applySearch(els.searchInput.value, { filtersChanged: true });
      break;
    case 'load-more':
      await loadMoreMessages();
      break;
    case 'retry-load':
      await Promise.all([
        loadMessages({ page: 1 }),
        state.folderError && !state.loadingFolders && loadFolders(),
      ]);
      break;
    case 'retry-folders':
      if (!state.loadingFolders) await loadFolders();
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
      await toggleRowStar(Number(target.dataset.uid));
      break;
    case 'toggle-row-seen':
      await toggleRowSeen(Number(target.dataset.uid));
      break;
    case 'toggle-seen':
      await toggleSeen();
      break;
    case 'delete-message':
      await deleteCurrentMessage();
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
    case 'open-settings': showSettings(); break;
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
      if (isAccountMenuOpen() && openAccountMenuId() === menuAccountId) {
        closeAccountMenu();
      } else {
        openAccountMenu(target, menuAccountId);
      }
      break;
    }
    case 'toggle-select-message':
      toggleCheckedMessage(target, event.shiftKey);
      break;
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
      clearSelection();
      break;
    case 'preview-attachment':
      await previewAttachment({
        folder: target.dataset.folder,
        uid: Number(target.dataset.uid),
        index: Number(target.dataset.index),
        part: target.dataset.part,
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

async function loadAccounts({ selectId = null, initialFolder = null } = {}) {
  const requestId = ++accountsRequestId;
  try {
    const data = await api.listAccounts();
    if (requestId !== accountsRequestId) return;
    state.accounts = Array.isArray(data?.accounts) ? data.accounts : [];
    localCacheAvailable = data.localCache === true;
    prefetchAvailable = data.prefetch === true;
    realtimeAvailable = data.realtime === true;
    progressiveFolders = data.progressiveFolders === true;
    void hydrateContacts();
    syncInboxStream();
    // 清理已删除账户的未读缓存，避免留下无主数据。
    const accountIds = new Set(state.accounts.map((account) => account.id));
    for (const id of [...inboxUnreadSnapshot.keys()]) {
      if (!accountIds.has(id)) inboxUnreadSnapshot.delete(id);
    }
    updateDock();
    els.advanced.disabled = !state.accounts.length;
    renderAccounts();

    if (state.accounts.length === 0) {
      invalidateMailbox();
      state.currentAccountId = null;
      state.folders = [];
      state.messages = [];
      state.currentMessage = null;
      state.selectedUid = null;
      state.total = 0;
      state.hasMore = false;
      state.folderError = '';
      renderFolders();
      closeReader();
      showOnboarding(true);
      resetList();
      return;
    }

    showOnboarding(false);
    const preferred =
      (selectId && state.accounts.some((item) => item.id === selectId) && selectId) ||
      (state.currentAccountId && state.accounts.some((item) => item.id === state.currentAccountId)
        ? state.currentAccountId
        : state.accounts.find(a => a.id === prefs.startup)?.id || state.accounts.find(a => a.id === prefs.lastAccount)?.id || state.accounts[0].id);
    const firstPage = selectAccount(preferred, preferred === selectId ? initialFolder : null);
    // 当前账户已发起请求。其他账户的未读数无需等首屏，预热仍给首屏让路。
    void pollAccountInboxes(firstPage);
    await firstPage;
  } catch (error) {
    if (requestId !== accountsRequestId) return;
    showOnboarding(false);
    els.composeBtn.disabled = state.accounts.length === 0;
    if (!state.currentAccountId) {
      resetList();
      showListError(`无法加载账户：${error.message}`, 'retry-accounts');
    }
    toast(`账户加载失败：${error.message}`, 'error');
  }
}

// UID 只在同一账户的同一文件夹内有效，切回同一目录也应丢弃旧请求。
function invalidateMailbox() {
  mailboxVersion++;
  stopPrefetch();
  state.loadingFolders = false;
  pendingPage = null;
  listController?.abort();
  foldersController?.abort();
  foldersController = null;
  messagesRequestId++;
  state.loadingMessages = false;
  els.messageList.removeAttribute('aria-busy');
  state.checkAnchor = null;
  state.checkedUids.clear();
  state.activeUid = null;
  clearTimeout(searchTimer);
  closeReader();
  resetList();
  updateBatchBar();
}

async function selectAccount(accountId, initialFolder = null) {
  if (!accountId) return;
  const account = state.accounts.find((item) => item.id === accountId);
  if (!account) return;

  cancelInboxPoll();
  rememberView();
  invalidateMailbox();
  const version = mailboxVersion;
  foldersRequestId++;
  state.loadingFolders = false;
  els.folderStatus.textContent = '';
  pendingInboxChecks.delete(account);
  const previousRow = accountRows.get(state.currentAccountId);
  previousRow?.classList.remove('is-active');
  previousRow?.firstElementChild.removeAttribute('aria-current');
  state.currentAccountId = accountId;
  if (prefs.lastAccount !== accountId) void saveSettings({ lastAccount: accountId });
  const row = accountRows.get(accountId);
  row.classList.add('is-active');
  row.firstElementChild.setAttribute('aria-current', 'true');
  // 恢复上次浏览的文件夹；不存在时回落到收件箱。
  state.currentFolder = initialFolder || (prefs.folder === 'last' && loadFolderPreference(accountId)) || 'INBOX';
  const cachedFolders = mailboxCache.folders(accountId);
  state.folders = cachedFolders || [];
  state.folderError = '';
  state.search = '';
  state.page = 1;
  state.selectedUid = null;
  state.currentMessage = null;
  state.total = 0;
  state.hasMore = false;
  lastInboxUnread = cachedFolders ? inboxUnreadCount() : null;
  updateDocumentTitle();
  els.searchInput.value = '';
  els.searchClear.hidden = true;
  closeSidebar();
  closeAccountMenu();
  updateListAccount();
  renderFolders();
  updateFolderTitle();

  // 首屏不等待标签和未读数。目录迟到时只能修正同一次切换中的无效路径。
  restoreView();
  const listVersion = messagesRequestId + 1;
  const firstPage = loadMessages({ restore: true });
  if (navigator.onLine && (!cachedFolders || !cachedFolders.some(f => f.path === state.currentFolder))) {
    void loadFolders().then(loaded => {
      if (!loaded || version !== mailboxVersion || listVersion !== messagesRequestId) return;
      if (state.currentFolder !== 'INBOX' && !state.folders.some(f => f.path === state.currentFolder)) {
        void selectFolder('INBOX');
      }
    });
  }
  await firstPage;
}

/** 记录每个账户最近浏览的文件夹，刷新或切换账户后恢复。 */
function loadFolderPreference(accountId) {
  if (!accountId) return '';
  if (prefs.lastFolders[accountId]) return prefs.lastFolders[accountId];
  // 兼容旧版浏览器记录。桌面服务端口会变化，新记录随账户保存在配置目录。
  try {
    const path = localStorage.getItem(`mailite:folder:${accountId}`);
    if (path) saveFolderPreference(accountId, path);
    return path || '';
  } catch { return ''; }
}

function saveFolderPreference(accountId, folderPath) {
  if (!accountId || !folderPath || prefs.lastFolders[accountId] === folderPath) return;
  void saveSettings({ lastFolders: { ...prefs.lastFolders, [accountId]: folderPath } }).then(ok => {
    if (ok) {
      try { localStorage.removeItem(`mailite:folder:${accountId}`); } catch { /* 旧记录可能不可访问 */ }
    }
  });
}

async function completeFolderCounts(id, revision, signal, requestId, flags) {
  try {
    while (!signal.aborted && id === state.currentAccountId && requestId === foldersRequestId) {
      const data = await api.listFolders(id, false, signal, { revision });
      if (signal.aborted || id !== state.currentAccountId || requestId !== foldersRequestId ||
          data.revision !== revision || flags !== flagMutationVersion || flagMutationsInFlight) return;
      const byPath = new Map(data.folders.map(row => [row.path, row]));
      for (const folder of state.folders) {
        if (folder.path.toUpperCase() === 'INBOX') continue;
        const row = byPath.get(folder.path);
        if (Number.isFinite(row?.unread)) {
          folder.unread = row.unread;
          folder.messages = row.messages;
        }
      }
      renderFolders();
      if (!data.more) break;
    }
  } catch { /* 保留已显示的文件夹，下次同步补齐剩余未读数。 */ }
}

async function loadFolders({ silent = false, notify = true, live = false, force = false } = {}) {
  const accountId = state.currentAccountId;
  if (!accountId) return;
  foldersController?.abort();
  const controller = new AbortController();
  foldersController = controller;
  const requestId = ++foldersRequestId;
  const flagVersion = flagMutationVersion;
  state.loadingFolders = true;
  if (!silent) {
    els.folderStatus.textContent = '加载中…';
    els.folderWarning.querySelector('button').setAttribute('aria-disabled', 'true');
    if (state.folders.length === 0) renderFolders();
  }
  try {
    const data = await mailboxCache.refreshFolders(accountId, controller.signal, progressiveFolders ? { force } : undefined);
    if (requestId !== foldersRequestId || accountId !== state.currentAccountId) return;
    // 加载期间若刚改过标志位，首次进入需重试，静默刷新可直接跳过。
    if (silent && flagMutationsInFlight) return;
    if (flagVersion !== flagMutationVersion) {
      if (!silent) return loadFolders({ notify: false });
      return;
    }
    const previousUnread = lastInboxUnread;
    state.folders = Array.isArray(data?.folders) ? data.folders : [];
    state.folderError = '';
    renderFolders();
    updateFolderTitle();
    updateBatchBar();
    if (state.currentMessage && !silent) {
      els.reader.querySelector('.reader-toolbar')?.replaceWith(createReaderToolbar(state.currentMessage));
    }
    const unread = inboxUnreadCount();
    updateDocumentTitle();
    if (!live && notify && previousUnread !== null && unread > previousUnread &&
        prefs.profiles[accountId]?.notify !== false && !quietNow(prefs)) {
      toast(`收到 ${unread - previousUnread} 封新邮件`, 'success');
    }
    lastInboxUnread = unread;
    trackInboxUnread(accountId, unread, { notify });
    if (data.more && data.revision) void completeFolderCounts(accountId, data.revision, controller.signal, requestId, flagVersion);
    return true;
  } catch (error) {
    if (error?.name === 'AbortError') return;
    if (requestId !== foldersRequestId || accountId !== state.currentAccountId) return;
    if (silent) return;
    state.folderError = error.message;
    renderFolders();
  } finally {
    if (foldersController === controller) foldersController = null;
    if (requestId === foldersRequestId) {
      state.loadingFolders = false;
      els.folderWarning.querySelector('button').removeAttribute('aria-disabled');
      els.folderStatus.textContent = '';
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

// 所有写入都按发起操作时的账户更新缓存，切换后返回的结果也不例外。
async function mutateMailbox(operation, accountId, args) {
  let result;
  try {
    if (args.folder === state.currentFolder && accountId === state.currentAccountId && state.listCursor?.validity) {
      args = { ...args, validity: state.listCursor.validity };
    }
    result = await operation(accountId, args);
  } catch (error) {
    mailboxCache.invalidate(accountId);
    throw error;
  }
  mailboxCache.invalidate(accountId);
  return result;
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
  flushUnreadChecks();
}

async function autoRefresh() {
  if (!prefs.refresh || !navigator.onLine || reconnecting) return;
  if (Date.now() - lastAutoRefreshAt < 15_000) return;
  const visible = document.visibilityState === 'visible';
  // 窗口隐藏时仅在开启系统通知的情况下继续轮询，其余场景保持静止。
  if (!visible && (!prefs.background || !isNotifyEnabled())) return;
  if (!state.currentAccountId || autoRefreshInFlight) return;
  if (readerPending && state.currentFolder.toUpperCase() !== 'INBOX') {
    if (needsCheck(state.currentAccountId) && prefs.profiles[state.currentAccountId]?.sync !== false) {
      syncInboxUnread(state.currentAccountId);
    }
    return;
  }
  if (flagMutationsInFlight > 0) return;
  // 刚改过已读/星标时留出服务器同步时间，避免静默刷新用旧快照回滚行状态。
  if (Date.now() - lastFlagMutationAt < 10_000) return;
  if (state.loadingMessages || state.loadingFolders) return;
  if (visible && document.querySelector('.modal-overlay')) return;

  autoRefreshInFlight = true;
  lastAutoRefreshAt = Date.now();
  try {
    const inbox = state.currentFolder.toUpperCase() === 'INBOX';
    const refreshList = visible && (inbox || state.page === 1) && !state.search;
    const due = new Set(state.accounts.filter(account => needsCheck(account.id)).map(account => account.id));
    if (due.size) void pollAccountInboxes(undefined, due);
    if ((inbox && !due.has(state.currentAccountId)) || prefs.profiles[state.currentAccountId]?.sync === false) return;
    await Promise.all([
      refreshList && loadMessages({ page: 1, silent: true, live: inbox }),
      loadFolders({ silent: true }),
    ]);
  } finally {
    autoRefreshInFlight = false;
  }
}

function updateConnectionPill() {
  const pill = els.connectionPill;
  if (!pill) return;
  if (!state.accounts.length) {
    pill.hidden = true;
    return;
  }
  const label = pill.querySelector('.connection-label');
  if (!navigator.onLine) {
    pill.hidden = false;
    pill.classList.add('is-offline');
    pill.classList.remove('is-live');
    if (label) label.textContent = ui('离线缓存');
    return;
  }
  if (listening.size > 0) {
    pill.hidden = false;
    pill.classList.add('is-live');
    pill.classList.remove('is-offline');
    if (label) label.textContent = ui('实时监听');
    return;
  }
  pill.hidden = true;
}

function updateOfflineBanner() {
  if (els.offlineBanner) els.offlineBanner.hidden = navigator.onLine;
  updateConnectionPill();
}

function startAutoRefresh() {
  updateOfflineBanner();
  let lastTick = Date.now();
  const checkWake = () => {
    const gap = Date.now() - lastTick;
    lastTick = Date.now();
    if (gap > 45000) void reconnectMail();
  };
  setInterval(checkWake, 15000);
  window.addEventListener('offline', () => {
    updateOfflineBanner();
    syncInboxStream(true);
    cancelInboxPoll();
    stopPrefetch();
  });
  window.addEventListener('online', () => {
    updateOfflineBanner();
    void reconnectMail();
  });
  navigator.connection?.addEventListener('change', () => void reconnectMail());
  window.addEventListener('focus', checkWake);
  window.addEventListener('pagehide', () => syncInboxStream(true));
  window.addEventListener('pageshow', () => syncInboxStream());
  document.getElementById('new-mail').addEventListener('click', () => {
    els.messageList.scrollTop = 0;
    updateNewMailButton();
  });
  els.messageList.addEventListener('scroll', () => {
    if (unseenInsertions && els.messageList.scrollTop <= 1) updateNewMailButton();
  }, { passive: true });
  document.addEventListener('visibilitychange', () => {
    checkWake();
    syncInboxStream();
    if (document.hidden) {
      stopPrefetch();
      clearTimeout(seenTimer);
    }
    else {
      if (hiddenInboxId && liveController) queueInboxChange({ id: hiddenInboxId });
      hiddenInboxId = null;
      if (waitingToRead && waitingToRead === state.currentMessage) scheduleSeen();
      autoRefresh();
    }
  });
  window.addEventListener('focus', autoRefresh);
}

/* ---------------- 偏好与收件箱后台轮询 ---------------- */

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
  applySettings({ ...defaults, ...preferences.settings });
  accountOrder = Array.isArray(preferences.accountOrder)
    ? preferences.accountOrder.filter((id) => typeof id === 'string')
    : [];
  await initNotifications(preferences.notifications);
}

/** 后台轮询其他账户的收件箱未读数；用于账户未读徽标与系统通知。 */
let inboxPoll;
function cancelInboxPoll() {
  inboxPoll?.controller.abort();
  inboxPoll = null;
}

function pollAccountInboxes(firstPage, only) {
  if (!navigator.onLine) return Promise.resolve();
  const accounts = state.accounts;
  if (inboxPoll?.accounts === accounts) return inboxPoll.promise;
  cancelInboxPoll();
  const controller = new AbortController();
  const background = account => !controller.signal.aborted && accounts === state.accounts &&
    account.id !== state.currentAccountId && prefs.profiles[account.id]?.sync !== false;
  const others = accounts.filter(account => background(account) && (!only || only.has(account.id)));
  const ready = [];
  const check = async account => {
    if (!background(account) || retryAfter.get(account.id)?.until > Date.now()) return;
    pendingInboxChecks.add(account);
    try {
      const data = await api.listFolders(account.id, true, controller.signal);
      // 期间即使切到该账户又切走，也不能用旧结果覆盖前台读信后的未读数。
      if (!background(account) || !pendingInboxChecks.has(account)) return;
      const unread = inboxUnreadFromFolders(data?.folders);
      mailboxCache.updateInboxUnread(account.id, unread);
      trackInboxUnread(account.id, unread);
      lastSync.set(account.id, Date.now());
      verifiedAt.set(account.id, Date.now());
      retryAfter.delete(account.id);
      if (accountSyncErrors.delete(account.id)) updateAccountUnreadBadge(account.id);
      if (prefs.preload && !prefs.oldest) ready.push(account);
    } catch (error) {
      if (error?.name === 'AbortError') return;
      if (!background(account)) return;
      const delay = Math.min(300000, (retryAfter.get(account.id)?.delay || 15000) * 2);
      retryAfter.set(account.id, { delay, until: Date.now() + delay });
      accountSyncErrors.set(account.id, error?.message || '同步失败');
      updateAccountUnreadBadge(account.id);
    } finally {
      if (!controller.signal.aborted) pendingInboxChecks.delete(account);
    }
  };
  // 优先领取排队的状态查询，再利用空闲名额预热。
  // 若另一个账户长时间离线，已就绪的邮箱仍可独立完成预热。
  let next = 0;
  let warm = 0;
  async function worker() {
    while (next < others.length && !controller.signal.aborted) {
      // 其他账户的未读检查不占用当前正文连接。只有预热需要让路。
      await check(others[next++]);
    }
    await firstPage;
    while (warm < ready.length && !controller.signal.aborted) {
      const account = ready[warm++];
      if (readerPending || !background(account) || document.hidden || state.loadingMessages ||
          mailboxCache.read(account.id, 'INBOX', state.pageSize)) continue;
      try {
        const signal = AbortSignal.any?.([controller.signal, lowPriority.signal]) ?? controller.signal;
        await mailboxCache.refresh(account.id, 'INBOX', state.pageSize, signal, true);
      } catch {
        // 预热失败时由用户下一次打开收件箱重新获取。
      }
    }
  }
  const promise = Promise.all(Array.from({ length: Math.min(prefs.concurrency, others.length) }, worker)).finally(() => {
    if (inboxPoll?.promise === promise) inboxPoll = null;
  });
  inboxPoll = { accounts, promise, controller };
  return promise;
}

async function selectFolder(path) {
  if (!state.currentAccountId || !path) return;
  rememberView();
  invalidateMailbox();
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
  restoreView();
  await loadMessages({ restore: true });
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
  accountRows.clear();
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
      name.textContent = ui(group.label);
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
      const badge = createProviderBadge(account);
      if (group.accounts.length > 1) {
        // 服务商徽标同时作为拖动手柄，避免整行按钮拦截原生拖拽。
        badge.draggable = true;
        badge.title = '拖动调整排序';
        badge.classList.add('is-draggable');
      }
      main.append(badge, text);

      // 账户级未读徽标与同步异常提示：无需切换账户即可掌握各邮箱状态。
      const syncErr = document.createElement('span');
      syncErr.className = 'account-error';
      syncErr.textContent = '!';
      syncErr.setAttribute('aria-hidden', 'true');
      syncErr.hidden = true;
      const unreadPill = document.createElement('span');
      unreadPill.className = 'account-unread';
      unreadPill.dataset.accountId = account.id;
      unreadPill.setAttribute('aria-hidden', 'true');
      main.append(syncErr, unreadPill);
      if (account.id === state.currentAccountId) main.setAttribute('aria-current', 'true');
      accountRows.set(account.id, item);

      const actions = document.createElement('div');
      actions.className = 'account-actions';
      const more = makeButton('', 'account-more', {
        action: 'open-account-menu',
        dataset: { id: account.id },
        ariaLabel: `账户 ${account.email} 的更多操作`,
        title: '更多操作',
      });
      more.append(createSvgIcon(['M5 12h.1M12 12h.1M19 12h.1'], 16));
      more.setAttribute('aria-expanded', 'false');
      more.setAttribute('aria-haspopup', 'menu');
      actions.append(more);

      item.append(main, actions);
      updateAccountUnreadBadge(account.id);
      els.accountList.append(item);
    }
  }
  updateListAccount();
}

function updateAccountUnreadBadge(id) {
  const main = accountRows.get(id)?.firstElementChild;
  if (!main) return;
  const pill = main.querySelector('.account-unread');
  const errDot = main.querySelector('.account-error');
  const count = inboxUnreadSnapshot.get(id) || 0;
  const err = accountSyncErrors.get(id) || '';
  pill.hidden = count === 0;
  pill.textContent = count > 999 ? '999+' : String(count);
  pill.title = count > 0 ? `${count} 封未读邮件` : '';
  if (errDot) {
    errDot.hidden = !err;
    errDot.title = err ? `同步异常：${err}` : '';
  }
  const email = main.dataset.email || main.title.split('\n')[0];
  main.dataset.email = email;
  main.title = err ? `${email}\n同步异常：${err}` : email;
  main.setAttribute(
    'aria-label',
    `切换到账户 ${email}${count ? '，' + count + ' 封未读' : ''}${err ? '，同步异常' : ''}`,
  );
}

/** 多账户时在列表标题右侧显示当前邮箱，单账户时隐藏以免占用高度。 */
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
  const badge = createProviderBadge(account);
  badge.classList.add('provider-badge-sm');
  els.listAccountBadge.replaceChildren(badge);
  els.listAccountEmail.textContent = account.email || '未命名账户';
  els.listAccountEmail.title = account.email || '';
  els.listAccount.setAttribute('aria-label', `当前邮箱：${account.email || '未命名账户'}`);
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

function createProviderBadge({ provider, id }) {
  const key = PROVIDERS[provider] ? provider : 'custom';
  const badge = document.createElement('span');
  badge.className = `provider-badge ${['163', '126'].includes(key) ? 'netease' : key}`;
  const profile = prefs.profiles[id];
  badge.textContent = profile?.avatar || PROVIDERS[key].badge;
  if (profile?.color) { badge.style.background = profile.color; badge.style.color = '#fff'; }
  badge.setAttribute('aria-hidden', 'true');
  return badge;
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
  text.textContent = ui(label);
  button.append(icon, text);
  return button;
}

// 同一账户目录结构不变时只更新选中态和计数，保留焦点及滚动位置。
let folderStructure;
function renderFolders() {
  const warning = els.folderWarning;
  const restoreFocus = !state.folderError && warning.contains(document.activeElement);
  warning.hidden = !state.folderError;
  if (!state.loadingFolders) warning.querySelector('button').removeAttribute('aria-disabled');
  const message = state.folderError && (state.folders.length ? '目录未更新。' : '') + state.folderError;
  if (warning.firstElementChild.textContent !== message) warning.firstElementChild.textContent = message;
  const structure = state.folders.length && state.currentAccountId
    ? JSON.stringify([state.currentAccountId, state.folders.map(f => [f.path, f.name, f.specialUse])])
    : null;
  const reuse = structure && structure === folderStructure;
  folderStructure = structure;
  if (!reuse) els.folderList.replaceChildren();

  if (!state.currentAccountId) {
    const empty = document.createElement('li');
    empty.className = 'folder-empty';
    empty.textContent = '添加账户后显示文件夹。';
    els.folderList.append(empty);
    return;
  }

  if (state.folders.length === 0) {
    if (state.folderError) return;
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

  for (const [index, folder] of state.folders.entries()) {
    const item = reuse ? els.folderList.children[index] : createFolderItem(folder);
    const btn = item.firstElementChild;
    const active = folder.path === state.currentFolder;
    item.classList.toggle('is-active', active);
    if (active && !btn.hasAttribute('aria-current')) btn.setAttribute('aria-current', 'true');
    if (!active) btn.removeAttribute('aria-current');
    const unread = Number.isFinite(folder.unread) ? folder.unread : 0;
    let badge = btn.querySelector('.unread-badge');
    if (unread > 0) {
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'unread-badge';
        btn.append(badge);
      }
      const count = unread > 999 ? '999+' : String(unread);
      if (badge.textContent !== count) badge.textContent = count;
      const label = `${unread} 封未读`;
      if (badge.getAttribute('aria-label') !== label) badge.setAttribute('aria-label', label);
    } else badge?.remove();
    if (!reuse) els.folderList.append(item);
    if (active && restoreFocus) btn.focus({ preventScroll: true });
  }
}

function createFolderItem(folder) {
  const item = document.createElement('li');
  item.className = 'folder-item';
  item.classList.toggle('is-inbox', folder.path.toUpperCase() === 'INBOX' || folder.specialUse?.toLowerCase() === '\\inbox');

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
  item.append(btn);
  return item;
}

function updateFolderTitle() {
  const folder = state.folders.find((item) => item.path === state.currentFolder);
  els.folderTitle.textContent = folder
    ? folderDisplayName(folder)
    : state.currentFolder === 'INBOX'
      ? ui('收件箱')
      : state.currentFolder || '邮件';
}

function folderDisplayName(folder) {
  if (!folder) return '邮件';
  const special = typeof folder.specialUse === 'string' ? folder.specialUse.toLowerCase() : '';
  if (special && SPECIAL_FOLDER_LABELS[special]) return ui(SPECIAL_FOLDER_LABELS[special]);
  if (folder.path === 'INBOX') return ui('收件箱');
  return folder.name || folder.path || '未命名文件夹';
}

function showOnboarding(visible) {
  els.onboarding.hidden = !visible;
  const updateHost = visible ? els.onboarding : els.sidebar;
  if (els.sidebarUpdate.parentElement !== updateHost) updateHost.append(els.sidebarUpdate);
  els.app.classList.toggle('no-accounts', visible);
  els.searchInput.disabled = visible;
  els.composeBtn.disabled = visible;
  updateConnectionPill();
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
    message: `确定删除账户「${account.email}」吗？本地授权码、旧版草稿及最近联系人将一并移除，此操作不可撤销。`,
    confirmText: '删除',
    danger: true,
  });
  if (!confirmed) return;

  try {
    await api.deleteAccount(accountId);
    forgetViews(accountId);
    performanceStats.delete(accountId);
    retryAfter.delete(accountId);
    clearImages(accountId);
    readerCache.clear(accountId);
    lastSync.delete(accountId);
    connectionResults.delete(accountId);
    accountSyncErrors.delete(accountId);
    contactsCache.delete(accountId);
    for (const key of [...positions.keys()]) {
      try {
        if (JSON.parse(key)[0] === accountId) positions.delete(key);
      } catch { /* ignore */ }
    }
    const profiles = { ...prefs.profiles };
    delete profiles[accountId];
    const lastFolders = { ...prefs.lastFolders };
    delete lastFolders[accountId];
    const patch = { profiles, lastFolders, proxyAccounts: prefs.proxyAccounts.filter(id => id !== accountId) };
    for (const key of ['sender','startup','lastAccount']) if (prefs[key] === accountId) patch[key] = '';
    void saveSettings(patch);
    mailboxCache.invalidate(accountId);
    try {
      removeAccountData(localStorage, accountId);
    } catch {
      toast('无法清理浏览器中的本地数据，请手动清除站点数据。', 'error');
    }
    toast('账户已删除', 'success');
    if (state.currentAccountId === accountId) {
      invalidateMailbox();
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

async function loadMessages({ page = 1, append = false, silent = false, restore = false, live = false, reconcile = false } = {}) {
  const accountId = state.currentAccountId;
  if (!accountId) return;

  const folder = state.currentFolder;
  const search = state.search;
  const unreadOnly = state.unreadOnly;
  const flaggedOnly = state.flaggedOnly;
  const cursor = append ? state.listCursor : null;
  state.pageError = '';
  const fast = !prefs.oldest && !append && page === 1 && !search && !unreadOnly && !flaggedOnly;
  const previous = fast && mailboxCache.read(accountId, folder, state.pageSize);
  // 等所有已浏览的页面刷新成功后再替换，断网时保留原位置与勾选。
  const inPlace = restore && page === 1 && state.messages.length > 0 && els.listStatus.hidden &&
    !els.messageList.querySelector('.skeleton-item');
  if (inPlace) silent = true;
  let cached = restore && !inPlace && previous;
  if (cached) {
    state.listCursor = listCursor(cached);
    Object.assign(state, mergePage([], cached.messages, cached, page, state.pageSize));
    els.messageList.scrollTop = 0;
    renderMessages();
    updateLoadMore();
    silent = true;
  }
  if (!append) pendingPage = null;
  listController?.abort();
  listController = new AbortController();
  const requestId = ++messagesRequestId;
  const readerAtStart = messageRequestId;
  const flagVersion = flagMutationVersion;

  state.loadingMessages = true;
  els.messageList.setAttribute('aria-busy', 'true');
  updateSelectAllState();
  if (!silent) {
    if (append) {
      updateLoadMore();
    } else {
      clearSelection();
      renderListSkeleton();
    }
  }

  try {
    if (restore && fast && !cached && !inPlace && localCacheAvailable && prefs.diskCache) {
      const local = await api.localMail({ id: accountId, folder, count: state.pageSize }, listController.signal).catch(() => null);
      if (requestId !== messagesRequestId) return;
      if (local?.folders && !state.folders.length) {
        state.folders = local.folders;
        renderFolders();
        updateFolderTitle();
      }
      if (local?.list?.messages.length) {
        const messages = local.list.messages.slice(0, state.pageSize);
        cached = { ...local.list, messages, page: 1, pageSize: state.pageSize, hasMore: messages.length < local.list.total,
          nextBeforeUid: Math.min(...messages.map(row => row.uid)) };
        mailboxCache.seed(accountId, folder, state.pageSize, cached);
        state.listCursor = listCursor(cached);
        Object.assign(state, mergePage([], messages, cached, 1, state.pageSize));
        renderMessages();
        updateLoadMore();
        silent = true;
      }
    }
    if (!navigator.onLine) {
      if (cached || inPlace) return;
      throw new Error('网络离线，暂无可用缓存。');
    }
    const first = fast
      ? await mailboxCache.refresh(accountId, folder, state.pageSize, listController.signal)
      : await api.listMessages(accountId, {
          folder, page, pageSize: state.pageSize, signal: listController.signal, cursor, oldest: prefs.oldest,
          search, unreadOnly, flaggedOnly,
        });
    if (requestId !== messagesRequestId || accountId !== state.currentAccountId || folder !== state.currentFolder) {
      return;
    }
    const signal = listController.signal;
    const merged = live && !reconcile && fast && mergeInboxHead(first, state);
    const refreshRange = (inPlace && (state.page > 1 || state.messages.length > state.pageSize)) || (live && state.messages.length > 0);
    const data = merged || (refreshRange
      ? await refreshLoadedPages(first, state.messages, state.listCursor, (number, headerPage) => {
          signal.throwIfAborted();
          return api.listMessages(accountId, {
            folder, page: number, pageSize: state.pageSize, signal, headerPage, search, unreadOnly, flaggedOnly, oldest: prefs.oldest,
          });
        }, prefs.oldest)
      : first);
    if (requestId !== messagesRequestId || accountId !== state.currentAccountId) return;
    lastSync.set(accountId, Date.now());
    // 首屏完成后紧接着的窗口聚焦事件无需再次刷新整页。
    if (!append && !search && !unreadOnly && !flaggedOnly) lastAutoRefreshAt = Date.now();
    retryAfter.delete(accountId);
    if (folder.toUpperCase() === 'INBOX' && !search && !unreadOnly && !flaggedOnly) verifiedAt.set(accountId, Date.now());
    // 静默刷新发出后若发生了标志位修改，丢弃这份旧快照。
    if (flagVersion !== flagMutationVersion) {
      if (live && liveController) queueInboxChange({ id: accountId, reconcile: true });
      if (silent) return;
      // 加载期间本地状态已变，旧页可能包含已被移动的邮件。
      return loadMessages({ page: append ? state.nextPage : page, append });
    }
    const received = Array.isArray(data?.messages) ? data.messages : [];
    // 筛选结果即代表状态：修正服务器短时不一致的标志位，避免“只看未读”里出现已读行。
    if (unreadOnly) {
      for (const message of received) message.seen = false;
    }
    if (flaggedOnly) {
      for (const message of received) message.flagged = true;
    }
    const pending = flagQueues.get(JSON.stringify([accountId, folder, data.validity]));
    if (pending) for (const row of received) {
      for (const field of ['seen', 'flagged']) {
        const entry = pending.fields.get(field + ':' + row.uid);
        if (entry) row[field] = entry.desired;
      }
    }
    const oldValidity = state.listCursor?.validity || previous?.validity;
    if (oldValidity && data.validity && oldValidity !== data.validity) {
      state.activeUid = null;
      forgetViews(accountId);
      clearImages(accountId);
      readerCache.clear(accountId);
      els.messageList.replaceChildren();
      clearSelection();
      closeReader();
    }
    if (fast && first.validity && first.messages.some(row => !row.previewLoaded)) {
      schedulePreviews(accountId, folder, first, requestId, signal);
    }
    state.listCursor = listCursor(data);
    // 增量同步会复用未变的邮件对象，跳过整页序列化及重复写入最近联系人。
    if (silent && state.total === data.total && state.hasMore === data.hasMore &&
        received.length === state.messages.length && received.every((row, i) => row === state.messages[i])) return;
    if (live && !prefs.oldest && oldValidity && oldValidity === data.validity && els.messageList.scrollTop > 1) {
      const highest = state.messages.reduce((max, row) => Math.max(max, row.uid), 0);
      const count = received.filter(row => row.uid > highest).length;
      if (count) updateNewMailButton(unseenInsertions + count);
    } else if (!append && !silent) updateNewMailButton();
    // 完整核对覆盖了先前可见的 UID 范围，才可判定当前邮件已被其他客户端移走。
    if (live && reconcile && !search && !unreadOnly && !flaggedOnly && state.selectedUid != null &&
        state.messages.some(row => row.uid === state.selectedUid) &&
        !received.some(row => row.uid === state.selectedUid)) closeReader();
    const rows = append ? state.messages : [];
    Object.assign(state, mergePage(rows, received, data, page, state.pageSize));
    if (live && state.currentMessage) {
      const selected = received.find(row => row.uid === state.currentMessage.uid);
      if (selected) {
        state.currentMessage.seen = !!selected.seen;
        state.currentMessage.flagged = !!selected.flagged;
        updateReaderSeenButton(selected.seen);
        updateReaderStarButton(selected.flagged);
      }
    }
    rememberMessageContacts(accountId, received);
    if (silent && state.checkedUids.size) {
      const visibleUids = new Set(state.messages.map((message) => message.uid));
      state.checkedUids = new Set([...state.checkedUids].filter((uid) => visibleUids.has(uid)));
    }
    renderMessages({ appendFrom: append ? rows.length : undefined, keepPosition: silent });
    if (fast && !live && !state.selectedUid && folder.toUpperCase() === 'INBOX') planPrefetch(state.messages.slice(0, 3));
    if (!append && !silent) els.messageList.scrollTop = 0;
    if (!silent && !append && readerAtStart === messageRequestId && state.selectedUid != null &&
        !state.messages.some(item => item.uid === state.selectedUid)) {
      closeReader();
    }
  } catch (error) {
    if (requestId !== messagesRequestId || accountId !== state.currentAccountId) return;
    if (error.status === 409 && (append || inPlace)) {
      mailboxCache.invalidate(accountId);
      invalidateMailbox();
      toast('文件夹已重建，正在重新加载邮件。');
      return loadMessages({ page: 1 });
    }
    if (cached || inPlace) {
      toast(`刷新失败，已保留当前邮件：${error.message}`, 'error', {
        actionLabel: '重试', duration: 9000,
        onAction: () => {
          if (requestId !== messagesRequestId || accountId !== state.currentAccountId ||
              folder !== state.currentFolder || state.loadingMessages) return;
          return loadMessages({ restore: true });
        },
      });
      return;
    }
    if (silent) return;
    if (append) {
      if (prefs.diskCache && localCacheAvailable && cursor && !search && !unreadOnly && !flaggedOnly && !prefs.oldest) {
        const local = await api.localMail({ id: accountId, folder, count: state.pageSize, before: cursor.beforeUid }, listController.signal).catch(() => null);
        if (requestId !== messagesRequestId) return;
        const rows = local?.list?.messages;
        if (local?.list?.validity === cursor.validity && rows.some(row => row.uid === cursor.beforeUid)) {
          const extra = rows.filter(row => row.uid < cursor.beforeUid).slice(0, state.pageSize);
          if (extra.length) {
            const before = state.messages.length;
            Object.assign(state, mergePage(state.messages, extra, local.list, page, state.pageSize));
            state.listCursor = { validity: cursor.validity, beforeUid: Math.min(...extra.map(row => row.uid)) };
            renderMessages({ appendFrom: before });
            return;
          }
        }
      }
      state.pageError = error.message;
      return;
    }
    state.messages = [];
    state.hasMore = false;
    state.total = 0;
    resetMessageWindow(els.messageList);
    els.messageList.replaceChildren();
    els.listEmpty.hidden = true;
    els.listMeta.textContent = '';
    showListError(error.message, 'retry-load');
    els.loadMore.hidden = true;
  } finally {
    if (requestId === messagesRequestId) {
      state.loadingMessages = false;
      els.messageList.removeAttribute('aria-busy');
      updateLoadMore();
      updateSelectAllState();
    }
  }
}

// 首屏渲染后再补摘要，只更新对应行，用户切换或开始读信时让出连接。
function schedulePreviews(id, folder, data, requestId, signal) {
  setTimeout(async () => {
    if (!prefs.snippets || signal.aborted || requestId !== messagesRequestId || document.hidden) return;
    if (readerPending) {
      schedulePreviews(id, folder, data, requestId, signal);
      return;
    }
    const prioritySignal = lowPriority.signal;
    const missing = data.messages.filter(row => !row.previewLoaded);
    // 轻量重连后按小批补摘要，避免立即重发刚断开的整页正文请求。
    const pending = data.recovered ? missing.slice(0, 5) : missing;
    if (!pending.length) return;
    try {
      const result = await api.listMessages(id, {
        folder, page: 1, pageSize: data.pageSize, signal: AbortSignal.any?.([signal, prioritySignal]) ?? signal,
        sync: { validity: data.validity, previews: pending.map(row => row.uid) },
      });
      if (signal.aborted || requestId !== messagesRequestId) return;
      for (const { uid, snippet, hasAttachments } of result.previews) {
        const row = data.messages.find(item => item.uid === uid);
        if (!row) continue;
        row.previewLoaded = true;
        row.snippet = snippet;
        const visible = state.messages.find(item => item.uid === uid);
        if (!visible) continue;
        visible.previewLoaded = true;
        visible.snippet = snippet;
        const item = els.messageList.querySelector(`li[data-uid="${uid}"]`);
        if (typeof hasAttachments === 'boolean') {
          row.hasAttachments = visible.hasAttachments = hasAttachments;
          if (item) syncAttachmentMark(item, visible);
        }
        const line = item?.querySelector('.message-line2');
        if (line && snippet && !line.querySelector('.message-snippet')) appendSnippet(line, snippet);
      }
      if (missing.length > pending.length) {
        schedulePreviews(id, folder, { ...data, messages: missing.slice(pending.length) }, requestId, signal);
      }
    } catch {
      if (prioritySignal.aborted && !signal.aborted) schedulePreviews(id, folder, data, requestId, signal);
    }
  }, 200);
}

function appendSnippet(line, text) {
  line.classList.add('has-snippet');
  const snippet = document.createElement('span');
  snippet.className = 'message-snippet';
  fillHighlightedText(snippet, text, state.search);
  line.append(snippet);
}

function listCursor(data) {
  return data.validity && data.nextBeforeUid
    ? { validity: data.validity, beforeUid: data.nextBeforeUid } : null;
}

// 滚动预取和键盘翻页可以同时到达列表末尾，共享同一页的请求。
function loadMoreMessages() {
  if (pendingPage) return pendingPage;
  if (state.loadingMessages || !state.hasMore || !state.currentAccountId) return;
  const request = loadMessages({ page: state.nextPage, append: true }).finally(() => {
    if (pendingPage === request) pendingPage = null;
  });
  pendingPage = request;
  return request;
}

let loadMoreFrame = null;

/** 滚动接近底部时自动加载下一页；同时保留「加载更多」按钮作为兜底。 */
function scheduleAutoLoadMore() {
  if (!prefs.more) return;
  if (loadMoreFrame !== null) return;
  loadMoreFrame = requestAnimationFrame(() => {
    loadMoreFrame = null;
    if (!prefs.more || state.loadingMessages || !state.hasMore || state.pageError) return;
    const list = els.messageList;
    if (!list) return;
    if (list.scrollHeight - list.scrollTop - list.clientHeight > 160) return;
    loadMoreMessages();
  });
}

function renderListSkeleton() {
  resetMessageWindow(els.messageList);
  els.listStatus.hidden = true;
  els.listEmpty.hidden = true;
  els.loadMore.hidden = true;
  els.listMeta.textContent = state.search ? '正在搜索…' : '加载中…';
  const fragment = document.createDocumentFragment();
  const count = Math.max(5, Math.ceil(els.listPane.clientHeight / 77));
  for (let index = 0; index < count; index += 1) {
    const item = document.createElement('li');
    item.className = 'skeleton-item';
    item.setAttribute('aria-hidden', 'true');
    for (const width of ['w-30', 'w-80', 'w-55']) {
      const line = document.createElement('span');
      line.className = `skeleton-line ${width}`;
      item.append(line);
    }
    fragment.append(item);
  }
  els.messageList.replaceChildren(fragment);
}

function renderMessages({ appendFrom, keepPosition = false } = {}) {
  els.listStatus.hidden = true;
  els.listEmpty.hidden = true;

  if (state.messages.length === 0) {
    state.activeUid = null;
    resetMessageWindow(els.messageList);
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
    const description = prefs.language === 'en'
      ? hasSearch ? 'No results for “' + state.search + '”.' : filterLabel ? 'Try clearing the filters.' : 'There are no messages here.'
      : message;
    showListEmpty(description, action, ui(emptyTitle));
    updateListMeta();
    updateBatchBar();
    return;
  }

  const outgoing = isOutgoingFolder(state.currentFolder);
  reconcileMessages(els.messageList, state.messages, {
    appendFrom, keepPosition,
    create: message => createMessageRow(message, outgoing),
    sync(item, message) {
      const checked = state.checkedUids.has(message.uid);
      if (item.classList.contains('is-checked') !== checked) {
        item.classList.toggle('is-checked', checked);
        item.querySelector('.message-check').checked = checked;
      }
      if (item.classList.contains('is-unread') !== !message.seen ||
          item.classList.contains('is-flagged') !== Boolean(message.flagged)) {
        updateMessageDom(message, item);
      }
      syncAttachmentMark(item, message);
      const time = item.querySelector('.message-time');
      const label = formatListTime(message.date);
      if (time.textContent !== label) time.textContent = label;
    },
  });
  if (state.activeUid != null && !state.messages.some(message => message.uid === state.activeUid)) {
    state.activeUid = null;
  }
  updateBatchBar();
  updateListMeta();
}

function createAttachmentMark() {
  const mark = document.createElement('span');
  mark.className = 'message-attachment';
  mark.title = '含附件';
  mark.setAttribute('aria-hidden', 'true');
  mark.append(createPaperclipIcon());
  return mark;
}

function syncAttachmentMark(item, message) {
  const mark = item.querySelector('.message-attachment');
  if (Boolean(mark) === Boolean(message.hasAttachments)) return;
  if (mark) mark.remove();
  else item.querySelector('.message-marks').prepend(createAttachmentMark());
  updateMessageDom(message, item);
}

function createMessageRow(message, outgoing) {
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
  // 用 label 包住复选框，扩大勾选可点区域。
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
  subject.title = displaySubject(message.subject);
  fillHighlightedText(subject, subject.title, state.search);
  const line = document.createElement('span');
  line.className = 'message-line2';
  line.append(subject);
  if (message.snippet) appendSnippet(line, message.snippet);
  main.append(top, line);

  const marks = document.createElement('span');
  marks.className = 'message-marks';
  if (message.hasAttachments) marks.append(createAttachmentMark());
  const flag = document.createElement('span');
  flag.className = 'message-flag';
  const star = createSvgIcon(ACTION_ICON_PATHS.star, 14);
  star.setAttribute('fill', 'currentColor');
  flag.append(star);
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
  item.classList.toggle('is-active', state.activeUid === message.uid);
  return item;
}

/** Shift 勾选以最后一次点击为起点，按当前显示顺序处理，超限时撤回整次选择。 */
function toggleCheckedMessage(target, extend) {
  const uid = Number(target.dataset.uid);
  const checked = target.checked;
  const anchor = extend && state.checkAnchor != null
    ? state.messages.findIndex(message => message.uid === state.checkAnchor) : -1;
  const end = state.messages.findIndex(message => message.uid === uid);
  if (end < 0) return;
  const range = anchor < 0 ? [state.messages[end]]
    : state.messages.slice(Math.min(anchor, end), Math.max(anchor, end) + 1);
  const next = new Set(state.checkedUids);
  for (const message of range) {
    if (checked) next.add(message.uid);
    else next.delete(message.uid);
  }
  if (next.size > MAX_BATCH_UIDS) {
    target.checked = state.checkedUids.has(uid);
    toast(`一次最多选择 ${MAX_BATCH_UIDS} 封邮件，请缩小范围。`);
    return;
  }
  state.checkedUids = next;
  state.checkAnchor = next.size ? uid : null;
  if (range.length > 1) syncCheckedRows();
  else target.closest('li')?.classList.toggle('is-checked', checked);
  updateBatchBar();
}

async function selectAllLoaded() {
  const messages = state.messages;
  if (!messages.length || state.loadingMessages) {
    updateSelectAllState();
    return;
  }
  if (messages.length > MAX_BATCH_UIDS) {
    updateSelectAllState();
    const confirmed = await confirmDialog({
      title: '选择邮件范围',
      message: `已加载 ${messages.length} 封邮件，一次最多操作 ${MAX_BATCH_UIDS} 封。是否将选择范围改为列表前 ${MAX_BATCH_UIDS} 封？`,
      confirmText: `选择前 ${MAX_BATCH_UIDS} 封`,
    });
    if (!confirmed || state.messages !== messages) return;
  }
  state.checkAnchor = null;
  state.checkedUids = new Set(messages.slice(0, MAX_BATCH_UIDS).map(message => message.uid));
  syncCheckedRows();
  updateBatchBar();
}

/** 清空当前勾选。 */
function clearSelection() {
  if (state.checkedUids.size === 0) return;
  state.checkAnchor = null;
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
  if (!count) state.checkAnchor = null;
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
  // 选择数量变化时保留现有菜单及其键盘焦点。
  const options = els.batchMove.options;
  if (options.length === destinations.length + 1 && destinations.every((folder, index) =>
    options[index + 1].value === folder.path && options[index + 1].text === folderDisplayName(folder))) return;
  const previous = els.batchMove.value;
  els.batchMove.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = ui('移动到…');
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
  els.messageList.querySelector('.message-row.is-active')?.classList.remove('is-active');
  if (state.activeUid == null) return;
  els.messageList.querySelector(`li[data-uid="${state.activeUid}"]`)?.classList.add('is-active');
}

async function moveActiveMessage(direction) {
  if (state.messages.length === 0 || els.messageList.querySelector('.skeleton-item')) return;
  const anchor = state.activeUid ?? state.selectedUid;
  const currentIndex = anchor ? state.messages.findIndex((message) => message.uid === anchor) : -1;
  if (direction > 0 && currentIndex === state.messages.length - 1 && state.hasMore) {
    const focus = document.activeElement;
    const request = loadMoreMessages();
    if (!request) return;
    await request;
    if (state.activeUid !== anchor || state.selectedUid != null || document.activeElement !== focus ||
        state.messages[currentIndex]?.uid !== anchor || !state.messages[currentIndex + 1]) return;
  }
  let nextIndex;
  if (currentIndex === -1) {
    nextIndex = direction > 0 ? 0 : state.messages.length - 1;
  } else {
    nextIndex = Math.max(0, Math.min(state.messages.length - 1, currentIndex + direction));
  }
  revealMessage(els.messageList, nextIndex);
  state.activeUid = state.messages[nextIndex].uid;
  updateActiveInList();
  const item = els.messageList.querySelector(`li[data-uid="${state.activeUid}"] .message-item`);
  item?.focus({ preventScroll: true });
  item?.scrollIntoView({ block: 'nearest' });
}

/** 阅读中切换上/下一封邮件；到达顶部时提示，底部会自动加载下一页。 */
async function navigateMessage(direction, { keyboard = false } = {}) {
  const anchor = state.currentMessage?.uid ?? state.selectedUid;
  if (!anchor) return;
  let index = state.messages.findIndex((message) => message.uid === anchor);
  if (index === -1) return;
  let target = state.messages[index + direction];
  if (!target && direction > 0 && state.hasMore) {
    const request = messageRequestId;
    const pending = loadMoreMessages();
    if (!pending) return;
    await pending;
    if (request !== messageRequestId) return;
    index = state.messages.findIndex((message) => message.uid === anchor);
    if (index === -1) return;
    target = state.messages[index + 1];
    if (!target && state.hasMore) return;
  }
  if (!target) {
    toast(direction > 0 ? '没有更早的邮件了' : '没有更新的邮件了');
    return;
  }
  if (els.messageList.contains(document.activeElement)) document.activeElement.blur();
  revealMessage(els.messageList, index + direction);
  openMessage(target.uid, { keyboard });
  const item = els.messageList.querySelector(`li[data-uid="${target.uid}"] .message-item`);
  if (item) item.scrollIntoView({ block: 'nearest' });
}

function applyMessageState(button, message) {
  button.classList.toggle('is-unread', !message.seen);
  button.classList.toggle('is-flagged', Boolean(message.flagged));
  button.setAttribute('aria-current', String(message.uid === state.selectedUid));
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

function updateMessageDom(message, item = els.messageList.querySelector(`li[data-uid="${message.uid}"]`)) {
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
  els.listMeta.textContent = prefs.language === 'en' ? String(state.total) : `${state.total} 封${filterSuffix()}`;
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
  els.loadMore.classList.toggle('has-error', Boolean(state.pageError));
  els.loadMoreStatus.textContent = state.pageError || (prefs.language === 'en' ? `${state.messages.length} / ${state.total}` : `已显示 ${state.messages.length} / 共 ${state.total} 封`);
  els.loadMoreStatus.title = state.pageError;
  els.loadMoreBtn.disabled = state.loadingMessages;
  els.loadMoreBtn.textContent = ui(state.loadingMessages ? '加载中…' : state.pageError ? '重试加载' : '加载更多');
}

/** 本地移除已删除/已移动的邮件，保留已加载的多页列表与滚动位置。 */
function removeMessagesFromList(uids) {
  flagMutationVersion++;
  const affected = new Set(uids);
  const before = state.messages.length;
  state.messages = state.messages.filter((message) => !affected.has(message.uid));
  const removed = before - state.messages.length;
  if (removed === 0) {
    if (!state.search && !state.unreadOnly && !state.flaggedOnly) void loadMessages();
    return;
  }
  state.total = Math.max(0, state.total - removed);
  // 有游标时沿用原边界。旧服务仅返回页码时重取未满的最后一页。
  if (state.hasMore && !state.listCursor) state.nextPage = resumePage(state.messages.length, state.pageSize);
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
function restoreMessagesIntoList(accountId, folder, entries) {
  if (state.currentAccountId !== accountId) return false;
  if (state.currentFolder === folder && (state.search || state.unreadOnly || state.flaggedOnly || entries.some(e => e.index < 0))) {
    void loadMessages();
    return false;
  }
  const existing = new Set(state.messages.map(item => item.uid));
  entries = entries.filter(entry => !existing.has(entry.message.uid));
  if (state.currentFolder !== folder || entries.length === 0) return false;
  const ordered = [...entries].sort((a, b) => a.index - b.index);
  for (const { index, message } of ordered) {
    state.messages.splice(Math.min(Math.max(index, 0), state.messages.length), 0, message);
  }
  flagMutationVersion++;
  state.total += ordered.length;
  if (state.hasMore && !state.listCursor) state.nextPage = resumePage(state.messages.length, state.pageSize);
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
  const movedBack = await mutateMailbox(api.batchMoveMessages, accountId, {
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
  restoreMessagesIntoList(accountId, to, restored);
  return restored.length;
}

function resetList() {
  resetMessageWindow(els.messageList);
  updateNewMailButton();
  state.listCursor = null;
  state.pageError = '';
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
  title.textContent = action === 'retry-load' ? '邮件加载失败' : '账户加载失败';
  const detail = document.createElement('span');
  detail.className = 'state-desc';
  detail.textContent = message;
  box.setAttribute('role', 'status');
  box.append(title, detail);
  if (action) {
    box.append(makeButton('重试', 'btn small', { action, ariaLabel: '重试加载' }));
  }
  els.listStatus.replaceChildren(box);
}

function applySearch(value, { filtersChanged = false } = {}) {
  clearTimeout(searchTimer);
  const term = value.trim();
  if (!filtersChanged && term === state.search) return;
  state.search = term;
  if (!state.currentAccountId) return;
  // 切换条件立即清空旧的快捷键目标和勾选，回到无筛选首页时优先显示内存缓存。
  resetList();
  clearSelection();
  state.activeUid = null;
  const restore = !term && !state.unreadOnly && !state.flaggedOnly;
  if (restore && state.selectedUid != null) closeReader();
  return loadMessages({ page: 1, restore });
}

function clearSearch() {
  if (!els.searchInput.value && !state.search) return;
  els.searchInput.value = '';
  els.searchClear.hidden = true;
  els.searchInput.focus();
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
  await applySearch(els.searchInput.value, { filtersChanged: true });
}

async function toggleFlaggedOnly() {
  state.flaggedOnly = !state.flaggedOnly;
  updateFilterToggles();
  await applySearch(els.searchInput.value, { filtersChanged: true });
}

/* ---------------- 阅读邮件 ---------------- */

function openMessage(uid, { keyboard = false, preview = null, force = false, remote = prefs.remote, restoring = false } = {}) {
  const accountId = state.currentAccountId;
  const folder = state.currentFolder;
  if (!accountId || !Number.isFinite(uid)) return;
  if (isNarrow()) els.app.classList.add('show-reader');
  // 重复点击同一封信保留滚动位置、图片与选中的正文。
  if (!force && state.selectedUid === uid && (state.currentMessage || readerPending)) return;
  clearTimeout(seenTimer);
  rememberPosition();

  clearTimeout(navigationTimer);
  navigationTimer = null;
  stopPrefetch();
  readerController?.abort();
  readerController = new AbortController();
  const requestId = ++messageRequestId;
  state.selectedUid = uid;
  state.activeUid = uid;
  updateSelectionInList();
  updateActiveInList();
  const options = { folder, uid, signal: readerController.signal, allowRemoteImages: remote, peek: true };
  const row = state.messages.find(item => item.uid === uid);
  const summary = row || preview;
  options.force = force;
  options.validity = row ? state.listCursor?.validity : undefined;
  options.compact = summary?.size > 0 && summary.size <= 131072 && !summary.hasAttachments;
  const started = performance.now();
  const cached = readerCache.getCached(accountId, options, summary);
  if (!cached) renderReaderLoading(summary);

  async function load() {
    navigationTimer = null;
    if (!restoring && !force && row && !row.seen && prefs.seenDelay === 0 && navigator.onLine) {
      void writeFlags([uid], 'seen', true);
    }
    try {
      const message = cached || await readerCache.read(accountId, options, summary);
      if (requestId !== messageRequestId || accountId !== state.currentAccountId ||
          folder !== state.currentFolder || state.selectedUid !== uid) return;
      rememberMessageParticipants(accountId, message);
      const listed = state.messages.find(item => item.uid === uid);
      // A delayed PEEK response must never overwrite a newer user action.
      if (listed || row) {
        message.seen = !!(listed || row).seen;
        message.flagged = !!(listed || row).flagged;
      }
      message.validity = options.validity;
      message.allowRemoteImages = !!remote;
      renderReader(message);
      if (!restoring) {
        const source = cached ? 'memory' : message.fromCache ? 'disk' : 'network';
        recordRead(accountId, performance.now() - started, source);
      }
      if (!restoring && !force && !row && !message.seen && prefs.seenDelay === 0 && navigator.onLine) {
        void toggleSeen();
      } else if (!restoring) scheduleSeen();
      const index = state.messages.findIndex(item => item.uid === uid);
      if (index >= 0) planPrefetch([state.messages[index + 1], state.messages[index - 1]]);
    } catch (error) {
      if (requestId !== messageRequestId || state.selectedUid !== uid) return;
      renderReaderError(error.message, summary);
    }
  }

  // 连续按键只对停留的那一封发起读信和已读请求。
  if (keyboard) {
    navigationTimer = setTimeout(load, 110);
    return;
  }
  return load();
}

function updateSelectionInList() {
  const previous = els.messageList.querySelector('.message-row.is-open');
  const next = state.selectedUid == null ? null :
    els.messageList.querySelector(`li[data-uid="${state.selectedUid}"]`);
  if (previous === next) return;
  previous?.classList.remove('is-open');
  previous?.querySelector('.message-item').setAttribute('aria-current', 'false');
  next?.classList.add('is-open');
  next?.querySelector('.message-item').setAttribute('aria-current', 'true');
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

// A mailbox serializes its writes. Each field keeps its last confirmed value
// so that two failed toggles never roll back to an unconfirmed intermediate state.
const flagQueues = new Map();
function paintFlags(uids, field, values, allUnread) {
  const folder = state.folders.find(f => f.path === state.currentFolder);
  let delta = 0;
  for (const row of state.messages) {
    if (!uids.has(row.uid)) continue;
    const value = values.get(row.uid);
    if (field === 'seen' && !!row.seen !== value) delta += value ? -1 : 1;
    row[field] = value;
    updateMessageDom(row);
  }
  if (state.checkedUids.size && field === 'flagged') updateBatchBar();
  const current = state.currentMessage;
  if (current && uids.has(current.uid)) {
    if (field === 'seen' && !state.messages.some(row => row.uid === current.uid) &&
        !!current.seen !== values.get(current.uid)) delta += values.get(current.uid) ? -1 : 1;
    current[field] = values.get(current.uid);
    if (field === 'seen') updateReaderSeenButton(current.seen);
    else updateReaderStarButton(current.flagged);
  }
  if (folder && field === 'seen' && (delta || allUnread != null)) {
    if (allUnread != null) folder.unread = allUnread;
    else if (Number.isFinite(folder.unread)) folder.unread = Math.max(0, folder.unread + delta);
    renderFolders();
    lastInboxUnread = inboxUnreadCount();
    updateDocumentTitle();
    trackInboxUnread(state.currentAccountId, lastInboxUnread, { notify: false });
  }
}

function writeFlags(ids, field, value, { batch = false, all = false } = {}) {
  const id = state.currentAccountId, folder = state.currentFolder;
  const validity = state.listCursor?.validity || state.currentMessage?.validity;
  const key = JSON.stringify([id, folder, validity]);
  const queue = flagQueues.get(key) || { tail: Promise.resolve(), fields: new Map() };
  flagQueues.set(key, queue);
  const uids = new Set(ids);
  const rows = new Map(state.messages.map(row => [row.uid, row]));
  const entries = new Map();
  const offList = ids.some(uid => !rows.has(uid));
  const originalCount = state.folders.find(f => f.path === folder)?.unread;
  for (const uid of uids) {
    const row = rows.get(uid) || (state.currentMessage?.uid === uid && state.currentMessage);
    const slot = field + ':' + uid;
    const entry = queue.fields.get(slot) || { confirmed: !!row?.[field], pending: 0 };
    entry.pending++;
    entry.desired = value;
    entries.set(uid, entry);
    queue.fields.set(slot, entry);
  }
  if (field === 'seen' && uids.has(state.selectedUid)) {
    clearTimeout(seenTimer);
    waitingToRead = null;
  }
  beginFlagMutation();
  paintFlags(uids, field, new Map(ids.map(uid => [uid, value])), all ? 0 : undefined);
  mailboxCache.updateFlags(id, folder, all ? null : ids, { [field]: value });
  const run = async () => {
    let failure, result;
    try {
      result = all ? await api.markFolderRead(id, folder, validity)
        : await (batch ? api.batchSetFlags : api.setFlags)(id, {
          folder, validity, ...(batch ? { uids: ids } : { uid: ids[0] }), [field]: value,
        });
    } catch (error) { failure = error; }
    const final = new Map();
    for (const [uid, entry] of entries) {
      if (!failure) entry.confirmed = !batch && !all && typeof result?.[field] === 'boolean' ? result[field] : value;
      if (--entry.pending === 0) {
        final.set(uid, entry.confirmed);
        queue.fields.delete(field + ':' + uid);
      }
    }
    const active = id === state.currentAccountId && folder === state.currentFolder &&
      (!validity || !state.listCursor || validity === state.listCursor.validity);
    if (failure || !active) {
      if (!active && failure && field === 'seen' && folder.toUpperCase() === 'INBOX' && liveController) {
        queueInboxChange({ id, reconcile: true });
      }
      mailboxCache.invalidate(id);
      forgetViews(id);
    } else {
      for (const flag of [true, false]) {
        const changed = [...final.keys()].filter(uid => final.get(uid) === flag);
        if (changed.length) mailboxCache.updateFlags(id, folder, changed, { [field]: flag });
      }
    }
    if (active) {
      paintFlags(new Set(final.keys()), field, final, all && failure ? originalCount : undefined);
      pruneFilteredMessages([...final.keys()]);
      if (offList || all || (failure && batch)) queue.refreshFolders = true;
      if (all && !failure && state.unreadOnly && !state.loadingMessages) queue.refreshUnreadList = true;
      if (failure) toast('同步失败：' + failure.message, 'error');
    }
    return !failure;
  };
  const task = queue.tail.then(run, run).finally(() => {
    endFlagMutation();
    if (queue.tail === task) {
      flagQueues.delete(key);
      if (queue.refreshUnreadList && id === state.currentAccountId && folder === state.currentFolder && state.unreadOnly) void loadMessages({ silent: true });
      if (queue.refreshFolders && id === state.currentAccountId) void loadFolders({ silent: true, notify: false });
    }
  });
  queue.tail = task;
  return task;
}

function createReaderToolbar(message, { pending = false } = {}) {
  const toolbar = document.createElement('div');
  toolbar.className = 'reader-toolbar';

  const back = makeButton('返回列表', 'btn ghost back-btn', {
    action: 'back-to-list',
    ariaLabel: '返回邮件列表',
  });

  back.prepend(createSvgIcon(['M15 5l-7 7 7 7'], 15));
  const actions = document.createElement('div');
  actions.className = 'reader-actions';

  const replies = document.createElement('div');
  replies.className = 'reply-group';
  replies.setAttribute('role', 'group');
  replies.setAttribute('aria-label', '回复和转发');
  replies.append(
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
  );
  actions.append(
    replies,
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
      validity: message.validity,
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
    placeholder.textContent = ui('移动到…');
    moveSelect.append(placeholder);
    if (!pending) {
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
    }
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

  if (pending) {
    actions.classList.add('reader-actions-placeholder');
    actions.inert = true;
    actions.setAttribute('aria-hidden', 'true');
    for (const control of actions.querySelectorAll('button, select, a')) {
      control.removeAttribute('data-action');
      control.removeAttribute('href');
      control.disabled = true;
    }
  }
  toolbar.append(back, actions);
  return toolbar;
}

async function moveCurrentMessage(message, target, select) {
  const version = mailboxVersion;
  if (!state.currentAccountId || !message) return;
  const accountId = state.currentAccountId;
  const folder = message.folder || state.currentFolder;
  const snapshot = { ...message, folder };
  const index = state.messages.findIndex((item) => item.uid === message.uid);
  select.disabled = true;
  try {
    const result = await mutateMailbox(api.moveMessage, accountId, {
      folder,
      uid: message.uid,
      target,
    });
    if (version !== mailboxVersion) return;
    if (state.selectedUid === message.uid) closeReader();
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
              const restored = await mutateMailbox(api.moveMessage, accountId, {
                folder: target,
                uid: result.newUid,
                target: folder,
              });
              restoreMessagesIntoList(accountId, folder, [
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

function replaceReaderContent(...nodes) {
  for (const child of [...els.reader.children]) {
    if (!child.classList.contains('cached-mail')) child.remove();
  }
  els.reader.append(...nodes);
}

function renderReader(message) {
  cleanupMailBody();
  setReaderPending(false);
  state.currentMessage = message;
  const scrollHost = els.reader;

  const toolbar = createReaderToolbar(message);

  const article = createReaderArticle(message);
  const recipients = article.querySelector('.reader-recipients details');
  if (recipients && scrollHost.querySelector(`.reader-article[data-uid="${message.uid}"] details[open]`)) {
    recipients.open = true;
  }
  replaceReaderContent(toolbar, article);
  const offset = prefs.position && positions.get(positionKey(message));
  scrollHost.scrollTop = 0;
  if (offset) requestAnimationFrame(() => requestAnimationFrame(() => {
    if (state.currentMessage === message && !scrollHost.scrollTop) scrollHost.scrollTop = offset;
  }));

  const attachments = Array.isArray(message.attachments)
    ? message.attachments.filter((attachment) => !attachment.inline)
    : [];
  if (attachments.length > 0) {
    article.append(createAttachmentsSection(attachments, message, state));
  }

  const body = document.createElement('div');
  body.className = 'mail-body';
  if (!prefs.remote && message.blockedRemoteImages) {
    const once = makeButton('仅本次加载远程图片', 'btn small', { type: 'button' });
    once.onclick = () => openMessage(message.uid, { force: true, remote: true });
    article.append(once);
  }
  article.append(body);
  const html = typeof message.html === 'string' ? message.html.trim() : '';
  const text = typeof message.text === 'string' ? message.text : '';
  const footer = createReaderFooterActions();
  scrollHost.append(footer);

  if (html) {
    const dark = !prefs.darkMail ? false : prefs.theme === 'system' ? null : prefs.theme === 'dark';
    const images = prefs.remote && prefs.imageCache && prefs.bodyCache && message.validity
      ? messageImages(state.currentAccountId, [state.currentFolder, message.validity, message.uid, prefs.bodySize, dark], html)
      : undefined;
    const cached = images?.restore();
    if (cached) {
      // 保持沙箱挂载，只更新邮件头、附件以及工具栏。
      body.remove();
      cached.article.prepend(...article.children);
      article.remove();
      cached.article.before(toolbar);
      releaseMailBody = () => {
        if (!images.suspend(cached.article, cached.body, cached.release)) cached.release();
      };
    } else {
      const release = renderHtmlBody(body, html, text, {
        size: prefs.bodySize,
        dark,
        remote: message.allowRemoteImages ?? prefs.remote,
        lang: prefs.language,
      });
      releaseMailBody = () => {
        if (!images?.suspend(article, body, release)) release?.();
      };
    }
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

function cleanupMailBody() {
  releaseMailBody?.();
  releaseMailBody = null;
}

function createReaderArticle(message) {
  const article = document.createElement('article');
  article.className = 'reader-article';
  if (message) {
    article.dataset.uid = String(message.uid);
    const subject = document.createElement('h1');
    subject.className = 'reader-subject';
    subject.textContent = displaySubject(message.subject);
    article.append(subject, createReaderHead(message));
  }
  return article;
}

function setReaderPending(pending) {
  if (pending && !readerPending) {
    lowPriority.abort();
    lowPriority = new AbortController();
  }
  readerPending = pending;
  if (pending) els.reader.setAttribute('aria-busy', 'true');
  else els.reader.removeAttribute('aria-busy');
}

function renderReaderLoading(preview = null) {
  cleanupMailBody();
  state.currentMessage = null;
  setReaderPending(true);
  const toolbar = els.reader.querySelector('.reader-toolbar:has(.reader-actions-placeholder)') ||
    createReaderToolbar(preview || { uid: state.selectedUid }, { pending: true });
  const article = createReaderArticle(preview);
  if (preview?.snippet) {
    const summary = document.createElement('p');
    summary.className = 'reader-preview';
    summary.textContent = preview.snippet;
    article.append(summary);
  }
  const timer = setTimeout(() => {
    if (!article.isConnected || !readerPending) return;
    if (preview?.hasAttachments) article.append(createAttachmentSkeleton());
    article.append(createReaderSkeleton());
  }, 300);
  releaseMailBody = () => clearTimeout(timer);
  if (toolbar.isConnected) els.reader.querySelector('.reader-article').replaceWith(article);
  else replaceReaderContent(toolbar, article);
  els.reader.scrollTop = 0;
}

function createReaderSkeleton() {
  const box = document.createElement('div');
  box.className = 'reader-skeleton';
  box.setAttribute('role', 'status');
  box.setAttribute('aria-label', '正在加载邮件正文');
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

function renderReaderError(message, preview) {
  cleanupMailBody();
  state.currentMessage = null;
  setReaderPending(false);
  const article = createReaderArticle(preview);
  const box = document.createElement('div');
  box.className = 'reader-error';
  box.setAttribute('role', 'alert');
  const title = document.createElement('strong');
  title.textContent = '暂时无法打开邮件';
  const detail = document.createElement('p');
  detail.textContent = message;
  box.append(title, detail, makeButton('重新加载', 'btn small', {
    action: 'retry-open-message', ariaLabel: '重新打开邮件',
  }));
  article.append(box);
  replaceReaderContent(createReaderToolbar(preview || { uid: state.selectedUid }, { pending: true }), article);
  els.reader.scrollTop = 0;
}

function renderReaderPlaceholder() {
  const placeholder = document.createElement('div');
  placeholder.className = 'reader-placeholder';
  const icon = document.createElement('span');
  icon.className = 'placeholder-icon';
  icon.append(createSvgIcon(ACTION_ICON_PATHS.mail, 26));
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
    kbd.textContent = prefs.keys[key.toLowerCase()] || key;
    hints.append(kbd, document.createTextNode(` ${label}`));
  });
  hints.hidden = !prefs.singleKeys;
  placeholder.append(icon, text, hints);
  localize(placeholder);
  replaceReaderContent(placeholder);
}

function closeReader() {
  readerController?.abort();
  readerController = null;
  waitingToRead = null;
  clearTimeout(seenTimer);
  clearTimeout(navigationTimer);
  navigationTimer = null;
  setReaderPending(false);
  messageRequestId++;
  state.activeUid = null;
  updateActiveInList();
  state.currentMessage = null;
  state.selectedUid = null;
  els.app.classList.remove('show-reader');
  cleanupMailBody();
  renderReaderPlaceholder();
  updateSelectionInList();
}

function toggleStar() {
  const message = state.currentMessage;
  if (message) return writeFlags([message.uid], 'flagged', !message.flagged);
}

function toggleRowStar(uid) {
  const row = state.messages.find(item => item.uid === uid);
  if (row) return writeFlags([uid], 'flagged', !row.flagged);
}

function toggleRowSeen(uid) {
  const row = state.messages.find(item => item.uid === uid);
  if (row) return writeFlags([uid], 'seen', !row.seen);
}

function toggleSeen() {
  const message = state.currentMessage;
  if (message) return writeFlags([message.uid], 'seen', !message.seen);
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
  const version = mailboxVersion;
  const message = state.currentMessage;
  if (!message) return;
  const folder = message.folder || state.currentFolder;
  const permanent = isTrashFolder(folder);
  const accountId = state.currentAccountId;
  const snapshot = { ...message, folder };
  const index = state.messages.findIndex((item) => item.uid === message.uid);

  // 单封删除与批量删除保持一致，先确认再移入废件箱或永久删除。
  const confirmed = (!permanent && !prefs.confirmDelete) || await confirmDialog({
    title: permanent ? '永久删除邮件' : '删除邮件',
    message: permanent
      ? `确定要永久删除「${message.subject || '这封邮件'}」吗？此操作不可恢复。`
      : `确定将「${message.subject || '这封邮件'}」移入废件箱吗？`,
    confirmText: permanent ? '永久删除' : '删除',
    danger: true,
  });
  if (!confirmed || version !== mailboxVersion) return;

  if (waitingToRead === message) clearTimeout(seenTimer);
  try {
    const result = await mutateMailbox(api.deleteMessage, accountId, { folder, uid: message.uid, permanent });
    if (version !== mailboxVersion) return;
    const active = state.selectedUid === message.uid;
    const current = state.messages.findIndex(row => row.uid === message.uid);
    const neighbor = current >= 0 && state.messages[current + (prefs.afterDelete === 'next' ? 1 : -1)];
    if (active) closeReader();
    removeMessagesFromList([message.uid]);
    if (active && neighbor && prefs.afterDelete !== 'list') void openMessage(neighbor.uid);
    loadFolders();
    // 移入废件箱的邮件可在提示条上撤销，永久删除不提供撤销。
    const undoable = !permanent && result?.trash && result?.newUid;
    toast(
      permanent ? '邮件已永久删除' : '邮件已移入废件箱',
      'success',
      undoable
        ? {
            actionLabel: '撤销',
            duration: prefs.undo * 1000,
            onAction: async () => {
              const restored = await mutateMailbox(api.moveMessage, accountId, {
                folder: result.trash,
                uid: result.newUid,
                target: folder,
              });
              restoreMessagesIntoList(accountId, folder, [
                { index, message: { ...snapshot, uid: restored?.newUid ?? snapshot.uid, folder } },
              ]);
              await loadFolders();
              toast('已撤销删除', 'success');
            },
          }
        : undefined,
    );
  } catch (error) {
    if (waitingToRead === message && state.currentMessage === message) scheduleSeen();
    toast(`删除失败：${error.message}`, 'error');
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
  invalidateMailbox();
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

/* ---------------- 写信 / 添加账户弹窗 ---------------- */

function openCompose(options) {
  return openComposeModal(options, {
    isMac: IS_MAC,
    state,
    prefs,
    makeButton,
    createField,
    createInput,
    setFieldError,
    attachmentKind,
    showModal,
    closeModal,
    confirmDialog,
    toast,
    loadContacts,
    rememberContacts,
  });
}

function openAccountModal(presetProvider = '', account = null) {
  return openAccountDialog(presetProvider, account, {
    providers: PROVIDERS,
    providerOrder: ACCOUNT_PROVIDER_ORDER,
    state,
    makeButton,
    createField,
    createInput,
    createCheckbox,
    showModal,
    closeModal,
    toast,
    mailboxCache,
    readerCache,
    forgetViews,
    invalidateMailbox,
    loadAccounts,
  });
}

/* ---------------- 通用弹窗 / 提示 ---------------- */

function openPrintPreview(message) {
  openPrintPreviewModal(message, { prefs, makeButton, showModal, closeModal, toast });
}

function openShortcutsHelp() {
  openShortcutsHelpModal({ isMac: IS_MAC, prefs, shortcuts, makeButton, showModal, closeModal });
}

function openGmailGuide() {
  openGmailGuideModal({ makeButton, showModal, closeModal });
}

/* ---------------- 基础工具 ---------------- */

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
    const count = [message.to, message.cc].reduce((n, list) =>
      n + (Array.isArray(list) ? list.length : Number(Boolean(list))), 0);
    if (count > 2 || to.length + cc.length > 64) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = cc ? `收件人与抄送（${count}）` : `收件人（${count}）`;
      const addresses = document.createElement('div');
      addresses.className = 'recipient-addresses';
      addresses.textContent = parts.join('\n');
      details.append(summary, addresses);
      recipients.append(details);
    } else {
      recipients.textContent = parts.join('　·　');
    }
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

function isNarrow() {
  return prefs.pane === 'hidden' || window.matchMedia(NARROW_QUERY).matches;
}

function closeSidebar() {
  els.app.classList.remove('show-sidebar');
}

async function markAllRead() {
  const version = mailboxVersion;
  if (!state.currentAccountId) return;
  const folder = state.folders.find((item) => item.path === state.currentFolder);
  const folderName = folder?.name || state.currentFolder;
  const confirmed = await confirmDialog({
    title: '全部标为已读',
    message: `将「${folderName}」中的所有邮件标记为已读？`,
    confirmText: '标记已读',
  });
  if (!confirmed || version !== mailboxVersion) return;

  const button = els.markAllRead;
  button.disabled = true;
  const ids = new Set(state.messages.map(row => row.uid));
  if (state.currentMessage) ids.add(state.currentMessage.uid);
  try {
    if (await writeFlags([...ids], 'seen', true, { all: true }) && version === mailboxVersion) {
      toast('当前文件夹已全部标为已读', 'success');
    }
  } finally { button.disabled = false; }
}

function setBatchBusy(busy) {
  for (const control of els.batchBar.querySelectorAll('button, select')) {
    control.disabled = busy;
  }
}

async function batchFlags(field, value) {
  if (!state.currentAccountId || !state.checkedUids.size) return;
  const version = mailboxVersion;
  const ids = [...state.checkedUids];
  setBatchBusy(true);
  try {
    if (await writeFlags(ids, field, value, { batch: true }) && version === mailboxVersion) {
      if (field === 'seen') for (const uid of ids) state.checkedUids.delete(uid);
      const action = field === 'seen' ? (value ? '标为已读' : '标为未读') : (value ? '加星标' : '取消星标');
      toast(`已为 ${ids.length} 封邮件${action}`, 'success');
      renderMessages({ keepPosition: true });
    }
  } finally { setBatchBusy(false); }
}

function batchSetSeen(seen) { return batchFlags('seen', seen); }
function batchToggleStar() {
  return batchFlags('flagged', state.messages.some(row => state.checkedUids.has(row.uid) && !row.flagged));
}

async function batchDeleteMessages() {
  const version = mailboxVersion;
  if (!state.currentAccountId || state.checkedUids.size === 0) return;
  const accountId = state.currentAccountId;
  const folder = state.currentFolder;
  const uids = [...state.checkedUids];
  const permanent = isTrashFolder(folder);
  // 记录原位置与内容，撤销时按原位放回。
  const positions = collectCheckedPositions(folder);
  const confirmed = (!permanent && !prefs.confirmDelete) || await confirmDialog({
    title: permanent ? '永久删除邮件' : '删除邮件',
    message: permanent
      ? `确定永久删除已选的 ${uids.length} 封邮件吗？此操作不可恢复。`
      : `确定将已选的 ${uids.length} 封邮件移入废件箱吗？`,
    confirmText: permanent ? '永久删除' : '删除',
    danger: true,
  });
  if (!confirmed || version !== mailboxVersion) return;

  setBatchBusy(true);
  try {
    const result = await mutateMailbox(api.batchDeleteMessages, accountId, { folder, uids, permanent });
    if (version !== mailboxVersion) return;
    if (uids.includes(state.selectedUid)) closeReader();
    removeMessagesFromList(uids);
    await loadFolders();
    const undoable = !permanent && result?.trash && Array.isArray(result?.items);
    toast(
      permanent ? `已永久删除 ${uids.length} 封邮件` : `已将 ${uids.length} 封邮件移入废件箱`,
      'success',
      undoable
        ? {
            actionLabel: '撤销',
            duration: prefs.undo * 1000,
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
  const version = mailboxVersion;
  if (!state.currentAccountId || state.checkedUids.size === 0 || !target) return;
  const accountId = state.currentAccountId;
  const folder = state.currentFolder;
  const uids = [...state.checkedUids];
  const positions = collectCheckedPositions(folder);
  setBatchBusy(true);
  try {
    const result = await mutateMailbox(api.batchMoveMessages, accountId, {
      folder,
      uids,
      target,
    });
    if (version !== mailboxVersion) return;
    if (uids.includes(state.selectedUid)) closeReader();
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
  els.refreshBtn.disabled = true;
  els.refreshBtn.setAttribute('aria-busy', 'true');
  try {
    await Promise.all([loadMessages({ page: 1, restore: true }), loadFolders({ force: true })]);
  } finally {
    els.refreshBtn.disabled = false;
    els.refreshBtn.removeAttribute('aria-busy');
  }
}

function resetRefreshTimer() {
  clearInterval(autoRefreshTimer);
  if (prefs.refresh) autoRefreshTimer = setInterval(autoRefresh, prefs.refresh * 1000);
}

function updateDock() {
  const count = prefs.badge ? [...inboxUnreadSnapshot.values()].reduce((a,b) => a + b, 0) : 0;
  if (/Mac/.test(navigator.platform)) window.__TAURI_INTERNALS__?.invoke?.('set_unread_badge', { count })?.catch(() => {});
}

function scheduleSeen() {
  clearTimeout(seenTimer);
  const message = state.currentMessage;
  waitingToRead = message && !message.seen && prefs.seenDelay > 0 ? message : null;
  if (!waitingToRead || document.hidden || hasOpenModal()) return;
  seenTimer = setTimeout(() => {
    if (message === state.currentMessage && message.uid === state.selectedUid && !message.seen && !document.hidden) void toggleSeen();
  }, prefs.seenDelay * 1000);
}

function positionKey(message) {
  return JSON.stringify([state.currentAccountId, state.currentFolder, state.listCursor?.validity, message.uid]);
}
function rememberPosition() {
  if (!prefs.position || !state.currentMessage || state.selectedUid !== state.currentMessage.uid) return;
  positions.set(positionKey(state.currentMessage), els.reader.scrollTop);
  if (positions.size > 200) positions.delete(positions.keys().next().value);
}

function resetCaches() {
  clearImages();
  stopPrefetch();
  forgetViews();
  mailboxCache = createMailboxCache(api, Date.now, prefs.listCache * 60000);
  readerCache = createReaderCache(fetchReader, { ttl: prefs.bodyCache * 60000 });
}

function applySettings(patch) {
  const syncChanged = 'profiles' in patch && state.accounts.some(({ id }) =>
    (prefs.profiles[id]?.sync === false) !== (patch.profiles[id]?.sync === false));
  Object.assign(prefs, patch);
  updates?.changed();
  if (Object.keys(patch).every(k => k.startsWith('update') || ['lastAccount','lastFolders'].includes(k))) return;
  applyAppearance(prefs);
  if (('density' in patch || 'snippets' in patch) && els.messageList.classList.contains('windowed')) {
    renderMessages({ keepPosition: true });
  }
  if ('language' in patch) {
    localize(els.app);
    updateConnectionPill();
    if (state.currentMessage) els.reader.querySelector('.reader-toolbar')?.replaceWith(createReaderToolbar(state.currentMessage));
    if (state.currentAccountId) {
      if (!els.listEmpty.hidden) renderMessages();
      folderStructure = null;
      renderFolders();
      updateFolderTitle();
      updateListMeta();
      updateLoadMore();
      renderAccounts();
    }
  }
  if ('keys' in patch || 'singleKeys' in patch) {
    const hint = document.querySelector('.search-field kbd');
    hint.textContent = prefs.keys['/'] || '/';
    hint.hidden = !prefs.singleKeys;
    if (!state.selectedUid && els.reader.querySelector('.reader-placeholder')) renderReaderPlaceholder();
  }
  state.pageSize = prefs.pageSize;
  if ('pane' in patch) els.app.classList.toggle('show-reader', isNarrow() && state.selectedUid != null);
  if ('refresh' in patch) resetRefreshTimer();
  if (!prefs.prefetch || !prefs.refresh || !prefs.bodyCache || syncChanged) stopPrefetch();
  syncInboxStream();
  if ('profiles' in patch && state.accounts.length) { renderAccounts(); updateListAccount(); }
  if ('badge' in patch) updateDock();
  if (!prefs.position) positions.clear();
  const networkChanged = ['proxy','host','port','scope','proxyAccounts','ip','timeout','retries','fallbackProxy'].some(key => key in patch);
  if (networkChanged) {
    connectionResults.clear();
    retryAfter.clear();
  }
  if ('diskCache' in patch) stopPrefetch();
  if ('imageCache' in patch) clearImages();
  if (networkChanged || syncChanged || ['preload','concurrency','refresh','oldest'].some(key => key in patch)) cancelInboxPoll();
  if (networkChanged || ['listCache','bodyCache','pageSize','oldest','remote','seenDelay'].some(key => key in patch)) resetCaches();
  if (state.currentAccountId && ('pageSize' in patch || 'oldest' in patch)) {
    invalidateMailbox();
    void loadMessages();
  } else if (state.selectedUid != null && ('remote' in patch || ('seenDelay' in patch && !state.currentMessage))) {
    void openMessage(state.selectedUid, { force: true });
  } else if (state.currentMessage && 'seenDelay' in patch) {
    scheduleSeen();
  } else if (state.currentMessage && ['bodySize','theme','darkMail'].some(k => k in patch)) {
    rememberPosition();
    renderReader(state.currentMessage);
  }
  if ('snippets' in patch && prefs.snippets && state.currentAccountId && listController && state.listCursor?.validity) {
    schedulePreviews(state.currentAccountId, state.currentFolder,
      { messages: state.messages.slice(0,state.pageSize), pageSize: state.pageSize, validity: state.listCursor.validity },
      messagesRequestId, listController.signal);
  }
  if ('more' in patch) scheduleAutoLoadMore();
}

// 写入按用户修改顺序串行执行。失败时只回滚没有被后续操作覆盖的字段。
const pendingSettings = [];
function saveSettings(patch, extra = {}) {
  const before = Object.fromEntries(Object.keys(patch).map(k => [k, prefs[k]]));
  pendingSettings.push({ patch, before });
  applySettings(patch);
  saveQueue = saveQueue.then(async () => {
    try {
      await api.updatePreferences({ settings: patch, ...extra });
      return true;
    } catch {
      const rollback = {};
      for (const [k,v] of Object.entries(before)) {
        const next = pendingSettings.slice(1).find(x => k in x.patch);
        if (next) next.before[k] = v;
        else rollback[k] = v;
      }
      applySettings(rollback);
      toast('设置保存失败，请重试。','error');
      return false;
    } finally { pendingSettings.shift(); }
  });
  return saveQueue;
}

function showSettings() {
  if (document.querySelector('.modal-overlay')) return;
  const exit = () => closeModal(document.querySelector('.modal-overlay'));
  openSettings({
    p: prefs, updates, icon: createSvgIcon, toast, accounts: () => groupedAccounts().flatMap(g => g.accounts),
    show: showModal, close: closeModal, save: saveSettings, flush: () => saveQueue,
    edit(account) { exit(); openAccountModal(account?.provider || '', account); },
    remove(id) { exit(); void removeAccount(id); },
    reorder: persistAccountOrder, results: connectionResults,
    readStats,
    listening: id => listening.has(id),
    lastSync: id => lastSync.has(id) ? new Date(lastSync.get(id)).toLocaleString() : '—',
    notify: isNotifyEnabled, supported: notificationSupported, toggleNotify: toggleNotifications,
    help: openShortcutsHelp,
    async clearContacts() {
      try {
        await clearContacts();
        toast('已清除最近联系人','success');
      } catch { toast('无法清除最近联系人','error'); }
    },
    clearSearch() {
      for (const [key, view] of mailboxViews) if (view.list.search) mailboxViews.delete(key);
      clearSearch();
      toast('已清除本次搜索','success');
    },
    reconnect: () => reconnectMail(true),
    cacheSize() {
      const views = [...mailboxViews.values()].reduce((sum, view) => sum + view.size, 0);
      return '≈ ' + ((readerCache.bytes() + mailboxCache.bytes() + imageBytes() + views) / 1024).toFixed(1) + ' KB';
    },
    async clearCache(id) {
      if (id) {
        stopPrefetch();
        mailboxCache.invalidate(id);
        clearImages(id);
        readerCache.clear(id);
        forgetViews(id);
        for (const key of positions.keys()) if (JSON.parse(key)[0] === id) positions.delete(key);
      } else {
        resetCaches();
        positions.clear();
      }
      try {
        await api.clearLocalMail(id);
        toast('已清除邮件缓存','success');
      } catch (error) { toast(error.message, 'error'); }
    },
    async reset() {
      if (!await confirmDialog({title:'恢复默认设置？', message:'将重置偏好和账号排序，保留邮箱账户、授权信息和各账号签名。', confirmText:'恢复默认'})) return false;
      const ok = await saveSettings(structuredClone(defaults), {accountOrder: [], notifications: false});
      if (ok) { accountOrder = []; renderAccounts(); await initNotifications(false); toast('已恢复默认设置','success'); }
      return ok;
    },
  });
}
