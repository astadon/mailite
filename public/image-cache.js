// 保留少量已经完成图片加载的沙箱。移动 iframe 会重新发起请求，故在原位隐藏并移除邮件头。
const entries = new Map();
const budget = 24 * 1024 * 1024;
let bytes = 0;
let epoch = 0;

function take(key) {
  const entry = entries.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  bytes -= entry.size;
  entries.delete(key);
  return entry;
}

function discard(key) {
  const entry = take(key);
  if (!entry) return;
  entry.release();
  entry.article.remove();
}

export function clearImages(id) {
  epoch++;
  for (const [key, entry] of entries) if (!id || entry.id === id) discard(key);
}

export function imageBytes() { return bytes; }

export function messageImages(id, scope, html) {
  const key = JSON.stringify([id, ...scope]);
  const version = epoch;
  return {
    restore() {
      const entry = take(key);
      if (!entry) return;
      if (entry.html !== html || !entry.article.isConnected) {
        entry.release();
        entry.article.remove();
        return;
      }
      entry.article.className = 'reader-article';
      entry.article.hidden = false;
      entry.article.inert = false;
      entry.frame.className = 'mail-html';
      entry.frame.parentElement.className = 'mail-html-frame is-ready';
      entry.release.setSuspended?.(false);
      return entry;
    },
    suspend(article, body, release) {
      if (!release || version !== epoch || html.length > 512 * 1024) return false;
      const frame = body.querySelector('iframe');
      const doc = frame?.contentDocument;
      if (!doc || doc.readyState !== 'complete' || doc.images.length > 80) return false;
      let remote = false;
      let size = html.length * 2;
      for (const image of doc.images) {
        if (!image.complete || !image.naturalWidth) return false;
        if (/^https?:/i.test(image.src)) remote = true;
        size += image.naturalWidth * image.naturalHeight * 4;
      }
      if (!remote || size > budget || doc.getElementsByTagName('*').length > 3000) return false;
      discard(key);
      while (entries.size >= 3 || bytes + size > budget) discard(entries.keys().next().value);
      article.hidden = true;
      article.inert = true;
      article.className = 'cached-mail';
      for (const node of [...article.children]) if (node !== body) node.remove();
      frame.className = '';
      frame.parentElement.className = '';
      release.setSuspended?.(true);
      const timer = setTimeout(() => discard(key), 300000);
      entries.set(key, { id, size, html, article, body, frame, release, timer });
      bytes += size;
      return true;
    },
  };
}
