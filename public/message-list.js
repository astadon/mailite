// UID 的作用域是当前邮箱文件夹。切换上下文时由调用方清空列表。
const rendered = new WeakMap();

function sameContent(previous, next) {
  // 已加载页追加与本地标志修改保留对象引用；静默同步可能返回全新的对象。
  return previous === next || (
    previous.subject === next.subject && previous.snippet === next.snippet &&
    previous.date === next.date && previous.hasAttachments === next.hasAttachments &&
    JSON.stringify(previous.from) === JSON.stringify(next.from) &&
    JSON.stringify(previous.to) === JSON.stringify(next.to)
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

export function reconcileMessages(list, messages, { create, sync, appendFrom, keepPosition }) {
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
