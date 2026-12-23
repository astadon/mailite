import crypto from 'node:crypto';

import sanitizeHtml from 'sanitize-html';

/** 生成本进程使用的 CSRF 令牌。 */
export function generateCsrfToken() {
  return crypto.randomBytes(32).toString('hex');
}

/** 常量时间比较，避免令牌被时序侧信道猜测。 */
export function tokensMatch(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** 仅允许来自本机实际端口的来源；无 Origin 的请求交给 CSRF 令牌把关。 */
export function isAllowedOrigin(origin, port) {
  if (!origin) return true;
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

const BLOCKED_IMAGE_PLACEHOLDER =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const SPACING_VALUE = /^-?\d+(\.\d+)?(px|pt|em|rem|%)?(\s+-?\d+(\.\d+)?(px|pt|em|rem|%)?){0,3}$/i;
const COLOR_VALUE = [
  /^#[0-9a-f]{3,8}$/i,
  /^[a-z]{3,20}$/i,
  /^rgba?\(\s*[\d\s.,%]+\)$/i,
  /^hsla?\(\s*[\d\s.,%]+\)$/i,
];
const BACKGROUND_VALUE = [
  /^none$/i,
  /^transparent$/i,
  /^#[0-9a-f]{3,8}$/i,
  /^[a-z]{3,20}$/i,
  /^rgba?\(\s*[\d\s.,%]+\)$/i,
  /^hsla?\(\s*[\d\s.,%]+\)$/i,
  /^linear-gradient\([^(){};]{1,300}\)$/i,
  /^radial-gradient\([^(){};]{1,300}\)$/i,
];
const BACKGROUND_IMAGE_VALUE = [
  /^none$/i,
  /^linear-gradient\([^(){};]{1,300}\)$/i,
  /^radial-gradient\([^(){};]{1,300}\)$/i,
];
const BORDER_VALUE = /^(\d+(\.\d+)?(px|pt|em|rem)?\s+)?(none|solid|dashed|dotted|double)(\s+(#[0-9a-f]{3,8}|[a-z]{3,20}))?$/i;

const ALLOWED_STYLES = {
  '*': {
    color: COLOR_VALUE,
    'background-color': COLOR_VALUE,
    background: BACKGROUND_VALUE,
    'background-image': BACKGROUND_IMAGE_VALUE,
    'font-size': [/^\d+(\.\d+)?(px|pt|em|rem|%)$/i, /^(xx-small|x-small|small|medium|large|x-large|xx-large)$/i],
    'font-weight': [/^(normal|bold|bolder|lighter|[1-9]00)$/i],
    'font-family': [/^[a-z0-9\s,'"\-]+$/i],
    'font-style': [/^(normal|italic|oblique)$/i],
    'font-variant': [/^(normal|small-caps)$/i],
    'letter-spacing': [SPACING_VALUE],
    'word-spacing': [SPACING_VALUE],
    'text-transform': [/^(none|capitalize|uppercase|lowercase)$/i],
    display: [/^(block|inline|inline-block|table|table-row|table-cell|flex|none)$/i],
    'box-sizing': [/^(border-box|content-box)$/i],
    'table-layout': [/^(auto|fixed)$/i],
    'border-collapse': [/^(collapse|separate)$/i],
    'border-spacing': [SPACING_VALUE],
    'text-align': [/^(left|right|center|justify|start|end)$/i],
    'text-decoration': [/^(none|underline|line-through|overline)(\s+(underline|line-through|overline))*$/i],
    'line-height': [/^\d+(\.\d+)?(px|pt|em|rem|%)?$/i, /^normal$/i],
    'white-space': [/^(normal|nowrap|pre|pre-wrap|pre-line)$/i],
    'word-break': [/^(normal|break-all|keep-all|break-word)$/i],
    'vertical-align': [/^(baseline|sub|super|top|text-top|middle|bottom|text-bottom)$/i, SPACING_VALUE],
    margin: [SPACING_VALUE],
    'margin-top': [SPACING_VALUE],
    'margin-right': [SPACING_VALUE],
    'margin-bottom': [SPACING_VALUE],
    'margin-left': [SPACING_VALUE],
    padding: [SPACING_VALUE],
    'padding-top': [SPACING_VALUE],
    'padding-right': [SPACING_VALUE],
    'padding-bottom': [SPACING_VALUE],
    'padding-left': [SPACING_VALUE],
    border: [BORDER_VALUE],
    'border-top': [BORDER_VALUE],
    'border-right': [BORDER_VALUE],
    'border-bottom': [BORDER_VALUE],
    'border-left': [BORDER_VALUE],
    'border-color': COLOR_VALUE,
    'border-style': [/^(none|solid|dashed|dotted|double)$/i],
    'border-width': [/^\d+(\.\d+)?(px|pt|em|rem)$/i],
    'border-radius': [SPACING_VALUE],
    width: [SPACING_VALUE],
    height: [SPACING_VALUE],
    'max-width': [SPACING_VALUE],
    'min-width': [SPACING_VALUE],
    'max-height': [SPACING_VALUE],
    'text-indent': [SPACING_VALUE],
    direction: [/^(ltr|rtl|inherit)$/i],
    opacity: [/^(0|0?\.\d+|1)$/i],
  },
};

const ALLOWED_TAGS = [
  'p', 'div', 'span', 'br', 'hr', 'a', 'img', 'style',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup', 'col',
  'ul', 'ol', 'li', 'strong', 'em', 'b', 'i', 'u', 's', 'del', 'strike', 'small',
  'sub', 'sup', 'blockquote', 'pre', 'code', 'center', 'font', 'figure', 'figcaption',
  'dl', 'dt', 'dd', 'address', 'q',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
];

const ALLOWED_ATTRIBUTES = {
  a: ['href', 'title', 'target', 'rel', 'style', 'name'],
  img: ['src', 'alt', 'title', 'width', 'height', 'style', 'align', 'border', 'hspace', 'vspace'],
  table: ['border', 'cellpadding', 'cellspacing', 'width', 'height', 'align', 'valign', 'bgcolor', 'role', 'style'],
  td: ['colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'bgcolor', 'role', 'style'],
  th: ['colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'bgcolor', 'role', 'style'],
  col: ['span', 'width', 'style'],
  colgroup: ['span', 'width', 'style'],
  font: ['color', 'face', 'size', 'style'],
  blockquote: ['cite', 'style'],
  ol: ['start', 'type', 'style'],
  ul: ['type', 'style'],
  li: ['value', 'style'],
  '*': ['style', 'class', 'id', 'role', 'dir', 'lang'],
};

function sanitizeEmbeddedCss(value) {
  // 内联样式继续使用 allowedStyles。邮件内嵌 CSS 只允许排版规则，禁止外链、脚本表达式和固定定位。
  return String(value || '')
    .replace(/@import[\s\S]*?(?:;|\})/gi, '')
    .replace(/@(?:keyframes|font-face)[\s\S]*?\}/gi, '')
    .replace(/url\s*\([^)]*\)/gi, 'none')
    .replace(/expression\s*\([^)]*\)/gi, 'none')
    .replace(/-moz-binding\s*:[^;]+;?/gi, '')
    .replace(/behavior\s*:[^;]+;?/gi, '')
    .replace(/position\s*:[^;}]*(?:;|(?=\}))/gi, '')
    .replace(/(?:^|[;{\s])(content|counter-reset|counter-increment)\s*:[^;}]*/gi, '')
    .slice(0, 120_000);
}

function isSafeHref(value) {
  return /^(https?:\/\/|mailto:)/i.test(String(value || '').trim());
}

function isSafeImageSrc(value) {
  const src = String(value || '').trim();
  return (
    /^https?:/i.test(src) ||
    /^cid:[^<>\s]+$/i.test(src) ||
    /^data:image\/(png|jpe?g|gif|webp|bmp);base64,[a-z0-9+/=\s]+$/i.test(src)
  );
}

/**
 * 消毒邮件 HTML：移除脚本/事件属性/危险链接，允许有限样式。
 * 默认把远程图片替换为占位并返回阻止数量。
 */
export function sanitizeMailHtml(html, { allowRemoteImages = false } = {}) {
  if (typeof html !== 'string' || html.trim() === '') {
    return { html: '', blockedRemoteImages: 0 };
  }

  let blockedRemoteImages = 0;
  const prepared = html.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_, css) => `<style>${sanitizeEmbeddedCss(css)}</style>`);
  const clean = sanitizeHtml(prepared, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: ALLOWED_ATTRIBUTES,
    allowedSchemes: ['http', 'https', 'mailto', 'data', 'cid'],
    allowedSchemesByTag: {
      a: ['http', 'https', 'mailto'],
      img: ['http', 'https', 'data', 'cid'],
    },
    allowedStyles: ALLOWED_STYLES,
    // 保留营销邮件常用的 class/id 和嵌入式媒体查询，style 标签内容会单独净化。
    allowVulnerableTags: true,
    transformTags: {
      a: (tagName, attribs) => {
        const next = { ...attribs };
        if (/^\/\/[^/]/.test(next.href?.trim())) next.href = 'https:' + next.href.trim();
        if (isSafeHref(next.href)) {
          next.href = String(next.href).trim();
          next.target = '_blank';
          next.rel = 'noopener noreferrer';
        } else {
          delete next.href;
          delete next.target;
          delete next.rel;
        }
        return { tagName, attribs: next };
      },
      img: (tagName, attribs) => {
        const next = { ...attribs };
        const src = String(next.src || '').trim();
        if (/^https?:/i.test(src) && !allowRemoteImages) {
          blockedRemoteImages += 1;
          next.src = BLOCKED_IMAGE_PLACEHOLDER;
        } else if (isSafeImageSrc(src)) {
          next.src = src;
        } else {
          delete next.src;
        }
        return { tagName, attribs: next };
      },
    },
  });

  return { html: clean, blockedRemoteImages };
}

/** 仅保留文件名本身，去掉路径、控制字符与危险符号。 */
export function sanitizeAttachmentFilename(name) {
  let value = String(name ?? '').replace(/\\/g, '/');
  value = value.split('/').filter(Boolean).pop() || '';
  value = value.replace(/[\u0000-\u001f\u007f]/g, '');
  value = value.replace(/["<>]/g, '_').trim();
  if (!value || value === '.' || value === '..') return 'attachment';
  if (value.length > 150) {
    const dot = value.lastIndexOf('.');
    const extension = dot > 0 && value.length - dot <= 12 ? value.slice(dot) : '';
    value = value.slice(0, 150 - extension.length) + extension;
  }
  return value;
}

/** 构造同时兼容 ASCII 与中文文件名的 Content-Disposition。 */
export function buildContentDisposition(name) {
  const safe = sanitizeAttachmentFilename(name);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'attachment';
  const encoded = encodeURIComponent(safe).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
