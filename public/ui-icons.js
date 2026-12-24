import { ui } from './interface-language.js';

export const SVG_NS = 'http://www.w3.org/2000/svg';

export const AVATAR_COLORS = [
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
export function avatarColor(seedText) {
  let hash = 0;
  for (const char of String(seedText || '')) {
    hash = (hash * 31 + (char.codePointAt(0) || 0)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

/** 创建圆形头像：显示名称首字符，颜色由名称或邮箱稳定生成。 */
export function createAvatar(label, seedText, extraClass = '') {
  const avatar = document.createElement('span');
  avatar.className = `avatar ${extraClass}`.trim();
  avatar.style.setProperty('--avatar-bg', avatarColor(seedText || label));
  const first = [...String(label || '').trim()][0] || '?';
  avatar.textContent = first.toUpperCase();
  avatar.setAttribute('aria-hidden', 'true');
  return avatar;
}

export const FOLDER_ICON_PATHS = {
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

export const DEFAULT_FOLDER_ICON = [
  'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z',
];

const PAPERCLIP_PATH = [
  'M21.4 11.6l-8.5 8.5a6 6 0 0 1-8.5-8.5l8.5-8.5a4 4 0 0 1 5.7 5.7l-8.5 8.5a2 2 0 0 1-2.8-2.8l7.8-7.8',
];

/** 创建内联 SVG 描边图标，避免引入外部资源。 */
export function createSvgIcon(paths, size = 16) {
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

/** 列表中的回形针附件图标（内联 SVG，不引入外部资源）。 */
export function createPaperclipIcon() {
  return createSvgIcon(PAPERCLIP_PATH, 13);
}

/** 文件夹图标：收件箱、已发送等特殊文件夹使用专属图标，其余为通用文件夹。 */
export function createFolderIcon(folder) {
  const special = typeof folder?.specialUse === 'string' ? folder.specialUse.toLowerCase() : '';
  const paths =
    FOLDER_ICON_PATHS[special] ||
    (folder?.path === 'INBOX' ? FOLDER_ICON_PATHS['\\inbox'] : DEFAULT_FOLDER_ICON);
  const svg = createSvgIcon(paths);
  svg.classList.add('folder-icon');
  return svg;
}

export const ACTION_ICON_PATHS = {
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
export function createIconButton(
  paths,
  { ariaLabel, title, action, href, danger = false, filled = false } = {},
) {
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
