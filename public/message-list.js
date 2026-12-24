// UID 的作用域是当前邮箱文件夹。切换上下文时由调用方清空列表。
const rendered = new WeakMap();

function sameAddress(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.address === b.address && a.name === b.name;
}

function sameRecipients(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return sameAddress(a, b);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameAddress(a[i], b[i])) return false;
  }
  return true;
}

function sameContent(previous, next) {
  // 已加载页追加与本地标志修改保留对象引用；静默同步可能返回全新的对象。
  return previous === next || (
    previous.subject === next.subject && previous.snippet === next.snippet &&
    previous.date === next.date && previous.hasAttachments === next.hasAttachments &&
    sameAddress(previous.from, next.from) &&
    sameRecipients(previous.to, next.to)
  );
}

function firstVisibleRow(list) {
  if (!list.scrollTop) return null;
  const top = list.getBoundingClientRect().top;
  for (const item of list.children) {
    const rect = item.getBoundingClientRect();
    if (rect.bottom > top) return { item, offset: rect.top - top };
  }
  return null;
}

function reconcileRows(list, messages, { create, sync, appendFrom, keepPosition }) {
  // mergePage 保留原有顺序和对象，只追加未出现的 UID。
  if (appendFrom != null && list.childElementCount === appendFrom) {
    const tail = document.createDocumentFragment();
    for (let i = appendFrom; i < messages.length; i++) {
      const item = create(messages[i]);
      rendered.set(item, messages[i]);
      tail.append(item);
    }
    list.append(tail);
    return;
  }

  const atTop = keepPosition && list.scrollTop <= 1;
  const anchor = keepPosition && firstVisibleRow(list);
  const existing = new Map();
  const uids = new Set(messages.map(message => message.uid));
  for (const item of Array.from(list.children)) {
    const old = rendered.get(item);
    if (old && uids.has(old.uid)) existing.set(old.uid, item);
    else item.remove();
  }

  const tail = document.createDocumentFragment();
  let cursor = list.firstElementChild;
  for (const message of messages) {
    let item = existing.get(message.uid);
    if (!item || !sameContent(rendered.get(item), message)) {
      const replacement = create(message);
      if (item) {
        if (anchor && anchor.item === item) anchor.item = replacement;
        item.replaceWith(replacement);
        if (cursor === item) cursor = replacement;
      }
      item = replacement;
    } else {
      sync(item, message);
    }
    rendered.set(item, message);
    if (!cursor) tail.append(item);
    else if (item === cursor) cursor = cursor.nextElementSibling;
    else list.insertBefore(item, cursor);
  }
  list.append(tail);
  // 在列表中段阅读时以首个可见邮件为锚点；顶部用户直接看到新邮件。
  if (atTop) list.scrollTop = 0;
  else if (anchor && anchor.item.parentNode === list) {
    const offset = anchor.item.getBoundingClientRect().top - list.getBoundingClientRect().top;
    list.scrollTop += offset - anchor.offset;
  }
}

// 普通列表保留原生 DOM。长列表仅挂载视口两侧各一屏，以伪元素维持滚动范围。
const windows = new WeakMap();
const threshold = 240;
function rowStep() {
  const { density, snippets, font } = document.documentElement.dataset;
  const fontDelta = font === 'large' ? 2 : font === 'small' ? -1 : 0;
  const padding = density === 'compact' ? 10 : density === 'loose' ? 32 : 20;
  const snippetLines = snippets === '0' ? 0 : snippets === '2' ? 2 : 1;
  const lines = snippets === '0' ? 17 : snippets === '2' ? 52 : 35;
  const adjustedLines = lines + fontDelta * (1 + snippetLines) * 1.5;
  const minimum = snippets === '0' ? 54 : density === 'compact' ? 60 : density === 'loose' ? 88 : 74;
  return Math.ceil(Math.max(minimum, 18 + adjustedLines + padding)) + 3;
}

export function resetMessageWindow(list) {
  const view = windows.get(list);
  if (!view) return;
  if (view.raf != null) cancelAnimationFrame(view.raf);
  for (const row of list.children) {
    row.removeAttribute('aria-posinset');
    row.removeAttribute('aria-setsize');
  }
  view.observer.disconnect();
  list.removeEventListener('scroll', view.scroll);
  windows.delete(list);
  list.style.removeProperty('--before-rows');
  list.style.removeProperty('--after-rows');
  list.style.removeProperty('--row-height');
  list.classList.remove('windowed');
}

function paintWindow(list, view, top, force = false, syncScroll = true) {
  const step = rowStep();
  const count = view.messages.length;
  const visible = Math.max(8, Math.ceil(list.clientHeight / step));
  const first = Math.max(0, Math.min(count - visible, Math.floor(top / step)));
  const start = Math.max(0, first - visible);
  const end = Math.min(count, first + 2 * visible + 1);
  if (!force && view.step === step && start === view.start && end === view.end) return;
  Object.assign(view, { step, start, end });
  list.style.setProperty('--row-height', (step - 3) + 'px');
  list.style.setProperty('--before-rows', start * step + 'px');
  list.style.setProperty('--after-rows', (count - end) * step + 'px');
  reconcileRows(list, view.messages.slice(start, end), view.options);
  let index = start;
  for (const row of list.children) {
    row.setAttribute('aria-posinset', String(++index));
    row.setAttribute('aria-setsize', String(count));
  }
  if (syncScroll && Math.abs(list.scrollTop - top) > 0.5) list.scrollTop = top;
}

export function revealMessage(list, index) {
  const view = windows.get(list);
  if (!view || index < 0) return;
  const offset = index * view.step;
  if (offset < list.scrollTop || offset + view.step > list.scrollTop + list.clientHeight) {
    paintWindow(list, view, Math.max(0, offset - Math.floor(list.clientHeight / 2)), true, true);
  }
}

export function reconcileMessages(list, messages, options) {
  let view = windows.get(list);
  if (messages.length <= threshold) {
    resetMessageWindow(list);
    reconcileRows(list, messages, options);
    return;
  }
  let top = list.scrollTop;
  if (!view) {
    view = { step: rowStep(), raf: null };
    view.scroll = () => {
      if (view.raf != null) return;
      view.raf = requestAnimationFrame(() => {
        view.raf = null;
        if (windows.get(list) === view) paintWindow(list, view, list.scrollTop, false, false);
      });
    };
    view.observer = new ResizeObserver(() => {
      if (windows.get(list) === view) paintWindow(list, view, list.scrollTop * rowStep() / view.step, false, true);
    });
    view.observer.observe(list);
    list.addEventListener('scroll', view.scroll, { passive: true });
    list.classList.add('windowed');
    windows.set(list, view);
  } else if (options.keepPosition && top > 1) {
    const first = Math.floor(top / view.step);
    const anchor = view.messages[first];
    const index = anchor && messages.findIndex(row => row.uid === anchor.uid);
    if (index >= 0) top = index * rowStep() + (top % view.step);
  }
  view.messages = messages;
  view.options = { create: options.create, sync: options.sync };
  paintWindow(list, view, top, true, true);
}
