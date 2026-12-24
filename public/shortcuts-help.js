export function createShortcutGroups(isMac) {
  const mod = isMac ? '⌘' : 'Ctrl';
  return [
    {
      title: '列表导航',
      items: [
        { keys: ['/'], label: '聚焦搜索框' },
        { keys: [mod, 'F'], label: '搜索当前文件夹' },
        { keys: [mod, 'Shift', 'F'], label: '高级搜索' },
        { keys: ['j', '↓'], label: '下移高亮' },
        { keys: ['k', '↑'], label: '上移高亮' },
        { keys: ['Enter'], label: '打开高亮的邮件' },
        { keys: ['s'], label: '给高亮邮件加星/取消星标' },
        { keys: ['Shift', 'I'], label: '将高亮邮件标为已读' },
        { keys: ['Shift', 'U'], label: '将高亮邮件标为未读' },
        { keys: [mod, 'A'], label: '全选已加载邮件' },
        { keys: ['u'], label: '关闭阅读区，返回列表' },
        { keys: ['Shift', '点击勾选框'], label: '连续选择或取消选择' },
        { keys: ['Esc'], label: '关闭弹窗、侧栏或取消选择' },
      ],
    },
    {
      title: '阅读邮件',
      items: [
        { keys: ['j', '↓'], label: '下一封邮件' },
        { keys: ['k', '↑'], label: '上一封邮件' },
        { keys: ['r'], label: '回复' },
        { keys: ['a'], label: '全部回复' },
        { keys: ['f'], label: '转发' },
        { keys: ['p'], label: '打印预览' },
        { keys: ['s'], label: '切换星标' },
        { keys: ['Shift', 'I'], label: '标为已读' },
        { keys: ['Shift', 'U'], label: '标为未读' },
      ],
    },
    {
      title: '写信',
      items: [
        { keys: ['Enter'], label: '补全联系人、转到下一栏或在正文换行' },
        { keys: [mod, 'Enter'], label: '发送邮件' },
      ],
    },
    {
      title: '其他',
      items: [
        { keys: [mod, ','], label: '设置' },
        { keys: ['c'], label: '写新邮件' },
        { keys: ['?'], label: '打开本帮助' },
      ],
    },
  ];
}

/** 展示键盘快捷键帮助弹窗；可通过右上角 ? 按钮或 ? 键打开。 */
export function openShortcutsHelp({ isMac, prefs, shortcuts, makeButton, showModal, closeModal }) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';

  const modal = document.createElement('div');
  modal.className = 'modal narrow';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', '键盘快捷键');

  const header = document.createElement('div');
  header.className = 'modal-header';
  const heading = document.createElement('h2');
  heading.textContent = '键盘快捷键';
  const close = makeButton('✕', 'modal-close', { ariaLabel: '关闭快捷键帮助' });
  header.append(heading, close);

  const body = document.createElement('div');
  body.className = 'modal-body';
  for (const group of createShortcutGroups(isMac)) {
    const section = document.createElement('section');
    section.className = 'shortcut-section';
    const title = document.createElement('h3');
    title.textContent = group.title;
    const list = document.createElement('dl');
    list.className = 'shortcut-list';
    for (const item of group.items) {
      const row = document.createElement('div');
      row.className = 'shortcut-row';
      const keys = document.createElement('dt');
      const visibleKeys = item.keys.filter((key) => prefs.singleKeys || !Object.hasOwn(shortcuts, key));
      if (!visibleKeys.length) continue;
      visibleKeys.forEach((key, index) => {
        if (index > 0) {
          const separator = document.createElement('span');
          separator.className = 'shortcut-sep';
          separator.textContent = '/';
          keys.append(separator);
        }
        const kbd = document.createElement('kbd');
        kbd.textContent = prefs.keys[key] || key;
        keys.append(kbd);
      });
      const label = document.createElement('dd');
      label.textContent = item.label;
      row.append(keys, label);
      list.append(row);
    }
    section.append(title, list);
    body.append(section);
  }
  const note = document.createElement('p');
  note.className = 'shortcut-note';
  note.textContent = '输入文字时，列表和阅读区的单键快捷键暂停生效。';
  body.append(note);

  modal.append(header, body);
  overlay.append(modal);
  close.addEventListener('click', () => closeModal(overlay));
  showModal(overlay);
}
