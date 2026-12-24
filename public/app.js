import { createUpdates } from './updates.js';
import { ui, localize } from './interface-language.js';
import { defaults, shortcuts, quietNow } from './preferences.js';
import { openSettings, applyAppearance, installDividers } from './settings.js';
import { createAttachmentPicker } from './compose-attachments.js';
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
  formatSize,
  addressStrings,
  uniqueAddressStrings,
  prefixSubject,
  buildReplyQuote,
} from './mail-format.js';
import { removeAccountData } from './account-data.js';
import { createReaderCache } from './loading.js';
import { api, finishWrites, watchInboxes, attachmentUrl, initSession, rawMessageUrl } from './api.js';
import {
  applyContact,
  matchContacts,
  mergeContacts,
  parseContact,
  parseRecipientText,
  splitRecipientInput,
  validateRecipients,
} from './contacts.js';
import { clearImages, imageBytes, messageImages } from './image-cache.js';
import { renderHtmlBody, renderPlainTextBody } from './mail-body.js';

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

const GMAIL_LINKS = {
  security: 'https://myaccount.google.com/security',
  appPasswords: 'https://myaccount.google.com/apppasswords',
  imapSettings: 'https://mail.google.com/mail/u/0/#settings/fwdandpop',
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
let fieldCounter = 0;
let lastInboxUnread = null;
let lastAutoRefreshAt = 0;
let autoRefreshInFlight = false;
let autoRefreshTimer = null;
let foldersController = null;
let notifyEnabled = false;
const inboxUnreadSnapshot = new Map();
const accountRows = new Map();
const pendingInboxChecks = new WeakSet();
let accountOrder = [];
let draggingAccountId = null;
const modalStack = [];
let accountMenu = null;
let accountMenuAnchor = null;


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
  if (!manual && (!prefs.refresh || (document.hidden && (!notifyEnabled || !prefs.background)))) return;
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
    (!document.hidden || (prefs.background && notifyEnabled));
  if (!enabled) {
    liveController?.abort();
    liveController = null;
    clearTimeout(liveTimer);
    liveTimer = null;
    pendingChanges.clear();
    pendingUnread.clear();
    listening.clear();
    return;
  }
  if (liveController) return;
  liveController = new AbortController();
  const disconnected = new Set();
  void watchInboxes(liveController.signal, event => {
    if (event.networkChanged) return void reconnectMail(false, true);
    if (event.disconnected) {
      if (listening.delete(event.id)) disconnected.add(event.id);
      return;
    }
    listening.add(event.id);
    retryAfter.delete(event.id);
    if (event.ready) verifiedAt.set(event.id, Date.now());
    if (event.ready && disconnected.delete(event.id)) event.reconcile = true;
    queueInboxChange(event);
  }, () => {
    for (const id of listening) disconnected.add(id);
    listening.clear();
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
    'search-input',
    'search-clear',
    'select-all',
    'mark-all-read',
    'unread-toggle',
    'flagged-toggle',
    'refresh-btn',
    'notify-btn',
    'compose-btn',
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
      if (accountMenu && accountMenu.dataset.accountId === menuAccountId) {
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
      clearCheckedUids();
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
  if (!visible && (!prefs.background || !notifyEnabled)) return;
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

function startAutoRefresh() {
  let lastTick = Date.now();
  const checkWake = () => {
    const gap = Date.now() - lastTick;
    lastTick = Date.now();
    if (gap > 45000) void reconnectMail();
  };
  setInterval(checkWake, 15000);
  window.addEventListener('offline', () => {
    syncInboxStream(true);
    cancelInboxPoll();
    stopPrefetch();
  });
  window.addEventListener('online', () => void reconnectMail());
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

/* ---------------- 新邮件系统通知 ---------------- */

function notificationSupported() {
  return usesNativeNotificationService() || typeof window.Notification === 'function';
}

/** Windows 使用 WebView2 的通知权限与通知接口，其余桌面端走本地服务。 */
function usesNativeNotificationService() {
  return Boolean(window.__TAURI_INTERNALS__?.invoke) && !/Windows/i.test(navigator.userAgent);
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

async function toggleNotifications() {
  if (!notificationSupported()) {
    toast('当前环境不支持系统通知。', 'error');
    return;
  }
  if (notifyEnabled) {
    notifyEnabled = false;
    cancelInboxPoll();
    updateNotifyButton();
    if (!await saveNotificationPreference(false)) return;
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
  if (!await saveNotificationPreference(true)) return;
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

async function saveNotificationPreference(notifications) {
  try {
    await api.updatePreferences({ notifications });
    return true;
  } catch {
    notifyEnabled = !notifications;
    updateNotifyButton();
    toast('通知偏好保存失败，请重试。','error');
    return false;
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
  if (previous !== unread) { updateAccountUnreadBadge(accountId); updateDock(); }
  if (!notify || !notifyEnabled || typeof previous !== 'number' || unread <= previous) return;
  void notifyNewInboxMail(accountId, unread - previous);
}

/** 读取最新邮件的发件人与主题并发送通知；摘要读取失败时只提示数量。 */
async function notifyNewInboxMail(accountId, delta) {
  if (!notifyEnabled || delta <= 0) return;
  const account = state.accounts.find(item => item.id === accountId);
  const allowed = () => notifyEnabled && state.accounts.includes(account) && !quietNow(prefs) &&
    prefs.profiles[accountId]?.notify !== false && (!document.hidden || prefs.background);
  if (!allowed()) return;
  const details = () => !prefs.privateNotice && (prefs.showFrom || prefs.showSubject || prefs.showPreview);
  let messages = [];
  if (details()) {
    try {
      const data = await api.listMessages(accountId, {
        folder: 'INBOX', page: 1, pageSize: Math.min(delta, 3), sync: prefs.showPreview ? undefined : {},
      });
      messages = data.messages.filter(m => !m.seen).slice(0, 3);
    } catch { /* 只显示数量 */ }
  }
  if (!allowed()) return;
  const label = prefs.privateNotice ? '' : ' · ' + (account.label || account.email);
  const title = (delta === 1 ? '新邮件' : delta + ' 封新邮件') + label;
  const body = (details() && messages.map(m => [prefs.showFrom && fromLabel(m.from),
    prefs.showSubject && displaySubject(m.subject), prefs.showPreview && m.snippet]
    .filter(Boolean).join('：')).join('\n')) || '收件箱有新的未读邮件，回到轻邮查看。';
  if (prefs.sound) playMailSound();
  await sendSystemNotification({ title, body });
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
      if (prefs.preload && !prefs.oldest) ready.push(account);
    } catch (error) {
      if (error?.name === 'AbortError') return;
      if (!background(account)) return;
      const delay = Math.min(300000, (retryAfter.get(account.id)?.delay || 15000) * 2);
      retryAfter.set(account.id, { delay, until: Date.now() + delay });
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

      // 账户级未读徽标：无需切换账户即可看出哪个邮箱有新邮件。
      const unreadPill = document.createElement('span');
      unreadPill.className = 'account-unread';
      unreadPill.dataset.accountId = account.id;
      unreadPill.setAttribute('aria-hidden', 'true');
      main.append(unreadPill);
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
  const count = inboxUnreadSnapshot.get(id) || 0;
  pill.hidden = count === 0;
  pill.textContent = count > 999 ? '999+' : String(count);
  pill.title = count > 0 ? `${count} 封未读邮件` : '';
  main.setAttribute('aria-label', `切换到账户 ${main.title}${count ? '，' + count + ' 封未读' : ''}`);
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
  if (title) node.title = ui(title);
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
      clearCheckedUids();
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
      clearCheckedUids();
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
      toast(`刷新失败，已保留当前邮件：${error.message}`, 'error');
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
    const pending = data.messages.filter(row => !row.previewLoaded);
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

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 列表中的回形针附件图标（内联 SVG，不引入外部资源）。 */
function createPaperclipIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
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

function clearCheckedUids() {
  clearSelection();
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
  clearCheckedUids();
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
  options.compact = summary?.size > 0 && summary.size <= 65536 && !summary.hasAttachments;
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
    article.append(createAttachmentsSection(attachments, message));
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
      const release = renderHtmlBody(body, html, text, { size: prefs.bodySize, dark });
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
      validity: message.validity,
      folder: message.folder || state.currentFolder,
      uid: message.uid,
      index, part: attachment.part,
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
        index: String(index), part: attachment.part || '',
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

async function previewAttachment({ folder, uid, index, part, filename, contentType, size }) {
  const kind = previewKind(contentType);
  if (!kind) return;
  if (size > MAX_PREVIEW_BYTES) {
    toast('附件超过 1MB，请下载后查看。', 'error');
    return;
  }

  const url = attachmentUrl(state.currentAccountId, { folder, uid, index, part, validity: state.currentMessage?.validity });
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

function clearReader() {
  closeReader();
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

/* ---------------- 写信 / 回复 ---------------- */

function openCompose({ replyTo = null, mode = 'new' } = {}) {
  const accountId = !replyTo && state.accounts.some(a => a.id === prefs.sender) ? prefs.sender : state.currentAccountId;
  if (!state.currentAccountId) {
    toast('请先添加账户。', 'error');
    return;
  }

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal compose-modal';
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
  const sender = document.createElement('span');
  sender.className = 'compose-sender';
  sender.textContent = state.accounts.find(a => a.id === accountId)?.email || "";
  sender.title = `发件人：${sender.textContent}`;
  const close = makeButton('', 'modal-close', { ariaLabel: '关闭写信窗口' });
  close.append(createSvgIcon(['M6 6l12 12', 'M18 6 6 18'], 17));
  header.append(title, sender, close);

  const form = document.createElement('form');
  form.noValidate = true;
  const body = document.createElement('div');
  body.className = 'modal-body';

  const errorBox = document.createElement('div');
  errorBox.className = 'form-error';
  errorBox.hidden = true;
  errorBox.setAttribute('role', 'alert');

  const toInput = createInput('text', {
    placeholder: '输入姓名或邮箱地址',
    autocomplete: 'off',
  });
  const ccInput = createInput('text', {
    placeholder: '输入抄送地址',
    autocomplete: 'off',
  });
  const bccInput = createInput('text', {
    placeholder: '其他收件人看不到密送地址',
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
    const signature = prefs.signNew && currentAccountSignature(accountId);
    if (signature) textArea.value = `\n\n${signature}`;
  }

  const { picker, files } = createAttachmentPicker(overlay, modal, {
    attachmentKind, createPaperclipIcon, createSvgIcon,
  });
  // 仅在用户修改内容或添加附件后确认关闭。
  const composeSnapshot = () => ({
    to: toInput.value,
    cc: ccInput.value,
    bcc: bccInput.value,
    subject: subjectInput.value,
    text: textArea.value,
  });
  const initialCompose = composeSnapshot();

  const toField = createField({ label: '收件人', input: toInput });
  const ccField = createField({ label: '抄送', input: ccInput });
  const bccField = createField({ label: '密送', input: bccInput });
  ccField.hidden = true;
  bccField.hidden = true;

  // 默认收起抄送/密送，点击入口或已有内容时再展开，减少写信窗口的纵向占用。
  const extraToggles = document.createElement('div');
  extraToggles.className = 'compose-extra-toggles';
  const ccToggle = makeButton('抄送', 'mini-btn', { type: 'button', ariaLabel: '添加抄送' });
  const bccToggle = makeButton('密送', 'mini-btn', { type: 'button', ariaLabel: '添加密送' });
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
  // 全部回复时已带抄送/密送，直接展开对应字段。
  if (prefs.cc || ccInput.value.trim()) revealCc();
  if (prefs.bcc || bccInput.value.trim()) revealBcc();

  const subjectField = createField({ label: '主题', input: subjectInput });
  const bodyField = createField({ label: '正文', input: textArea });
  const contacts = loadContacts(accountId);
  const recipients = [[toInput, toField], [ccInput, ccField], [bccInput, bccField]];
  for (const [input, field] of recipients) {
    const others = recipients.map(([other]) => other).filter(other => other !== input);
    if (prefs.autocomplete) attachRecipientAutocomplete(input, field, contacts, others);
  }

  toField.append(extraToggles);
  bodyField.classList.add('compose-text');
  body.append(toField, ccField, bccField, subjectField, bodyField, picker);

  for (const [input, field] of [
    ...recipients,
    [subjectInput, subjectField],
    [textArea, bodyField],
  ]) {
    input.addEventListener('input', () => setFieldError(field, ''));
    if (input !== textArea) {
      const updateTitle = () => { input.title = input.value.trim(); };
      input.addEventListener('blur', updateTitle);
      updateTitle();
    }
  }
  textArea.addEventListener('input', () => setFieldError(subjectField, ''));

  const footer = document.createElement('div');
  footer.className = 'modal-footer';
  const status = document.createElement('span');
  status.className = 'form-status';
  status.setAttribute('role', 'status');
  const sendHint = (IS_MAC ? '⌘' : 'Ctrl') + ' + Enter ' + ui('发送');
  status.textContent = sendHint;
  const cancel = makeButton('取消', 'btn ghost');
  const send = makeButton('', 'btn primary', { type: 'submit', title: sendHint });
  const sendLabel = document.createTextNode('发送');
  send.append(createSvgIcon(['M21 3 10 14', 'm21 3-7 18-4-7-7-4z']), sendLabel);
  footer.append(status, cancel, send);

  form.append(body, errorBox, footer);
  modal.append(header, form);
  overlay.append(modal);

  const setError = (message) => {
    errorBox.hidden = !message;
    errorBox.textContent = message || '';
  };

  let busy = false;
  const setBusy = (value) => {
    busy = value;
    body.inert = value;
    send.disabled = value;
    cancel.disabled = value;
    close.disabled = value;
    sendLabel.data = ui(value ? '发送中…' : '发送');
    status.replaceChildren();
    if (value) {
      const spinner = document.createElement('span');
      spinner.className = 'spinner';
      status.append(spinner, document.createTextNode('正在发送邮件…'));
    } else {
      status.textContent = sendHint;
    }
  };

  let closePending = false;
  const canClose = () => {
    if (busy || closePending) return false;
    if (!prefs.confirmClose) return true;
    const current = composeSnapshot();
    if (!files.length && Object.keys(current).every(key => current[key] === initialCompose[key])) return true;
    closePending = true;
    confirmDialog({
      title: '确认关闭写信窗口？',
      message: '关闭后将丢弃本次编辑的内容和附件。',
      confirmText: '丢弃并关闭',
      danger: true,
    }).then(ok => {
      closePending = false;
      if (ok) closeModal(overlay);
    });
    return false;
  };
  const requestClose = () => {
    if (canClose()) closeModal(overlay);
  };
  close.addEventListener('click', requestClose);
  cancel.addEventListener('click', requestClose);

  form.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault();
      if (!busy && !closePending) form.requestSubmit();
    } else if (event.target.matches('input[type="text"]')) {
      // 普通回车只前往下一栏，避免 HTML 表单隐式提交。
      event.preventDefault();
      const fields = [...recipients.filter(([, field]) => !field.hidden).map(([input]) => input),
        subjectInput, textArea];
      fields[fields.indexOf(event.target) + 1]?.focus();
    }
  });

  const unknownDelivery = '发送结果暂时无法确认，请先检查已发送邮件，避免重复发送。';
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || closePending) return;
    setError('');

    const subject = subjectInput.value.trim();
    const text = textArea.value;
    const addresses = recipients.map(([input]) => validateRecipients(input.value));
    const [to, cc, bcc] = addresses.map(result => result.value);
    for (const field of [toField, ccField, bccField, subjectField]) setFieldError(field, '');

    if (!to && !cc && !bcc) {
      setFieldError(toField, '请填写收件人、抄送或密送。');
      toInput.focus();
      return;
    }
    for (const [index, { invalid }] of addresses.entries()) {
      if (!invalid.length) continue;
      const [input, field] = recipients[index];
      setFieldError(field, `地址格式不正确：${invalid.join('、')}`);
      input.focus();
      return;
    }
    if (!subject && !text.trim()) {
      setFieldError(subjectField, '请填写主题或正文。');
      subjectInput.focus();
      return;
    }
    if (prefs.confirmSend) {
      if (closePending) return;
      closePending = true;
      const ok = await confirmDialog({ title: '确认发送邮件？', message: sender.textContent + ' → ' + [to, cc, bcc].filter(Boolean).join(', '), confirmText: '发送' });
      closePending = false;
      if (!ok || !overlay.isConnected) return;
    }
    setBusy(true);
    try {
      const result = await api.sendMessage(accountId, { to, cc, bcc, subject, text, attachments: files });
      if (result?.ok !== true) {
        setBusy(false);
        setError(unknownDelivery);
        return;
      }
    } catch (error) {
      setBusy(false);
      if (/超时/.test(error.message)) setError(`请求超时。${unknownDelivery}`);
      else if (error.status === 0 || /断开|无法确认/.test(error.message)) setError(unknownDelivery);
      else setError(`发送失败：${error.message}`);
      return;
    }
    // SMTP 已成功，后续本地存储错误不应引导用户再次发送。
    closeModal(overlay);
    toast('邮件已发送', 'success');
    try {
      rememberContacts(accountId, [
        ...parseRecipientText(to), ...parseRecipientText(cc), ...parseRecipientText(bcc),
      ]);
    } catch {
      toast('邮件已发送，但无法更新最近联系人。', 'error');
    }
  });

  showModal(overlay, { canClose });
  requestAnimationFrame(() => {
    if (mode === 'new' || mode === 'forward') {
      toInput.focus();
      return;
    }
    textArea.focus();
    if (textArea.value) textArea.setSelectionRange(0, 0);
  });
}

function currentAccountSignature(id = state.currentAccountId) {
  return state.accounts.find(a => a.id === id)?.signature?.trim() || prefs.signature.trim();
}

function composeBodyWithSignature(message, mode) {
  const quote = prefs.quote || mode === 'forward' ? buildReplyQuote(message, mode) : '';
  const signature = prefs.signReply && currentAccountSignature();
  return signature ? signature + '\n\n' + quote.trimStart() : quote;
}

function currentAccountEmail() {
  const account = state.accounts.find((item) => item.id === state.currentAccountId);
  return typeof account?.email === 'string' ? account.email : '';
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
  if (!prefs.autocomplete) return;
  if (!accountId) return;
  const own = state.accounts.find(a => a.id === accountId)?.email?.trim().toLowerCase() || '';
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
function attachRecipientAutocomplete(input, field, contacts, others) {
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
      close();
      return;
    }
    items.forEach((contact, index) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.tabIndex = -1;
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
      });
      option.addEventListener('click', () => choose(contact));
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
    const used = [prefix, ...others.map(other => other.value)]
      .flatMap(parseRecipientText).map(contact => contact.address);
    items = matchContacts(contacts, needle, {
      limit: CONTACT_SUGGESTIONS,
      exclude: used,
    });
    render();
  };

  input.addEventListener('paste', event => {
    const text = event.clipboardData?.getData('text/plain');
    if (!text || !/[\r\n]/.test(text)) return;
    event.preventDefault();
    input.setRangeText(text.trim().replace(/[\r\n]+/g, ', '), input.selectionStart, input.selectionEnd, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  input.addEventListener('compositionstart', close);
  input.addEventListener('compositionend', update);
  input.addEventListener('input', event => { if (!event.isComposing) update(); });
  input.addEventListener('focus', update);
  input.addEventListener('click', update);
  input.addEventListener('blur', close);
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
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

/* ---------------- 添加账户弹窗 ---------------- */

function openAccountModal(presetProvider = '', account = null) {
  const isEdit = Boolean(account);
  const requestedProvider = account?.provider || presetProvider;
  const initialProvider = ACCOUNT_PROVIDER_ORDER.includes(requestedProvider) ? requestedProvider : 'qq';

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal account-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'account-title');

  const header = document.createElement('div');
  header.className = 'modal-header';
  const title = document.createElement('h2');
  title.id = 'account-title';
  title.textContent = isEdit ? '编辑邮箱账户' : '添加邮箱账户';
  const close = makeButton('', 'modal-close', {
    ariaLabel: isEdit ? '关闭编辑账户窗口' : '关闭添加账户窗口',
  });
  close.append(createSvgIcon(['M6 6l12 12M18 6 6 18'], 18));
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
    ['163', '网易 163 邮箱'],
    ['126', '网易 126 邮箱'],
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
  providerHint.id = 'account-provider-hint';
  providerSelect.setAttribute('aria-describedby', providerHint.id);
  const providerField = createField({ label: '服务商', input: providerSelect });
  const picker = document.createElement('div');
  picker.className = 'provider-picker';
  picker.append(providerSelect, createSvgIcon(['m6 9 6 6 6-6']));
  providerField.append(picker, providerHint);

  const guideActions = document.createElement('div');
  guideActions.className = 'provider-links';
  providerField.append(guideActions);

  /** 按服务商渲染对应的快捷入口，避免 QQ 账户看到 Gmail 专用链接。 */
  const renderGuideActions = (provider) => {
    guideActions.replaceChildren();
    if (provider === 'gmail') {
      guideActions.append(
        createExternalLink('打开应用专用密码页面', GMAIL_LINKS.appPasswords, 'link-btn'),
        makeButton('查看完整配置教程', 'link-btn', { action: 'open-gmail-guide' }),
      );
      guideActions.hidden = false;
    } else if (provider === '163') {
      guideActions.append(createExternalLink('打开网易 163 邮箱', 'https://mail.163.com/', 'link-btn'));
      guideActions.hidden = false;
    } else if (provider === '126') {
      guideActions.append(createExternalLink('打开网易 126 邮箱', 'https://mail.126.com/', 'link-btn'));
      guideActions.hidden = false;
    } else if (provider === 'qq') {
      guideActions.append(
        createExternalLink('打开 QQ 邮箱网页版', 'https://mail.qq.com/', 'link-btn'),
      );
      guideActions.hidden = false;
    } else {
      guideActions.hidden = true;
    }
    for (const link of guideActions.querySelectorAll('a')) {
      link.append(createSvgIcon(['M6 18 18 6M7 6h11v11'], 14));
    }
  };

  const labelInput = createInput('text', { placeholder: '例如：工作邮箱', autocomplete: 'off' });
  const emailInput = createInput('email', { placeholder: 'you@example.com', autocomplete: 'off' });
  const secretInput = createInput('password', { autocomplete: 'new-password' });
  const signatureInput = document.createElement('textarea');
  signatureInput.className = 'signature-input';
  signatureInput.rows = 3;
  signatureInput.placeholder = '例如：张三 · 产品部';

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
    providerField,
    createField({ label: '显示名称', optional: true, input: labelInput }),
    createField({ label: '邮箱地址', input: emailInput }),
    secretField,
    createField({ label: '邮件签名', optional: true, input: signatureInput }),
    advanced,
  );

  let lastProvider = null;
  const applyProvider = (provider, serverValues = null) => {
    const preset = PROVIDERS[provider] || PROVIDERS.custom;
    emailInput.placeholder = provider === '163' ? '你的邮箱名@163.com' :
      provider === '126' ? '你的邮箱名@126.com' : 'you@example.com';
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
    summary.textContent = ui(isPreset ? '查看服务器配置' : '服务器配置（必填）');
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
        mailboxCache.invalidate(account.id);
        forgetViews(account.id);
        clearImages(account.id);
        readerCache.clear(account.id);
        if (state.currentAccountId === account.id && needsValidation) invalidateMailbox();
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
    if (provider === '163' && !/@163\.com$/i.test(email)) {
      setError('请填写以 @163.com 结尾的完整邮箱地址。');
      emailInput.focus();
      return;
    }
    if (provider === '126' && !/@126\.com$/i.test(email)) {
      setError('请填写以 @126.com 结尾的完整邮箱地址。');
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

  const initialFocus = isEdit ? labelInput : presetProvider ? emailInput : providerSelect;
  initialFocus.dataset.autofocus = '';
  showModal(overlay, { canClose: () => !busy });
}

/* ---------------- 通用弹窗 / 提示 ---------------- */

const SHORTCUT_GROUPS = [
  {
    title: '列表导航',
    items: [
      { keys: ['/'], label: '聚焦搜索框' },
      { keys: [IS_MAC ? '⌘' : 'Ctrl', 'F'], label: '搜索当前文件夹' },
      { keys: [IS_MAC ? '⌘' : 'Ctrl', 'Shift', 'F'], label: '高级搜索' },
      { keys: ['j', '↓'], label: '下移高亮' },
      { keys: ['k', '↑'], label: '上移高亮' },
      { keys: ['Enter'], label: '打开高亮的邮件' },
      { keys: ['s'], label: '给高亮邮件加星/取消星标' },
      { keys: ['Shift', 'I'], label: '将高亮邮件标为已读' },
      { keys: ['Shift', 'U'], label: '将高亮邮件标为未读' },
      { keys: [IS_MAC ? '⌘' : 'Ctrl', 'A'], label: '全选已加载邮件' },
      { keys: ['u'], label: '关闭阅读区，返回列表' },
      { keys: ['Shift', '点击勾选框'], label: '连续选择或取消选择' },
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
      { keys: ['Enter'], label: '补全联系人、转到下一栏或在正文换行' },
      { keys: [IS_MAC ? '⌘' : 'Ctrl', 'Enter'], label: '发送邮件' },
    ],
  },
  {
    title: '其他',
    items: [
      { keys: [IS_MAC ? '⌘' : 'Ctrl', ','], label: '设置' },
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
      const visibleKeys = item.keys.filter(key => prefs.singleKeys || !Object.hasOwn(shortcuts, key));
      if (!visibleKeys.length) continue;
      visibleKeys.forEach((key, index) => {
        if (index > 0) {
          const separator = document.createElement('span');
          separator.className = 'shortcut-sep';
          separator.textContent = '/';
          keys.append(separator);
        }
        const kbd = document.createElement('kbd');
        kbd.textContent = prefs.keys[key] || key;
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
  note.textContent = '输入文字时，列表和阅读区的单键快捷键暂停生效。';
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
    ).filter(node => node.tabIndex >= 0 && !node.disabled && !node.closest('[inert]') && node.getClientRects().length > 0);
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
  if (prefs.language === 'en' && !overlay.querySelector('.settings')) localize(overlay);
  els.modalRoot.append(overlay);
  const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  clearTimeout(seenTimer);
  modalStack.push({ overlay, onClose, canClose, returnFocus });
  // 优先聚焦第一个可输入字段，其次才退到按钮（关闭按钮不再抢占初始焦点）。
  const focusTarget =
    overlay.querySelector('[data-autofocus]') ||
    overlay.querySelector('input:not([type="hidden"]), textarea, select') ||
    overlay.querySelector('button, [href]');
  requestAnimationFrame(() => {
    if (modalStack.at(-1)?.overlay === overlay && !overlay.contains(document.activeElement)) focusTarget?.focus();
  });
}

function restoreModalFocus(node) {
  if (node && node !== document.body && node.isConnected) {
    requestAnimationFrame(() => {
      const top = modalStack.at(-1)?.overlay;
      if (node.isConnected && (!top || top.contains(node)) && document.activeElement === document.body) node.focus();
    });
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
  if (!modalStack.length && waitingToRead === state.currentMessage && waitingToRead) scheduleSeen();
  restoreModalFocus(entry.returnFocus);
}

function dismissTopModal() {
  const entry = modalStack[modalStack.length - 1];
  if (!entry) return false;
  if (entry.canClose && !entry.canClose()) return true;
  modalStack.pop();
  entry.overlay.remove();
  entry.onClose?.();
  if (!modalStack.length && waitingToRead === state.currentMessage && waitingToRead) scheduleSeen();
  restoreModalFocus(entry.returnFocus);
  return true;
}

let toastId = 0;
function toast(message, type = 'info', { actionLabel = '', onAction = null, duration } = {}) {
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  const text = document.createElement('span');
  text.className = 'toast-text';
  text.textContent = ui(message);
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
  if (label) button.textContent = ui(label);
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
  labelNode.textContent = label;
  if (optional) {
    const note = document.createElement('span');
    note.className = 'optional';
    note.textContent = '（可选）';
    labelNode.append(note);
  }

  field.append(labelNode, input);
  if (hint) {
    const hintNode = document.createElement('p');
    hintNode.className = 'field-hint';
    hintNode.textContent = hint;
    field.append(hintNode);
  }
  return field;
}

/** 在字段下方显示或清除校验错误。 */
function setFieldError(field, message) {
  field.classList.toggle('has-error', Boolean(message));
  const current = field.querySelector('.field-error');
  if (current || message) {
    const control = field.querySelector('input, textarea, select');
    if (message) control?.setAttribute('aria-invalid', 'true');
    else control?.removeAttribute('aria-invalid');
  }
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
  node.setAttribute('role', 'alert');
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
  if (!waitingToRead || document.hidden || modalStack.length) return;
  seenTimer = setTimeout(() => {
    if (message === state.currentMessage && message.uid === state.selectedUid && !message.seen && !document.hidden) void toggleSeen({ automatic: true });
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
    notify: () => notifyEnabled, supported: notificationSupported, toggleNotify: toggleNotifications,
    help: openShortcutsHelp,
    clearContacts() {
      try {
        for (const key of Object.keys(localStorage)) if (key.startsWith(CONTACT_PREFIX)) localStorage.removeItem(key);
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

function playMailSound() {
  try {
    const audio = new AudioContext();
    const tone = audio.createOscillator(), gain = audio.createGain();
    tone.frequency.value = 740;
    gain.gain.setValueAtTime(0.08,audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001,audio.currentTime+0.3);
    tone.connect(gain).connect(audio.destination);
    tone.onended = () => audio.close();
    tone.start();
    tone.stop(audio.currentTime+0.32);
  } catch { /* 系统禁用音频时仍显示通知 */ }
}
