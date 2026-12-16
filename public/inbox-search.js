import { api } from './api.js';
import { displaySubject, formatFullTime, fromLabel } from './mail-format.js';

export function openInboxSearch({ accountId, folder, openPanel, closeModal, selectAccount }) {
  let controller;
  const { overlay, body } = openPanel('高级搜索 · ' + folder, () => controller?.abort());
  body.append(document.getElementById('inbox-search').content.cloneNode(true));
  const form = body.querySelector('form');
  const status = body.querySelector('[role=status]');
  const results = body.querySelector('.inbox-results');
  const more = body.lastElementChild;
  function render(rows) {
    const fragment = document.createDocumentFragment();
    for (const message of rows) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'mail-result';
      const subject = document.createElement(message.seen ? 'span' : 'strong');
      subject.textContent = (message.flagged ? '★ ' : '') + displaySubject(message.subject);
      const meta = document.createElement('small');
      meta.textContent = [fromLabel(message.from), formatFullTime(message.date)].join(' · ');
      row.append(subject, meta);
      row.onclick = () => {
        closeModal(overlay);
        void selectAccount(accountId, { folder, uid: message.uid });
      };
      fragment.append(row);
    }
    results.replaceChildren(fragment);
  }

  function search() {
    const filters = Object.fromEntries(new FormData(form));
    if (filters.since && filters.until && filters.since > filters.until) {
      status.textContent = '起始日期不能晚于结束日期。';
      return;
    }
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    let page = 1;
    const rows = new Map();
    results.replaceChildren();
    async function load() {
      more.hidden = true;
      status.textContent = '正在加载邮件…';
      try {
        const data = await api.listMessages(accountId, {
          folder, page, pageSize: 20, filters, signal,
          unreadOnly: Boolean(filters.unreadOnly), flaggedOnly: Boolean(filters.flaggedOnly),
        });
        if (signal.aborted) return;
        for (const message of data.messages) {
          if (!filters.attachments || message.hasAttachments) rows.set(message.uid, message);
        }
        render(rows.values());
        more.hidden = !(data.hasMore ?? (page * 20 < data.total));
        more.textContent = '加载更多';
        const hint = filters.attachments && !more.hidden ? '（附件按已加载邮件筛选）' : '';
        status.textContent = `已显示 ${rows.size} 封${hint}`;
        page++;
      } catch (error) {
        if (signal.aborted) return;
        status.textContent = error.message;
        more.hidden = false;
        more.textContent = '重试';
      }
    }
    more.onclick = load;
    void load();
  }
  form.onsubmit = event => {
    event.preventDefault();
    search();
  };
  form.elements.subject.focus();
}
