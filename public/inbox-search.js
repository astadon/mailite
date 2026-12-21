import { api } from './api.js';
import {
  displaySubject, fillHighlightedText, formatFullTime, formatListTime, fromLabel, joinAddresses,
} from './mail-format.js';

// 附件标记来自邮件结构，连续空页时限制每次扫描量，避免长时间占用 IMAP 连接。
const MAX_SCAN_PAGES = 3;

export function openInboxSearch({
  accountId, folder, folderTitle, outgoing, showModal, closeModal, openResult, pageSize = 20, oldest = false,
  createSvgIcon, createPaperclipIcon, starPath,
}) {
  const overlay = document.getElementById('inbox-search').content.firstElementChild.cloneNode(true);
  const scope = overlay.querySelector('.search-scope');
  scope.textContent = scope.title = folderTitle;
  const close = overlay.querySelector('.modal-close');
  close.append(createSvgIcon(['M6 6l12 12', 'M18 6 6 18'], 17));
  close.onclick = () => closeModal(overlay);
  const form = overlay.querySelector('form');
  const { subject, since, until, attachments } = form.elements;
  const submit = form.querySelector('[type=submit]');
  submit.prepend(createSvgIcon(['M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0', 'm16 16 5 5'], 14));
  const feedback = overlay.querySelector('.search-feedback');
  const status = feedback.querySelector('[role=status]');
  const more = feedback.querySelector('button');
  const results = overlay.querySelector('.inbox-results');
  let active = null;

  function resetResults() {
    active?.controller.abort();
    active = null;
    results.replaceChildren();
    results.hidden = feedback.hidden = more.hidden = true;
    results.removeAttribute('aria-busy');
    submit.disabled = false;
    until.removeAttribute('aria-invalid');
  }

  function showStatus(message, { error = false, action = '', loading = false } = {}) {
    feedback.hidden = false;
    feedback.classList.toggle('has-error', error);
    feedback.classList.toggle('is-loading', loading);
    status.textContent = message;
    more.hidden = !action;
    more.textContent = action;
  }

  function showCount() {
    const count = results.childElementCount;
    const moreAvailable = active.hasMore;
    const empty = attachments.checked ? '没有找到带附件的邮件' : '没有找到符合条件的邮件';
    let message = count ? `已显示 ${count} 封` : empty;
    if (attachments.checked && moreAvailable) {
      message = (count ? message : '暂未找到带附件的邮件') + ` · 已检查 ${active.rows.size} 封`;
    }
    showStatus(message, { action: moreAvailable ? (attachments.checked ? '继续查找' : '加载更多') : '' });
  }

  function appendRows(rows) {
    const fragment = document.createDocumentFragment();
    for (const message of rows) {
      if (attachments.checked && !message.hasAttachments) continue;
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'mail-result';
      row.dataset.uid = message.uid;
      row.classList.toggle('is-unread', !message.seen);
      const name = document.createElement('span');
      name.className = 'result-name';
      const address = outgoing ? joinAddresses(message.to) : fromLabel(message.from, { full: true });
      name.title = address;
      fillHighlightedText(name, address || '未知收件人', outgoing ? active.filters.to : active.filters.from);
      const subject = document.createElement('span');
      subject.className = 'result-subject';
      subject.title = displaySubject(message.subject);
      fillHighlightedText(subject, subject.title, active.filters.subject);
      const meta = document.createElement('span');
      meta.className = 'result-meta';
      if (message.hasAttachments) meta.append(createPaperclipIcon());
      if (message.flagged) {
        const star = createSvgIcon(starPath, 14);
        star.classList.add('result-star');
        star.setAttribute('fill', 'currentColor');
        meta.append(star);
      }
      const time = document.createElement('time');
      time.textContent = formatListTime(message.date);
      time.title = formatFullTime(message.date);
      meta.append(time);
      row.setAttribute('aria-label', [
        !message.seen && '未读', message.flagged && '星标', message.hasAttachments && '含附件',
        name.title, subject.title, time.title,
      ].filter(Boolean).join('，'));
      row.append(name, meta, subject);
      fragment.append(row);
    }
    results.append(fragment);
    results.hidden = !results.childElementCount;
  }

  async function load({ next = false } = {}) {
    const run = active;
    if (!run || run.loading || !run.hasMore) return;
    run.loading = true;
    run.failed = false;
    submit.disabled = true;
    results.setAttribute('aria-busy', 'true');
    const startCount = results.childElementCount;
    try {
      for (let i = 0; i < MAX_SCAN_PAGES; i++) {
        showStatus(attachments.checked ? `正在查找附件 · 已检查 ${run.rows.size} 封` : '正在搜索…', { loading: true });
        const data = await api.listMessages(accountId, {
          folder, page: run.page, pageSize, oldest, filters: run.filters, headerPage: run.cursor,
          signal: run.controller.signal, unreadOnly: !!run.filters.unreadOnly, flaggedOnly: !!run.filters.flaggedOnly,
        });
        if (active !== run) return;
        const added = [];
        for (const message of data.messages) {
          if (run.rows.has(message.uid)) continue;
          run.rows.set(message.uid, message);
          added.push(message);
        }
        appendRows(added);
        run.hasMore = data.hasMore ?? (run.page * pageSize < data.total);
        run.cursor = data.validity && data.nextBeforeUid
          ? { beforeUid: data.nextBeforeUid, validity: data.validity } : {};
        run.page++;
        if (!run.hasMore || !attachments.checked || results.childElementCount > startCount) break;
      }
      showCount();
      // 翻页或重试成功后直接定位首封新增结果，保留之前的节点与滚动区域。
      const firstNew = results.children[startCount];
      if (next && firstNew && !form.contains(document.activeElement)) {
        firstNew.focus({ preventScroll: true });
        firstNew.scrollIntoView({ block: 'nearest' });
      }
    } catch (error) {
      if (active !== run) return;
      if (error.status === 409) {
        resetResults();
        showStatus(error.message, { error: true });
        return;
      }
      run.failed = true;
      showStatus(error.message, { error: true, action: '重试' });
    } finally {
      if (active === run) {
        run.loading = false;
        submit.disabled = false;
        results.removeAttribute('aria-busy');
      }
    }
  }

  form.addEventListener('input', event => {
    // 附件是本地条件，切换时复用已取回的邮件头，不重复查询同一页。
    if (event.target === attachments && active) {
      results.replaceChildren();
      appendRows(active.rows.values());
      if (!active.loading && !active.failed) showCount();
      return;
    }
    resetResults();
  });
  form.addEventListener('reset', () => {
    resetResults();
    subject.focus();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (active?.loading) return;
    resetResults();
    if (since.value && until.value && since.value > until.value) {
      until.setAttribute('aria-invalid', 'true');
      showStatus('起始日不能晚于结束日，请修改收件日期。', { error: true });
      until.focus();
      return;
    }
    const filters = Object.fromEntries(new FormData(form));
    for (const key of ['from', 'to', 'subject']) filters[key] = filters[key].trim();
    active = {
      controller: new AbortController(), filters, page: 1, rows: new Map(), hasMore: true, cursor: {},
    };
    void load();
  });
  more.onclick = () => load({ next: true });
  results.addEventListener('click', event => {
    const row = event.target.closest('.mail-result');
    if (!row) return;
    const message = active?.rows.get(Number(row.dataset.uid));
    if (!message) return;
    closeModal(overlay);
    openResult(message);
  });
  overlay.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
    const row = event.target.closest('.mail-result');
    let target;
    if (event.key === 'ArrowDown') {
      if (row) target = row.nextElementSibling || (!more.hidden && more);
      else if (event.target.matches('input:not([type=date]), [type=submit]')) target = results.firstElementChild;
    } else if (event.key === 'ArrowUp') {
      if (row) target = row.previousElementSibling || subject;
      else if (event.target === more) target = results.lastElementChild;
    }
    if (!target) return;
    event.preventDefault();
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'nearest' });
  });
  showModal(overlay, { onClose: resetResults });
}
