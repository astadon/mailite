import { splitLinks } from './linkify.js';

// 文字立即可读，图片按原有策略自动请求。缩放或图片到达时每帧最多测量一次。
export function renderHtmlBody(container, html, fallbackText) {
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
  const cleanup = () => {
    controller.abort();
    observer?.disconnect();
    if (frame != null) cancelAnimationFrame(frame);
  };
  try {
    const doc = iframe.contentDocument;
    if (!doc) throw new Error('无法创建邮件正文容器');
    doc.open();
    doc.write(buildMailDocument(html));
    doc.close();
    // WebKit 禁止沙箱文档执行点击监听器。保留原生链接，由桌面导航代理处理。
    let lastWidth = 0;
    let lastHeight = 0;
    const resize = () => {
      frame = null;
      if (controller.signal.aborted || !iframe.isConnected || !doc.body) return;
      // 文档根节点的 scrollHeight 不会小于旧视口高度。直接测量正文，窗口变宽后也能收缩。
      fitWideMailContent(doc);
      const height = Math.max(80, doc.body.scrollHeight);
      const width = doc.body.clientWidth;
      if (height === lastHeight && width === lastWidth) return;
      if (height !== lastHeight) iframe.style.height = height + 'px';
      lastHeight = height;
      lastWidth = width;
      applyMailSurfaceTheme(doc);
    };
    const schedule = () => {
      if (frame == null && !controller.signal.aborted) frame = requestAnimationFrame(resize);
    };
    const settle = event => {
      const image = event.target;
      if (image.tagName !== 'IMG') return;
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
      observer = new ResizeObserver(schedule);
      observer.observe(doc.body);
    } else {
      window.addEventListener('resize', schedule, { signal: controller.signal });
    }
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
      for (const y of [Math.min(30, height / 2), 120, 280, 520, 720]) {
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

/**
 * 营销邮件经常使用 600/640px 固定宽度表格。Gmail 会在窄窗口中将其压到
 * 阅读区宽度，桌面端也会保留原始宽度。只有检测到实际溢出时才改写，避免
 * 破坏原邮件在宽屏下的布局。
 */
function fitWideMailContent(doc) {
  const body = doc.body;
  if (!body) return;
  const available = body.clientWidth;
  if (!available) return;
  for (const element of body.querySelectorAll('table, img, pre, figure')) {
    const width = element.getBoundingClientRect().width;
    if (width > available + 2) {
      if (!element.dataset.mailOriginalWidth) {
        element.dataset.mailOriginalWidth = element.style.width;
        element.dataset.mailOriginalMaxWidth = element.style.maxWidth;
      }
      element.style.maxWidth = '100%';
      if (element.tagName === 'TABLE') element.style.width = '100%';
      continue;
    }
    if (element.dataset.mailOriginalWidth === undefined) continue;
    element.style.width = element.dataset.mailOriginalWidth;
    element.style.maxWidth = element.dataset.mailOriginalMaxWidth;
    delete element.dataset.mailOriginalWidth;
    delete element.dataset.mailOriginalMaxWidth;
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

function buildMailDocument(html) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><style>
html,body{margin:0;padding:0;background:transparent;}
/* 纵向滚动由外层阅读区负责，避免内层滚动条反复改变换行宽度。 */
html{overflow-y:hidden;}
body{display:flow-root;min-width:0;max-width:100%;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-size:14.5px;line-height:1.7;color:#1d2431;overflow-wrap:break-word;}
img{max-width:100%;height:auto;}
img.mail-image.is-pending{background-color:#eef1f6;border-radius:4px;}
/* 仅在邮件超出阅读区时缩放，保留邮件自己的间距、边框与表格布局。 */
table{max-width:100%;}
td,th{overflow-wrap:break-word;}
pre{white-space:pre-wrap;overflow-wrap:break-word;}
@media (max-width:600px){
  html,body{width:100%!important;max-width:100%!important;overflow-x:hidden!important;}
  table{max-width:100%!important;}
  img{max-width:100%!important;height:auto!important;}
  td,th{overflow-wrap:anywhere;}
}
a{color:#2563eb;}
blockquote{margin:8px 0;padding-left:12px;border-left:3px solid #d6dbe5;color:#5a6377;}
@media (prefers-color-scheme: dark){body{color:#e6eaf2;}a{color:#8ab4ff;}blockquote{border-left-color:#3a4557;color:#a7b0c0;}img.mail-image.is-pending{background-color:#2a3242;}}
html.mail-light body{color:#1d2431;}
html.mail-light a{color:#2563eb;}
html.mail-light blockquote{border-left-color:#d6dbe5;color:#5a6377;}
</style></head><body>${html}</body></html>`;
}
