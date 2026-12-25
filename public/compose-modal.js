import { api, attachmentUrl } from './api.js';
import { ui } from './interface-language.js';
import { createAttachmentPicker } from './compose-attachments.js';
import { createPaperclipIcon, createSvgIcon } from './ui-icons.js';
import {
  addressStrings,
  uniqueAddressStrings,
  prefixSubject,
  buildReplyQuote,
} from './mail-format.js';
import { parseRecipientText, validateRecipients } from './contacts.js';
import { attachRecipientAutocomplete } from './contacts-store.js';

function currentAccountSignature(state, prefs, id = state.currentAccountId) {
  return state.accounts.find((a) => a.id === id)?.signature?.trim() || prefs.signature.trim();
}

function composeBodyWithSignature(message, mode, state, prefs) {
  const quote = prefs.quote || mode === 'forward' ? buildReplyQuote(message, mode) : '';
  const signature = prefs.signReply && currentAccountSignature(state, prefs);
  return signature ? signature + '\n\n' + quote.trimStart() : quote;
}

function currentAccountEmail(state) {
  const account = state.accounts.find((item) => item.id === state.currentAccountId);
  return typeof account?.email === 'string' ? account.email : '';
}

export function openCompose({ replyTo = null, mode = 'new' } = {}, ctx) {
  const {
    isMac,
    state,
    prefs,
    makeButton,
    createField,
    createInput,
    setFieldError,
    attachmentKind,
    showModal,
    closeModal,
    confirmDialog,
    toast,
    loadContacts,
    rememberContacts,
  } = ctx;

  const accountId =
    !replyTo && state.accounts.some((a) => a.id === prefs.sender)
      ? prefs.sender
      : state.currentAccountId;
  if (!state.currentAccountId) {
    toast('请先添加账户。', 'error');
    return;
  }

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal compose-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'compose-title');

  const header = document.createElement('div');
  header.className = 'modal-header';
  const title = document.createElement('h2');
  title.id = 'compose-title';
  title.textContent = replyTo
    ? { reply: '回复邮件', 'reply-all': '全部回复', forward: '转发邮件' }[mode] || '回复邮件'
    : '写新邮件';
  const sender = document.createElement('span');
  sender.className = 'compose-sender';
  sender.textContent = state.accounts.find((a) => a.id === accountId)?.email || '';
  sender.title = `发件人：${sender.textContent}`;
  const close = makeButton('', 'modal-close', { ariaLabel: '关闭写信窗口' });
  close.append(createSvgIcon(['M6 6l12 12', 'M18 6 6 18'], 17));
  header.append(title, sender, close);

  const form = document.createElement('form');
  form.noValidate = true;
  const body = document.createElement('div');
  body.className = 'modal-body';

  const errorBox = document.createElement('div');
  errorBox.className = 'form-error';
  errorBox.hidden = true;
  errorBox.setAttribute('role', 'alert');

  const toInput = createInput('text', {
    placeholder: '输入姓名或邮箱地址',
    autocomplete: 'off',
  });
  const ccInput = createInput('text', {
    placeholder: '输入抄送地址',
    autocomplete: 'off',
  });
  const bccInput = createInput('text', {
    placeholder: '其他收件人看不到密送地址',
    autocomplete: 'off',
  });
  const subjectInput = createInput('text', { placeholder: '邮件主题', autocomplete: 'off' });
  const textArea = document.createElement('textarea');
  textArea.placeholder = '输入正文…';
  textArea.rows = 10;

  if (replyTo) {
    if (mode === 'forward') {
      subjectInput.value = prefixSubject(replyTo.subject, 'Fwd:');
    } else {
      const ownAddress = currentAccountEmail(state);
      const fromAddresses = addressStrings(replyTo.from);
      const toAddresses =
        mode === 'reply-all'
          ? uniqueAddressStrings([...fromAddresses, ...addressStrings(replyTo.to)], [ownAddress])
          : uniqueAddressStrings(fromAddresses, [ownAddress]);
      toInput.value = toAddresses.join(', ');
      if (mode === 'reply-all') {
        ccInput.value = uniqueAddressStrings(
          addressStrings(replyTo.cc),
          [ownAddress, ...toAddresses],
        ).join(', ');
      }
      subjectInput.value = prefixSubject(replyTo.subject, 'Re:');
    }
    textArea.value = composeBodyWithSignature(replyTo, mode, state, prefs);
  } else if (mode === 'new') {
    const signature = prefs.signNew && currentAccountSignature(state, prefs, accountId);
    if (signature) textArea.value = `\n\n${signature}`;
  }

  const { picker, files, addFiles } = createAttachmentPicker(overlay, modal, {
    attachmentKind,
    createPaperclipIcon,
    createSvgIcon,
  });
  // 仅在用户修改内容或添加附件后确认关闭。
  const composeSnapshot = () => ({
    to: toInput.value,
    cc: ccInput.value,
    bcc: bccInput.value,
    subject: subjectInput.value,
    text: textArea.value,
  });
  const initialCompose = composeSnapshot();

  const toField = createField({ label: '收件人', input: toInput });
  const ccField = createField({ label: '抄送', input: ccInput });
  const bccField = createField({ label: '密送', input: bccInput });
  ccField.hidden = true;
  bccField.hidden = true;

  // 默认收起抄送/密送，点击入口或已有内容时再展开，减少写信窗口的纵向占用。
  const extraToggles = document.createElement('div');
  extraToggles.className = 'compose-extra-toggles';
  const ccToggle = makeButton('抄送', 'mini-btn', { type: 'button', ariaLabel: '添加抄送' });
  const bccToggle = makeButton('密送', 'mini-btn', { type: 'button', ariaLabel: '添加密送' });
  extraToggles.append(ccToggle, bccToggle);
  const syncExtraToggles = () => {
    extraToggles.hidden = ccToggle.hidden && bccToggle.hidden;
  };
  const revealCc = ({ focus = false } = {}) => {
    ccField.hidden = false;
    ccToggle.hidden = true;
    syncExtraToggles();
    if (focus) ccInput.focus();
  };
  const revealBcc = ({ focus = false } = {}) => {
    bccField.hidden = false;
    bccToggle.hidden = true;
    syncExtraToggles();
    if (focus) bccInput.focus();
  };
  ccToggle.addEventListener('click', () => revealCc({ focus: true }));
  bccToggle.addEventListener('click', () => revealBcc({ focus: true }));
  // 全部回复时已带抄送/密送，直接展开对应字段。
  if (prefs.cc || ccInput.value.trim()) revealCc();
  if (prefs.bcc || bccInput.value.trim()) revealBcc();

  const subjectField = createField({ label: '主题', input: subjectInput });
  const bodyField = createField({ label: '正文', input: textArea });
  const contacts = loadContacts(accountId);
  const recipients = [
    [toInput, toField],
    [ccInput, ccField],
    [bccInput, bccField],
  ];
  for (const [input, field] of recipients) {
    const others = recipients.map(([other]) => other).filter((other) => other !== input);
    if (prefs.autocomplete) attachRecipientAutocomplete(input, field, contacts, others);
  }

  toField.append(extraToggles);
  bodyField.classList.add('compose-text');

  const draftKey = replyTo?.uid ? `${mode}:${replyTo.uid}` : 'new';
  const draftController = new AbortController();
  let draftTimer = null;
  let draftSaved = false;
  const draftBanner = document.createElement('div');
  draftBanner.className = 'compose-draft-banner';
  draftBanner.hidden = true;

  const forwardFiles =
    mode === 'forward' && Array.isArray(replyTo?.attachments)
      ? replyTo.attachments.filter((item) => !item.inline)
      : [];
  const forwardBar = document.createElement('div');
  forwardBar.className = 'compose-forward-attachments';
  forwardBar.hidden = forwardFiles.length === 0;
  if (forwardFiles.length > 0) {
    const label = document.createElement('span');
    label.textContent = `原邮件包含 ${forwardFiles.length} 个附件`;
    const attachBtn = makeButton('带入原附件', 'mini-btn', { type: 'button' });
    attachBtn.addEventListener('click', async () => {
      attachBtn.disabled = true;
      attachBtn.textContent = '正在加载附件…';
      try {
        const fetched = [];
        for (const item of forwardFiles.slice(0, 3)) {
          const url = attachmentUrl(accountId, {
            folder: replyTo.folder || state.currentFolder,
            uid: replyTo.uid,
            index: item.index,
            part: item.part,
            validity: replyTo.validity,
          });
          const res = await fetch(url, { signal: draftController.signal });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const blob = await res.blob();
          const name = item.filename || `附件${(item.index ?? 0) + 1}`;
          const type = item.contentType || blob.type || 'application/octet-stream';
          fetched.push(new File([blob], name, { type }));
        }
        if (fetched.length && overlay.isConnected) {
          addFiles(fetched);
          forwardBar.hidden = true;
        }
      } catch (error) {
        if (error?.name !== 'AbortError') {
          toast(`带入原附件失败：${error.message}`, 'error');
          attachBtn.disabled = false;
          attachBtn.textContent = '带入原附件';
        }
      }
    });
    forwardBar.append(label, attachBtn);
  }

  body.append(draftBanner, toField, ccField, bccField, subjectField, bodyField, forwardBar, picker);

  const scheduleDraftSave = () => {
    clearTimeout(draftTimer);
    if (busy) return;
    const current = composeSnapshot();
    const dirty = Object.keys(current).some((key) => current[key] !== initialCompose[key]);
    if (!dirty) return;
    draftTimer = setTimeout(() => {
      if (!overlay.isConnected || busy) return;
      api
        .saveDraft(accountId, draftKey, composeSnapshot())
        .then(() => {
          draftSaved = true;
          if (overlay.isConnected && !busy) status.textContent = `${sendHint} · 草稿已自动保存`;
        })
        .catch(() => {
          // 模拟测试或服务端未启用草稿时静默忽略。
        });
    }, 1200);
  };

  api
    .getDraft(accountId, draftKey, draftController.signal)
    .then((data) => {
      const saved = data?.draft;
      if (!saved || !overlay.isConnected || draftController.signal.aborted) return;
      const hasContent = ['to', 'cc', 'bcc', 'subject', 'text'].some(
        (key) => typeof saved[key] === 'string' && saved[key] !== initialCompose[key] && saved[key].trim(),
      );
      if (!hasContent) return;
      const info = document.createElement('span');
      info.textContent = '发现上次未发送的本地草稿';
      const actions = document.createElement('span');
      actions.className = 'compose-draft-actions';
      const restoreBtn = makeButton('恢复草稿', 'mini-btn', { type: 'button' });
      const discardBtn = makeButton('丢弃', 'mini-btn', { type: 'button' });
      restoreBtn.addEventListener('click', () => {
        if (typeof saved.to === 'string') toInput.value = saved.to;
        if (typeof saved.cc === 'string') {
          ccInput.value = saved.cc;
          if (saved.cc.trim()) revealCc();
        }
        if (typeof saved.bcc === 'string') {
          bccInput.value = saved.bcc;
          if (saved.bcc.trim()) revealBcc();
        }
        if (typeof saved.subject === 'string') subjectInput.value = saved.subject;
        if (typeof saved.text === 'string') textArea.value = saved.text;
        draftSaved = true;
        draftBanner.hidden = true;
      });
      discardBtn.addEventListener('click', () => {
        draftBanner.hidden = true;
        void api.deleteDraft(accountId, draftKey).catch(() => {});
      });
      actions.append(restoreBtn, discardBtn);
      draftBanner.replaceChildren(info, actions);
      draftBanner.hidden = false;
    })
    .catch(() => {});

  for (const [input, field] of [...recipients, [subjectInput, subjectField], [textArea, bodyField]]) {
    input.addEventListener('input', () => {
      setFieldError(field, '');
      scheduleDraftSave();
    });
    if (input !== textArea) {
      const updateTitle = () => {
        input.title = input.value.trim();
      };
      input.addEventListener('blur', updateTitle);
      updateTitle();
    }
  }
  textArea.addEventListener('input', () => setFieldError(subjectField, ''));

  const footer = document.createElement('div');
  footer.className = 'modal-footer';
  const status = document.createElement('span');
  status.className = 'form-status';
  status.setAttribute('role', 'status');
  const sendHint = (isMac ? '⌘' : 'Ctrl') + ' + Enter ' + ui('发送');
  status.textContent = sendHint;
  const cancel = makeButton('取消', 'btn ghost');
  const send = makeButton('', 'btn primary', { type: 'submit', title: sendHint });
  const sendLabel = document.createTextNode('发送');
  send.append(createSvgIcon(['M21 3 10 14', 'm21 3-7 18-4-7-7-4z']), sendLabel);
  footer.append(status, cancel, send);

  form.append(body, errorBox, footer);
  modal.append(header, form);
  overlay.append(modal);

  const setError = (message) => {
    errorBox.hidden = !message;
    errorBox.textContent = message || '';
  };

  let busy = false;
  const setBusy = (value) => {
    busy = value;
    body.inert = value;
    send.disabled = value;
    cancel.disabled = value;
    close.disabled = value;
    sendLabel.data = ui(value ? '发送中…' : '发送');
    status.replaceChildren();
    if (value) {
      const spinner = document.createElement('span');
      spinner.className = 'spinner';
      status.append(spinner, document.createTextNode('正在发送邮件…'));
    } else {
      status.textContent = sendHint;
    }
  };

  let closePending = false;
  const canClose = () => {
    if (busy || closePending) return false;
    if (!prefs.confirmClose) return true;
    const current = composeSnapshot();
    if (!files.length && Object.keys(current).every((key) => current[key] === initialCompose[key])) return true;
    closePending = true;
    confirmDialog({
      title: '确认关闭写信窗口？',
      message: '关闭后将丢弃本次编辑的内容和附件。',
      confirmText: '丢弃并关闭',
      danger: true,
    }).then((ok) => {
      closePending = false;
      if (ok) {
        clearTimeout(draftTimer);
        if (draftSaved) void api.deleteDraft(accountId, draftKey).catch(() => {});
        closeModal(overlay);
      }
    });
    return false;
  };
  const requestClose = () => {
    if (canClose()) closeModal(overlay);
  };
  close.addEventListener('click', requestClose);
  cancel.addEventListener('click', requestClose);

  form.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault();
      if (!busy && !closePending) form.requestSubmit();
    } else if (event.target.matches('input[type="text"]')) {
      // 普通回车只前往下一栏，避免 HTML 表单隐式提交。
      event.preventDefault();
      const fields = [
        ...recipients.filter(([, field]) => !field.hidden).map(([input]) => input),
        subjectInput,
        textArea,
      ];
      fields[fields.indexOf(event.target) + 1]?.focus();
    }
  });

  const unknownDelivery = '发送结果暂时无法确认，请先检查已发送邮件，避免重复发送。';
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || closePending) return;
    setError('');

    const subject = subjectInput.value.trim();
    const text = textArea.value;
    const addresses = recipients.map(([input]) => validateRecipients(input.value));
    const [to, cc, bcc] = addresses.map((result) => result.value);
    for (const field of [toField, ccField, bccField, subjectField]) setFieldError(field, '');

    if (!to && !cc && !bcc) {
      setFieldError(toField, '请填写收件人、抄送或密送。');
      toInput.focus();
      return;
    }
    for (const [index, { invalid }] of addresses.entries()) {
      if (!invalid.length) continue;
      const [input, field] = recipients[index];
      setFieldError(field, `地址格式不正确：${invalid.join('、')}`);
      input.focus();
      return;
    }
    if (!subject && !text.trim()) {
      setFieldError(subjectField, '请填写主题或正文。');
      subjectInput.focus();
      return;
    }
    if (prefs.confirmSend) {
      if (closePending) return;
      closePending = true;
      const ok = await confirmDialog({
        title: '确认发送邮件？',
        message: sender.textContent + ' → ' + [to, cc, bcc].filter(Boolean).join(', '),
        confirmText: '发送',
      });
      closePending = false;
      if (!ok || !overlay.isConnected) return;
    }
    setBusy(true);
    try {
      const payload = { to, cc, bcc, subject, text, attachments: files };
      if (replyTo && mode !== 'forward') {
        if (typeof replyTo.messageId === 'string' && replyTo.messageId.trim()) {
          payload.inReplyTo = replyTo.messageId.trim();
        }
        const refs = [];
        const seenRefs = new Set();
        const pushRef = (value) => {
          const clean = typeof value === 'string' ? value.trim() : '';
          if (!clean || seenRefs.has(clean)) return;
          seenRefs.add(clean);
          refs.push(clean);
        };
        if (Array.isArray(replyTo.references)) {
          for (const ref of replyTo.references) pushRef(ref);
        } else if (typeof replyTo.references === 'string') {
          for (const ref of replyTo.references.split(/\s+/)) pushRef(ref);
        }
        if (payload.inReplyTo) pushRef(payload.inReplyTo);
        if (refs.length) payload.references = refs;
      }
      const result = await api.sendMessage(accountId, payload);
      if (result?.ok !== true) {
        setBusy(false);
        setError(unknownDelivery);
        return;
      }
    } catch (error) {
      setBusy(false);
      if (/超时/.test(error.message)) setError(`请求超时。${unknownDelivery}`);
      else if (error.status === 0 || /断开|无法确认/.test(error.message)) setError(unknownDelivery);
      else setError(`发送失败：${error.message}`);
      return;
    }
    // SMTP 已成功，后续本地存储错误不应引导用户再次发送。
    clearTimeout(draftTimer);
    void api.deleteDraft(accountId, draftKey).catch(() => {});
    closeModal(overlay);
    toast('邮件已发送', 'success');
    try {
      rememberContacts(accountId, [
        ...parseRecipientText(to),
        ...parseRecipientText(cc),
        ...parseRecipientText(bcc),
      ]);
    } catch {
      toast('邮件已发送，但无法更新最近联系人。', 'error');
    }
  });

  showModal(overlay, {
    canClose,
    onClose: () => {
      clearTimeout(draftTimer);
      draftController.abort();
    },
  });
  requestAnimationFrame(() => {
    if (mode === 'new' || mode === 'forward') {
      toInput.focus();
      return;
    }
    textArea.focus();
    if (textArea.value) textArea.setSelectionRange(0, 0);
  });
}
