import { attachmentUrl } from './api.js';
import { formatSize } from './mail-format.js';
import { ACTION_ICON_PATHS, createIconButton } from './ui-icons.js';
import { makeButton } from './modal-ui.js';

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

let previewTitleCounter = 0;

export function attachmentKind(contentType, filename) {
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

export function previewKind(contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (IMAGE_PREVIEW_TYPES.has(type)) return 'image';
  if (TEXT_PREVIEW_TYPES.has(type)) return 'text';
  return '';
}

export function createAttachmentsSection(attachments, message, state) {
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
      index,
      part: attachment.part,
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
        index: String(index),
        part: attachment.part || '',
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

export function createAttachmentPreviewer({ state, showModal, closeModal, toast }) {
  let previewController = null;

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
    heading.id = `preview-title-${++previewTitleCounter}`;
    heading.textContent = filename;
    modal.setAttribute('aria-labelledby', heading.id);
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

  return async function previewAttachment({ folder, uid, index, part, filename, contentType, size }) {
    const kind = previewKind(contentType);
    if (!kind) return;
    if (size > MAX_PREVIEW_BYTES) {
      toast('附件超过 1MB，请下载后查看。', 'error');
      return;
    }

    previewController?.abort();
    const controller = new AbortController();
    previewController = controller;
    const accountId = state.currentAccountId;
    const url = attachmentUrl(accountId, {
      folder,
      uid,
      index,
      part,
      validity: state.currentMessage?.validity,
    });
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      if (controller.signal.aborted || state.currentAccountId !== accountId || state.selectedUid !== uid) {
        return;
      }
      if (blob.size > MAX_PREVIEW_BYTES) {
        toast('附件超过 1MB，请下载后查看。', 'error');
        return;
      }

      if (kind === 'image') {
        const objectUrl = URL.createObjectURL(
          new Blob([blob], { type: contentType.split(';')[0].trim() }),
        );
        openAttachmentPreview({ kind, filename, url, objectUrl });
      } else {
        let text = await blob.text();
        if (controller.signal.aborted || state.currentAccountId !== accountId || state.selectedUid !== uid) {
          return;
        }
        let truncated = false;
        if (text.length > MAX_TEXT_PREVIEW_CHARS) {
          text = text.slice(0, MAX_TEXT_PREVIEW_CHARS);
          truncated = true;
        }
        openAttachmentPreview({ kind, filename, url, text, truncated });
      }
    } catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted) return;
      toast(`附件预览失败：${error.message}`, 'error');
    } finally {
      if (previewController === controller) previewController = null;
    }
  };
}
