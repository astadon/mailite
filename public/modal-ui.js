import { ui, localize } from './interface-language.js';

let fieldCounter = 0;

export function makeButton(label, className, options = {}) {
  const button = document.createElement('button');
  button.type = options.type || 'button';
  if (className) button.className = className;
  if (label) button.textContent = ui(label);
  if (options.action) button.dataset.action = options.action;
  if (options.ariaLabel) button.setAttribute('aria-label', options.ariaLabel);
  if (options.title) button.title = options.title;
  if (options.dataset) Object.assign(button.dataset, options.dataset);
  return button;
}

export function createInput(type, attributes = {}) {
  const input = document.createElement('input');
  input.type = type;
  for (const [key, value] of Object.entries(attributes)) {
    if (key === 'min' || key === 'max') input[key] = value;
    else input.setAttribute(key, value);
  }
  return input;
}

export function createCheckbox(labelText) {
  const wrapper = document.createElement('label');
  wrapper.className = 'checkbox-field';
  const input = document.createElement('input');
  input.type = 'checkbox';
  const span = document.createElement('span');
  span.textContent = labelText;
  wrapper.append(input, span);
  return wrapper;
}

export function createField({ label, input, optional = false, hint = '' }) {
  const field = document.createElement('div');
  field.className = 'field';

  const id = input.id || `mailite-field-${++fieldCounter}`;
  if ('id' in input) input.id = id;

  const labelNode = document.createElement('label');
  labelNode.className = 'field-label';
  labelNode.htmlFor = id;
  labelNode.textContent = label;
  if (optional) {
    const note = document.createElement('span');
    note.className = 'optional';
    note.textContent = '（可选）';
    labelNode.append(note);
  }

  field.append(labelNode, input);
  if (hint) {
    const hintNode = document.createElement('p');
    hintNode.className = 'field-hint';
    hintNode.textContent = hint;
    field.append(hintNode);
  }
  return field;
}

/** 在字段下方显示或清除校验错误。 */
export function setFieldError(field, message) {
  field.classList.toggle('has-error', Boolean(message));
  const current = field.querySelector('.field-error');
  if (current || message) {
    const control = field.querySelector('input, textarea, select');
    if (message) control?.setAttribute('aria-invalid', 'true');
    else control?.removeAttribute('aria-invalid');
  }
  if (!message) {
    current?.remove();
    return;
  }
  if (current) {
    current.textContent = message;
    return;
  }
  const node = document.createElement('p');
  node.className = 'field-error';
  node.setAttribute('role', 'alert');
  node.textContent = message;
  field.append(node);
}

export function createModalManager({ els, prefs, onOpen, onAllClosed }) {
  const modalStack = [];
  let toastId = 0;

  function restoreModalFocus(node) {
    if (node && node !== document.body && node.isConnected) {
      requestAnimationFrame(() => {
        const top = modalStack.at(-1)?.overlay;
        if (node.isConnected && (!top || top.contains(node)) && document.activeElement === document.body) {
          node.focus();
        }
      });
    }
  }

  function finalizeModal(entry) {
    entry.overlay.remove();
    if (!modalStack.length && els.app) els.app.inert = false;
    entry.onClose?.();
    if (!modalStack.length) onAllClosed?.();
    restoreModalFocus(entry.returnFocus);
  }

  function showModal(overlay, { onClose, canClose } = {}) {
    overlay.addEventListener('mousedown', (event) => {
      if (event.target !== overlay) return;
      if (canClose && !canClose()) return;
      closeModal(overlay);
    });
    // Tab 键在弹窗内循环，避免焦点跑到背后的页面上。
    overlay.addEventListener('keydown', (event) => {
      if (event.key !== 'Tab') return;
      const modal = overlay.querySelector('.modal') || overlay;
      const focusables = Array.from(
        modal.querySelectorAll(
          'button, [href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(
        (node) =>
          node.tabIndex >= 0 &&
          !node.disabled &&
          !node.closest('[inert]') &&
          node.getClientRects().length > 0,
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!modal.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
    if (prefs.language === 'en' && !overlay.querySelector('.settings')) localize(overlay);
    els.modalRoot.append(overlay);
    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    onOpen?.();
    if (els.app) els.app.inert = true;
    modalStack.push({ overlay, onClose, canClose, returnFocus });
    // 优先聚焦第一个可输入字段，其次才退到按钮（关闭按钮不再抢占初始焦点）。
    const focusTarget =
      overlay.querySelector('[data-autofocus]') ||
      overlay.querySelector('input:not([type="hidden"]), textarea, select') ||
      overlay.querySelector('button, [href]');
    requestAnimationFrame(() => {
      if (modalStack.at(-1)?.overlay === overlay && !overlay.contains(document.activeElement)) {
        focusTarget?.focus();
      }
    });
  }

  function closeModal(overlay) {
    const index = modalStack.findIndex((entry) => entry.overlay === overlay);
    if (index === -1) {
      overlay.remove();
      return;
    }
    const [entry] = modalStack.splice(index, 1);
    finalizeModal(entry);
  }

  function dismissTopModal() {
    const entry = modalStack[modalStack.length - 1];
    if (!entry) return false;
    if (entry.canClose && !entry.canClose()) return true;
    modalStack.pop();
    finalizeModal(entry);
    return true;
  }

  function confirmDialog({ title, message, confirmText = '确定', cancelText = '取消', danger = false }) {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      const modal = document.createElement('div');
      modal.className = 'modal narrow';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');

      const header = document.createElement('div');
      header.className = 'modal-header';
      const heading = document.createElement('h2');
      heading.id = `confirm-title-${++fieldCounter}`;
      heading.textContent = title;
      modal.setAttribute('aria-labelledby', heading.id);
      const close = makeButton('✕', 'modal-close', { ariaLabel: '关闭确认窗口' });
      header.append(heading, close);

      const body = document.createElement('div');
      body.className = 'modal-body';
      const text = document.createElement('p');
      text.className = 'confirm-message';
      text.textContent = message;
      body.append(text);

      const footer = document.createElement('div');
      footer.className = 'modal-footer';
      const cancel = makeButton(cancelText, 'btn ghost');
      const confirm = makeButton(confirmText, danger ? 'btn danger' : 'btn primary');
      footer.append(cancel, confirm);

      modal.append(header, body, footer);
      overlay.append(modal);

      let result = false;
      const finish = (value) => {
        result = value;
        closeModal(overlay);
      };

      close.addEventListener('click', () => finish(false));
      cancel.addEventListener('click', () => finish(false));
      confirm.addEventListener('click', () => finish(true));

      showModal(overlay, { onClose: () => resolve(result) });
      requestAnimationFrame(() => cancel.focus());
    });
  }

  function toast(message, type = 'info', { actionLabel = '', onAction = null, duration } = {}) {
    const node = document.createElement('div');
    node.className = `toast ${type}`;
    const text = document.createElement('span');
    text.className = 'toast-text';
    text.textContent = ui(message);
    node.append(text);

    let timer = null;
    if (actionLabel && typeof onAction === 'function') {
      const action = makeButton(actionLabel, 'toast-action', { ariaLabel: actionLabel });
      action.addEventListener('click', async () => {
        if (action.disabled) return;
        action.disabled = true;
        clearTimeout(timer);
        try {
          await onAction();
          node.remove();
        } catch (error) {
          node.remove();
          toast(`${actionLabel}失败：${error.message}`, 'error');
        }
      });
      node.append(action);
    }

    node.dataset.toastId = String(++toastId);
    els.toasts.append(node);
    timer = setTimeout(() => {
      node.remove();
    }, duration ?? (type === 'error' ? 5200 : 3200));
  }

  return {
    confirmDialog,
    showModal,
    closeModal,
    dismissTopModal,
    toast,
    hasOpenModal: () => modalStack.length > 0,
  };
}
