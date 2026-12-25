import { splitLinks } from './linkify.js';

// 文字立即可读，图片按原有策略自动请求。缩放或图片到达时每帧最多测量一次。
export function renderHtmlBody(
  container,
  html,
  fallbackText,
  {
    size = 16,
    dark = matchMedia('(prefers-color-scheme: dark)').matches,
    remote = true,
    lang = 'zh',
  } = {},
) {
  const wrapper = document.createElement('div');
  wrapper.className = 'mail-html-frame';
  const iframe = document.createElement('iframe');
  iframe.className = 'mail-html';
  iframe.title = '邮件正文';
  iframe.setAttribute('sandbox', 'allow-same-origin allow-popups allow-popups-to-escape-sandbox');
  iframe.setAttribute('referrerpolicy', 'no-referrer');
  wrapper.append(iframe);
  container.append(wrapper);

  const controller = new AbortController();
  let observer;
  let frame = null;
  let recolorTimer = null;
  let suspended = false;
  const cleanup = () => {
    controller.abort();
    observer?.disconnect();
    if (frame != null) cancelAnimationFrame(frame);
    if (recolorTimer != null) clearTimeout(recolorTimer);
  };
  try {
    const doc = iframe.contentDocument;
    if (!doc) throw new Error('无法创建邮件正文容器');
    doc.open();
    doc.write(buildMailDocument(html, size, dark, { remote, lang }));
    doc.close();
    // 兜底为历史缓存邮件与所有合法链接补齐 target="_blank"，避免原地导航被父页 frame-src 'self' 静默拦截。
    normalizeMailLinks(doc);
    // WebKit 禁止沙箱文档执行点击监听器。保留原生链接，由桌面导航代理处理。
    const scheme = matchMedia('(prefers-color-scheme: dark)');
    const originals = new Map();
    const recolor = () => {
      recolorTimer = null;
      if (controller.signal.aborted || suspended || !iframe.isConnected || !doc.body) return;
      for (const [node, [color, priority]] of originals) node.style.setProperty('color', color, priority);
      originals.clear();
      if (dark ?? scheme.matches) applyMailSurfaceTheme(doc, originals);
    };
    const scheduleRecolor = (immediate = false) => {
      if (recolorTimer != null) {
        clearTimeout(recolorTimer);
        recolorTimer = null;
      }
      if (immediate) recolor();
      else recolorTimer = setTimeout(recolor, 140);
    };
    if (dark === null) scheme.addEventListener('change', () => scheduleRecolor(true), { signal: controller.signal });
    let fittedTables = [];
    let lastWidth = 0;
    let lastHeight = 0;
    let stableMin = 0;
    const resetSizing = () => {
      stableMin = 0;
    };
    const resize = () => {
      frame = null;
      if (controller.signal.aborted || !iframe.isConnected || !doc.body) return;
      const root = doc.documentElement;
      const width = root.clientWidth;
      if (!width) return;
      // 宽度变化时先让模板自己的媒体查询生效。图片到达只需检查整页是否溢出。
      if (width !== lastWidth) {
        resetSizing();
        root.classList.remove('mail-fit');
        for (const table of fittedTables) table.removeAttribute('data-mail-fit');
        fittedTables = [];
      }
      if (!root.classList.contains('mail-fit') && root.scrollWidth > width + 1) {
        root.classList.add('mail-fit');
        // WebKit 对带 width 属性的表格可能忽略 max-width，统一测量后再写入。
        if (root.scrollWidth > width + 1) {
          fittedTables = [...doc.querySelectorAll('table')].filter(table => table.offsetWidth > width);
          for (const table of fittedTables) table.setAttribute('data-mail-fit', '');
        }
      }
      // 根节点高度不会小于旧视口，测量正文才能在窗口变宽后收缩。
      let height = Math.max(80, stableMin, doc.body.scrollHeight);
      if (height === lastHeight && width === lastWidth) return;
      if (height !== lastHeight) {
        iframe.style.height = height + 'px';
        // 缩短视口可能触发高度或横竖屏媒体查询，让正文立刻变高。
        // 绘制前检查一次并保留足够空间，避免下一帧再次反向调整。
        if (height < lastHeight) {
          const afterShrink = doc.body.scrollHeight;
          if (afterShrink > height) {
            stableMin = height = Math.max(lastHeight, afterShrink);
            iframe.style.height = height + 'px';
          }
        }
      }
      if (width !== lastWidth) scheduleRecolor(lastWidth === 0);
      lastHeight = height;
      lastWidth = width;
    };
    const schedule = () => {
      if (!suspended && frame == null && !controller.signal.aborted) frame = requestAnimationFrame(resize);
    };
    const settle = event => {
      const image = event.target;
      if (image.tagName !== 'IMG') return;
      resetSizing();
      image.classList.remove('is-pending');
      schedule();
    };
    for (const type of ['load', 'error']) {
      doc.addEventListener(type, settle, { capture: true, signal: controller.signal });
    }
    for (const image of doc.images) {
      if (!image.complete) image.classList.add('mail-image', 'is-pending');
    }
    resize();
    wrapper.classList.add('is-ready');
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(entries => {
        if (suspended) return;
        // iframe 的高度由这里写入，只有栏宽或正文自身变化才需要再测量。
        if (entries.some(entry => entry.target === doc.body ||
            Math.round(entry.contentRect.width) !== lastWidth)) schedule();
      });
      observer.observe(doc.body);
      observer.observe(iframe);
    } else {
      window.addEventListener('resize', schedule, { signal: controller.signal });
    }
    cleanup.setSuspended = (next) => {
      suspended = !!next;
      if (!observer) return;
      if (suspended) {
        observer.disconnect();
        if (frame != null) {
          cancelAnimationFrame(frame);
          frame = null;
        }
        if (recolorTimer != null) {
          clearTimeout(recolorTimer);
          recolorTimer = null;
        }
      } else if (!controller.signal.aborted && doc.body && iframe.isConnected) {
        observer.observe(doc.body);
        observer.observe(iframe);
        schedule();
      }
    };
    return cleanup;
  } catch {
    cleanup();
    wrapper.remove();
    if (fallbackText.trim()) {
      renderPlainTextBody(container, fallbackText);
    } else {
      const empty = document.createElement('div');
      empty.className = 'state-box';
      empty.textContent = '这封邮件暂时无法显示。';
      container.append(empty);
    }
    return null;
  }
}

function hasDirectText(node) {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 3 && child.data.trim()) return true;
  }
  return false;
}

// 逐层合成实际底色。显式指定深灰文字的通知和白底卡片可以出现在同一封信中。
function applyMailSurfaceTheme(doc, originals) {
  const paper = { r: 27, g: 32, b: 44 };
  const backgrounds = new Map();
  const changes = [];
  const inherited = new Set();
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_ELEMENT);
  for (let node = doc.body; node; node = walker.nextNode()) {
    if (node.tagName === 'STYLE') continue;
    const css = getComputedStyle(node);
    const parent = backgrounds.get(node.parentElement) || paper;
    const bg = parseRgbaColor(css.backgroundColor);
    const surface = bg?.a ? blend(bg, parent) : parent;
    backgrounds.set(node, surface);
    if (inherited.has(node.parentElement)) inherited.add(node);
    if (!hasDirectText(node)) continue;
    const fg = parseRgbaColor(css.color);
    if (!fg?.a) continue;
    const base = relativeLuminance(surface);
    const contrast = color => {
      const value = relativeLuminance(color);
      return (Math.max(base, value) + 0.05) / (Math.min(base, value) + 0.05);
    };
    let color = css.color;
    if (contrast(blend(fg, surface)) < 4.5) {
      const blue = node.closest('a') || fg.b > fg.r + 45;
      const preferred = blue ? '#8ab4ff' : '#e6eaf2';
      const rgb = blue ? {r:138,g:180,b:255} : {r:230,g:234,b:242};
      color = contrast(rgb) >= 4.5 ? preferred : base > 0.179 ? '#000' : '#fff';
      inherited.add(node);
    } else if (!inherited.has(node)) continue;
    changes.push([node, color]);
  }
  // 先读后写，避免父元素改色影响嵌套按钮和浅色区块的测量。
  for (const [node, color] of changes) {
    originals.set(node, [node.style.color, node.style.getPropertyPriority('color')]);
    node.style.setProperty('color', color, 'important');
  }
}

function blend(front, back) {
  const mix = key => front[key] * front.a + back[key] * (1 - front.a);
  return { r: mix('r'), g: mix('g'), b: mix('b') };
}

function parseRgbaColor(value) {
  const match = String(value || '').match(/^rgba?\(([^)]+)\)$/);
  if (!match) return null;
  const raw = match[1].trim();
  const parts = raw.includes(',')
    ? raw.split(',').map((item) => Number.parseFloat(item))
    : raw.replace('/', ' ').trim().split(/\s+/).map((item) => {
        const num = Number.parseFloat(item);
        return item.endsWith('%') ? num / 100 : num;
      });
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

export function normalizeMailLinks(doc) {
  if (!doc) return;
  for (const anchor of doc.querySelectorAll('a[href]')) {
    let href = (anchor.getAttribute('href') || '').trim();
    if (/^\/\/[^/]/.test(href)) {
      href = 'https:' + href;
      anchor.setAttribute('href', href);
    }
    const lower = href.toLowerCase();
    if (lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('mailto:')) {
      anchor.setAttribute('target', '_blank');
      anchor.setAttribute('rel', 'noopener noreferrer');
    } else {
      anchor.removeAttribute('href');
      anchor.removeAttribute('target');
      anchor.removeAttribute('rel');
    }
  }
}

/** 纯文本正文：保留换行，并把 http(s) 链接渲染为可点击链接。 */
export function renderPlainTextBody(container, text) {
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

function buildMailDocument(html, size, dark, { remote = true, lang = 'zh' } = {}) {
  const imgSrc = remote ? 'data: https: http:' : 'data:';
  const csp = `default-src 'none'; script-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; style-src 'unsafe-inline'; img-src ${imgSrc};`;
  const docLang = lang === 'en' ? 'en' : 'zh-CN';
  return `<!doctype html><html lang="${docLang}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><style>
html,body{margin:0;padding:0;background:transparent;}
/* 纵向滚动由外层阅读区负责，避免内层滚动条反复改变换行宽度。 */
html,body{height:auto!important;min-height:0!important;}
html{overflow-y:hidden!important;color-scheme:${dark === null ? 'light dark' : dark ? 'dark' : 'light'};background:${dark === false ? '#fff' : 'transparent'};}
body{display:flow-root;min-width:0;max-width:100%;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-size:${size}px;line-height:1.7;color:#1d2431;overflow-wrap:break-word;}
img{max-width:100%;height:auto;}
img.mail-image.is-pending{background-color:#eef1f6;border-radius:4px;}
/* 仅在邮件超出阅读区时缩放，保留邮件自己的间距、边框与表格布局。 */
table{max-width:100%;}
html.mail-fit :is(body,div,center,table,img,pre,figure){
  min-width:0!important;max-width:100%;box-sizing:border-box;
}
html.mail-fit :is(td,th){min-width:0!important;overflow-wrap:anywhere;}
html.mail-fit table[data-mail-fit]{width:100%!important;}
html.mail-fit img{height:auto!important;}
td,th{overflow-wrap:break-word;}
pre{white-space:pre-wrap;overflow-wrap:break-word;}
@media (max-width:600px){
  html,body{max-width:100%!important;}
  img{height:auto!important;}
  td,th{overflow-wrap:anywhere;}
}
a{color:#2563eb;}
blockquote{margin:8px 0;padding-left:12px;border-left:3px solid #d6dbe5;color:#5a6377;}
@media ${dark === null ? '(prefers-color-scheme: dark)' : dark ? 'all' : 'not all'}{body{color:#e6eaf2;}a{color:#8ab4ff;}blockquote{border-left-color:#3a4557;color:#a7b0c0;}img.mail-image.is-pending{background-color:#2a3242;}}
</style></head><body>${html}</body></html>`;
}
