export const GMAIL_LINKS = {
  security: 'https://myaccount.google.com/security',
  appPasswords: 'https://myaccount.google.com/apppasswords',
  imapSettings: 'https://mail.google.com/mail/u/0/#settings/fwdandpop',
};

export function createExternalLink(label, href, className = '') {
  const link = document.createElement('a');
  link.href = href;
  link.target = '_blank';
  link.rel = 'noreferrer noopener';
  link.textContent = label;
  if (className) link.className = className;
  return link;
}

function guideCode(text) {
  const code = document.createElement('code');
  code.className = 'guide-code';
  code.textContent = text;
  return code;
}

function guideStep(title, parts) {
  const item = document.createElement('li');
  const heading = document.createElement('span');
  heading.className = 'guide-step-title';
  heading.textContent = title;
  const text = document.createElement('p');
  text.className = 'guide-step-text';
  for (const part of parts) {
    text.append(typeof part === 'string' ? document.createTextNode(part) : part);
  }
  item.append(heading, text);
  return item;
}

/** Gmail 配置详细教程：解决「应用专用密码」入口难找的问题。 */
export function openGmailGuide({ makeButton, showModal, closeModal }) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal wide';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', 'Gmail 配置教程');

  const header = document.createElement('div');
  header.className = 'modal-header';
  const heading = document.createElement('h2');
  heading.textContent = 'Gmail 配置教程';
  const close = makeButton('✕', 'modal-close', { ariaLabel: '关闭 Gmail 配置教程' });
  header.append(heading, close);

  const body = document.createElement('div');
  body.className = 'modal-body guide-body';

  const lead = document.createElement('p');
  lead.className = 'guide-lead';
  lead.textContent = '按下面 5 步操作即可连接 Gmail。最关键的是先开启两步验证，再生成 16 位应用专用密码。';
  body.append(lead);

  const steps = document.createElement('ol');
  steps.className = 'guide-steps';
  steps.append(
    guideStep('1. 开启两步验证', [
      '打开 ',
      createExternalLink('Google 账号安全性', GMAIL_LINKS.security),
      '，找到「两步验证」并按提示开启（可使用手机号或验证器）。只有开启后，「应用专用密码」入口才会出现。',
    ]),
    guideStep('2. 打开应用专用密码页面', [
      '直接访问 ',
      createExternalLink('应用专用密码', GMAIL_LINKS.appPasswords),
      '。如果页面提示不可用或打不开：进入「安全性 → 两步验证」，向下滚动到页面最下方的「应用专用密码」。',
    ]),
    guideStep('3. 创建 16 位密码', [
      '输入名称（例如 ',
      guideCode('Mailite'),
      '）并点击「创建」，复制显示的 16 位密码（显示为 4 组，例如 ',
      guideCode('abcd efgh ijkl mnop'),
      '）。密码只显示一次；填到轻邮时去掉空格，共 16 位。',
    ]),
    guideStep('4. 在 Gmail 中启用 IMAP', [
      '打开 ',
      createExternalLink('Gmail「转发和 POP/IMAP」设置', GMAIL_LINKS.imapSettings),
      '，在「IMAP 访问」中选择「启用 IMAP」，并点击底部「保存更改」。',
    ]),
    guideStep('5. 回到轻邮填写', [
      '邮箱地址填写完整 Gmail 地址；密码填写上一步复制的应用专用密码；服务器保持默认（imap.gmail.com:993 / smtp.gmail.com:465）。',
    ]),
  );
  body.append(steps);

  const note = document.createElement('div');
  note.className = 'guide-note';
  const noteTitle = document.createElement('h3');
  noteTitle.textContent = '找不到「应用专用密码」？';
  const reasons = document.createElement('ul');
  for (const reason of [
    '两步验证尚未开启（最常见原因）',
    '公司或学校 Google Workspace 账号，管理员可能禁用了该功能',
    '账号已加入「高级保护计划」，不支持应用专用密码',
    '账号是受监督的儿童账号',
    '页面要求重新验证身份，按提示重新输入 Google 密码即可',
  ]) {
    const item = document.createElement('li');
    item.textContent = reason;
    reasons.append(item);
  }
  note.append(noteTitle, reasons);
  body.append(note);

  const privacy = document.createElement('p');
  privacy.className = 'guide-lead guide-privacy';
  privacy.textContent =
    '安全提示：应用专用密码等同于该邮箱的完整访问权限，只填写在本工具中；不再使用时可在同一页面撤销，修改 Google 主密码也会使其自动失效。';
  body.append(privacy);

  const footer = document.createElement('div');
  footer.className = 'modal-footer';
  const closeFooter = makeButton('关闭', 'btn ghost');
  closeFooter.addEventListener('click', () => closeModal(overlay));
  footer.append(
    createExternalLink('打开应用专用密码页面', GMAIL_LINKS.appPasswords, 'btn primary'),
    createExternalLink('打开 Gmail IMAP 设置', GMAIL_LINKS.imapSettings, 'btn ghost'),
    closeFooter,
  );

  modal.append(header, body, footer);
  overlay.append(modal);
  close.addEventListener('click', () => closeModal(overlay));
  showModal(overlay);
}
