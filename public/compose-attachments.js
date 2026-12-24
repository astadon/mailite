import { formatSize } from './mail-format.js';

const MAX_FILES = 3;
const MAX_BYTES = 10 * 1024 * 1024;

/** 写信窗口独立持有原始 File，只有确认发送时才交给浏览器上传。 */
export function createAttachmentPicker(overlay, modal, { attachmentKind, createPaperclipIcon, createSvgIcon }) {
  const files = [];
  const picker = document.createElement('section');
  picker.className = 'attachment-picker';
  picker.setAttribute('aria-label', '附件');

  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.className = 'attachment-input';
  input.hidden = true;
  input.setAttribute('aria-label', '选择附件');

  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'btn ghost small attachment-add';
  add.append(createPaperclipIcon(), '添加附件');
  add.addEventListener('click', () => input.click());

  const hint = document.createElement('span');
  hint.className = 'attachment-drop-hint';
  hint.setAttribute('role', 'status');
  const head = document.createElement('div');
  head.className = 'attachment-head';
  head.append(add, hint);

  const list = document.createElement('ul');
  list.className = 'picked-attachments';
  const warning = document.createElement('p');
  warning.className = 'field-error';
  warning.setAttribute('role', 'alert');
  warning.hidden = true;
  picker.append(input, head, list, warning);

  const totalBytes = () => files.reduce((sum, file) => sum + file.size, 0);
  function update(message = '') {
    const total = totalBytes();
    add.disabled = files.length >= MAX_FILES || total >= MAX_BYTES;
    hint.textContent = files.length
      ? `${files.length} / ${MAX_FILES} 个附件 · ${formatSize(total)} / 10 MB`
      : `也可拖入文件 · 最多 ${MAX_FILES} 个，共 10 MB`;
    warning.hidden = !message;
    warning.textContent = message;
  }

  function appendFile(file) {
    const item = document.createElement('li');
    item.className = 'picked-attachment';
    const kind = attachmentKind(file.type, file.name);
    const icon = document.createElement('span');
    icon.className = `attachment-icon small tone-${kind.tone}`;
    icon.textContent = kind.short;
    icon.setAttribute('aria-hidden', 'true');

    const text = document.createElement('span');
    text.className = 'picked-text';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = name.title = file.name;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = `${kind.label} · ${formatSize(file.size)}`;
    text.append(name, meta);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.setAttribute('aria-label', `移除附件 ${file.name}`);
    remove.title = '移除附件';
    remove.append(createSvgIcon(['M6 6l12 12', 'M18 6 6 18'], 14));
    remove.addEventListener('click', () => {
      const next = item.nextElementSibling || item.previousElementSibling;
      files.splice(files.indexOf(file), 1);
      item.remove();
      update();
      (next?.querySelector('button') || add).focus();
    });
    item.append(icon, text, remove);
    list.append(item);
    files.push(file);
  }

  function addFiles(incoming) {
    if (picker.closest('[inert]')) return;
    const skipped = new Set();
    for (const file of incoming) {
      if (files.length >= MAX_FILES) {
        skipped.add(`最多添加 ${MAX_FILES} 个附件，已跳过多余文件。`);
        break;
      }
      if (!file.size) skipped.add('已跳过空文件。');
      else if (files.some(item => item.name === file.name && item.size === file.size &&
          item.lastModified === file.lastModified)) skipped.add('已跳过同名、大小和修改时间相同的文件。');
      else if (totalBytes() + file.size > MAX_BYTES) skipped.add('已跳过会使总大小超过 10 MB 的文件。');
      else appendFile(file);
    }
    update([...skipped].join(' '));
    picker.scrollIntoView({ block: 'nearest' });
  }
  input.addEventListener('change', () => {
    if (input.files.length) addFiles(input.files);
    input.value = '';
  });

  // 仅接管文件拖放。弹窗外的遮罩阻止浏览器打开文件，不把误投的文件加入邮件。
  const hasFiles = event => Array.from(event.dataTransfer?.types || []).includes('Files');
  const canDrop = event => modal.contains(event.target) && !picker.closest('[inert]');
  for (const type of ['dragenter', 'dragover']) {
    overlay.addEventListener(type, event => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      const accept = canDrop(event);
      event.dataTransfer.dropEffect = accept ? 'copy' : 'none';
      modal.classList.toggle('is-dragover', accept);
    });
  }
  overlay.addEventListener('dragleave', event => {
    if (!modal.contains(event.relatedTarget)) modal.classList.remove('is-dragover');
  });
  overlay.addEventListener('drop', event => {
    modal.classList.remove('is-dragover');
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (canDrop(event)) addFiles(event.dataTransfer.files);
  });
  update();
  return { picker, files, addFiles };
}
