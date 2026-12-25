import { api } from './api.js';
import { ui } from './interface-language.js';
import { createSvgIcon } from './ui-icons.js';
import { GMAIL_LINKS, createExternalLink } from './gmail-guide.js';
import { clearImages } from './image-cache.js';

export function openAccountModal(presetProvider = '', account = null, ctx) {
  const {
    providers,
    providerOrder,
    state,
    makeButton,
    createField,
    createInput,
    createCheckbox,
    showModal,
    closeModal,
    toast,
    mailboxCache,
    readerCache,
    forgetViews,
    invalidateMailbox,
    loadAccounts,
  } = ctx;

  const isEdit = Boolean(account);
  const requestedProvider = account?.provider || presetProvider;
  const initialProvider = providerOrder.includes(requestedProvider) ? requestedProvider : 'qq';

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal account-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'account-title');

  const header = document.createElement('div');
  header.className = 'modal-header';
  const title = document.createElement('h2');
  title.id = 'account-title';
  title.textContent = isEdit ? '编辑邮箱账户' : '添加邮箱账户';
  const close = makeButton('', 'modal-close', {
    ariaLabel: isEdit ? '关闭编辑账户窗口' : '关闭添加账户窗口',
  });
  close.append(createSvgIcon(['M6 6l12 12M18 6 6 18'], 18));
  header.append(title, close);

  const form = document.createElement('form');
  form.noValidate = true;
  const body = document.createElement('div');
  body.className = 'modal-body';

  const errorBox = document.createElement('div');
  errorBox.className = 'form-error';
  errorBox.hidden = true;

  const providerSelect = document.createElement('select');
  for (const [value, label] of [
    ['qq', 'QQ 邮箱'],
    ['gmail', 'Gmail'],
    ['163', '网易 163 邮箱'],
    ['126', '网易 126 邮箱'],
    ['custom', '自定义 IMAP / SMTP'],
  ]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    providerSelect.append(option);
  }
  providerSelect.value = initialProvider;

  const providerHint = document.createElement('p');
  providerHint.className = 'field-hint';
  providerHint.id = 'account-provider-hint';
  providerSelect.setAttribute('aria-describedby', providerHint.id);
  const providerField = createField({ label: '服务商', input: providerSelect });
  const picker = document.createElement('div');
  picker.className = 'provider-picker';
  picker.append(providerSelect, createSvgIcon(['m6 9 6 6 6-6']));
  providerField.append(picker, providerHint);

  const guideActions = document.createElement('div');
  guideActions.className = 'provider-links';
  providerField.append(guideActions);

  /** 按服务商渲染对应的快捷入口，避免 QQ 账户看到 Gmail 专用链接。 */
  const renderGuideActions = (provider) => {
    guideActions.replaceChildren();
    if (provider === 'gmail') {
      guideActions.append(
        createExternalLink('打开应用专用密码页面', GMAIL_LINKS.appPasswords, 'link-btn'),
        makeButton('查看完整配置教程', 'link-btn', { action: 'open-gmail-guide' }),
      );
      guideActions.hidden = false;
    } else if (provider === '163') {
      guideActions.append(createExternalLink('打开网易 163 邮箱', 'https://mail.163.com/', 'link-btn'));
      guideActions.hidden = false;
    } else if (provider === '126') {
      guideActions.append(createExternalLink('打开网易 126 邮箱', 'https://mail.126.com/', 'link-btn'));
      guideActions.hidden = false;
    } else if (provider === 'qq') {
      guideActions.append(
        createExternalLink('打开 QQ 邮箱网页版', 'https://mail.qq.com/', 'link-btn'),
      );
      guideActions.hidden = false;
    } else {
      guideActions.hidden = true;
    }
    for (const link of guideActions.querySelectorAll('a')) {
      link.append(createSvgIcon(['M6 18 18 6M7 6h11v11'], 14));
    }
  };

  const labelInput = createInput('text', { placeholder: '例如：工作邮箱', autocomplete: 'off' });
  const emailInput = createInput('email', { placeholder: 'you@example.com', autocomplete: 'off' });
  const secretInput = createInput('password', { autocomplete: 'new-password' });
  const signatureInput = document.createElement('textarea');
  signatureInput.className = 'signature-input';
  signatureInput.rows = 3;
  signatureInput.placeholder = '例如：张三 · 产品部';

  const advanced = document.createElement('details');
  advanced.className = 'advanced';
  const summary = document.createElement('summary');
  const advancedBody = document.createElement('div');
  advancedBody.className = 'advanced-body';
  advanced.append(summary, advancedBody);

  const imapHost = createInput('text', { placeholder: 'imap.example.com', autocomplete: 'off' });
  const imapPort = createInput('number', { min: '1', max: '65535', placeholder: '993' });
  const imapSecureBox = createCheckbox('使用 SSL/TLS');
  const imapSecure = imapSecureBox.querySelector('input');
  const smtpHost = createInput('text', { placeholder: 'smtp.example.com', autocomplete: 'off' });
  const smtpPort = createInput('number', { min: '1', max: '65535', placeholder: '465' });
  const smtpSecureBox = createCheckbox('使用 SSL/TLS');
  const smtpSecure = smtpSecureBox.querySelector('input');

  const imapRow = document.createElement('div');
  imapRow.className = 'field-row three';
  imapRow.append(imapHost, imapPort, imapSecureBox);

  const smtpRow = document.createElement('div');
  smtpRow.className = 'field-row three';
  smtpRow.append(smtpHost, smtpPort, smtpSecureBox);

  advancedBody.append(
    createField({ label: 'IMAP 服务器', input: imapRow }),
    createField({ label: 'SMTP 服务器', input: smtpRow }),
  );

  const secretField = createField({
    label: providers[initialProvider].secretLabel,
    input: secretInput,
  });
  const secretLabel = secretField.querySelector('.field-label');

  body.append(
    errorBox,
    providerField,
    createField({ label: '显示名称', optional: true, input: labelInput }),
    createField({ label: '邮箱地址', input: emailInput }),
    secretField,
    createField({ label: '邮件签名', optional: true, input: signatureInput }),
    advanced,
  );

  let lastProvider = null;
  const applyProvider = (provider, serverValues = null) => {
    const preset = providers[provider] || providers.custom;
    emailInput.placeholder =
      provider === '163'
        ? '你的邮箱名@163.com'
        : provider === '126'
          ? '你的邮箱名@126.com'
          : 'you@example.com';
    providerHint.textContent = preset.hint;
    renderGuideActions(provider);
    secretInput.placeholder = preset.secretPlaceholder;
    if (secretLabel) secretLabel.textContent = preset.secretLabel;

    const isPreset = provider !== 'custom';
    if (serverValues) {
      imapHost.value = serverValues.imap.host;
      imapPort.value = String(serverValues.imap.port);
      imapSecure.checked = Boolean(serverValues.imap.secure);
      smtpHost.value = serverValues.smtp.host;
      smtpPort.value = String(serverValues.smtp.port);
      smtpSecure.checked = Boolean(serverValues.smtp.secure);
    } else if (isPreset) {
      imapHost.value = preset.imap.host;
      imapPort.value = String(preset.imap.port);
      imapSecure.checked = Boolean(preset.imap.secure);
      smtpHost.value = preset.smtp.host;
      smtpPort.value = String(preset.smtp.port);
      smtpSecure.checked = Boolean(preset.smtp.secure);
    } else if (lastProvider !== 'custom') {
      imapHost.value = '';
      imapPort.value = '';
      imapSecure.checked = true;
      smtpHost.value = '';
      smtpPort.value = '';
      smtpSecure.checked = true;
    }
    for (const input of [imapHost, imapPort, imapSecure, smtpHost, smtpPort, smtpSecure]) {
      input.disabled = isPreset;
    }
    lastProvider = provider;
    advanced.open = !isPreset;
    summary.textContent = ui(isPreset ? '查看服务器配置' : '服务器配置（必填）');
  };

  providerSelect.addEventListener('change', () => applyProvider(providerSelect.value));
  applyProvider(initialProvider, isEdit ? account : null);

  if (isEdit) {
    providerSelect.disabled = true;
    emailInput.disabled = true;
    labelInput.value = typeof account.label === 'string' ? account.label : '';
    emailInput.value = account.email || '';
    signatureInput.value = typeof account.signature === 'string' ? account.signature : '';
    secretInput.placeholder = '留空表示不修改授权码/密码';
  }

  const footer = document.createElement('div');
  footer.className = 'modal-footer';
  const status = document.createElement('span');
  status.className = 'form-status';
  const cancel = makeButton('取消', 'btn ghost');
  const submitText = isEdit ? '验证并保存' : '验证并添加';
  const submit = makeButton(submitText, 'btn primary', { type: 'submit' });
  footer.append(status, cancel, submit);

  form.append(body, footer);
  modal.append(header, form);
  overlay.append(modal);

  const setError = (message) => {
    errorBox.hidden = !message;
    errorBox.textContent = message || '';
  };

  let busy = false;
  const setBusy = (value, busyLabel = '正在验证连接…') => {
    busy = value;
    submit.disabled = value;
    cancel.disabled = value;
    close.disabled = value;
    submit.textContent = value ? busyLabel : submitText;
    status.replaceChildren();
    if (value) {
      const spinner = document.createElement('span');
      spinner.className = 'spinner';
      status.append(spinner, document.createTextNode(busyLabel));
    }
  };

  const requestClose = () => {
    if (busy) return;
    closeModal(overlay);
  };

  close.addEventListener('click', requestClose);
  cancel.addEventListener('click', requestClose);

  const readCustomServers = () => {
    const servers = {
      imap: { host: imapHost.value.trim(), port: imapPort.value, secure: imapSecure.checked },
      smtp: { host: smtpHost.value.trim(), port: smtpPort.value, secure: smtpSecure.checked },
    };
    for (const [name, server] of Object.entries(servers)) {
      if (!server.host) {
        setError(`请填写 ${name.toUpperCase()} 服务器地址。`);
        return null;
      }
      const port = Number(server.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        setError(`${name.toUpperCase()} 端口必须是 1-65535 之间的整数。`);
        return null;
      }
    }
    return {
      imap: { host: servers.imap.host, port: Number(servers.imap.port), secure: servers.imap.secure },
      smtp: { host: servers.smtp.host, port: Number(servers.smtp.port), secure: servers.smtp.secure },
    };
  };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    setError('');

    const provider = providerSelect.value;

    if (isEdit) {
      const secret = secretInput.value.trim();
      const payload = {
        label: labelInput.value.trim(),
        signature: signatureInput.value.trim(),
      };
      if (secret) payload.secret = secret;

      if (provider === 'custom') {
        const custom = readCustomServers();
        if (!custom) return;
        payload.imap = custom.imap;
        payload.smtp = custom.smtp;
      }

      const needsValidation = Boolean(payload.secret || payload.imap || payload.smtp);
      setBusy(true, needsValidation ? '正在验证连接…' : '正在保存…');
      try {
        await api.updateAccount(account.id, payload);
        mailboxCache.invalidate(account.id);
        forgetViews(account.id);
        clearImages(account.id);
        readerCache.clear(account.id);
        if (state.currentAccountId === account.id && needsValidation) invalidateMailbox();
        closeModal(overlay);
        toast('账户已更新', 'success');
        await loadAccounts();
      } catch (error) {
        setError(error.message || '保存账户失败，请稍后重试。');
        setBusy(false);
      }
      return;
    }

    const email = emailInput.value.trim();
    const secret = secretInput.value.trim();
    const label = labelInput.value.trim();

    if (!email) {
      setError('请填写邮箱地址。');
      emailInput.focus();
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      setError('邮箱地址格式不正确，请检查后再试。');
      emailInput.focus();
      return;
    }
    if (provider === '163' && !/@163\.com$/i.test(email)) {
      setError('请填写以 @163.com 结尾的完整邮箱地址。');
      emailInput.focus();
      return;
    }
    if (provider === '126' && !/@126\.com$/i.test(email)) {
      setError('请填写以 @126.com 结尾的完整邮箱地址。');
      emailInput.focus();
      return;
    }
    if (!secret) {
      setError(`请填写${providers[provider].secretLabel}。`);
      secretInput.focus();
      return;
    }

    const payload = {
      provider,
      email,
      secret,
      label,
      signature: signatureInput.value.trim(),
    };
    if (provider === 'custom') {
      const custom = readCustomServers();
      if (!custom) return;
      payload.imap = custom.imap;
      payload.smtp = custom.smtp;
    }

    setBusy(true);
    try {
      const data = await api.addAccount(payload);
      closeModal(overlay);
      toast(`账户 ${email} 已添加`, 'success');
      await loadAccounts({ selectId: data?.account?.id });
    } catch (error) {
      setError(error.message || '添加账户失败，请稍后重试。');
      setBusy(false);
    }
  });

  const initialFocus = isEdit ? labelInput : presetProvider ? emailInput : providerSelect;
  initialFocus.dataset.autofocus = '';
  showModal(overlay, { canClose: () => !busy });
}
