import { makeButton } from './modal-ui.js';

export function createAccountMenuController({ els, state, groupedAccounts, persistAccountOrder }) {
  let accountMenu = null;
  let accountMenuAnchor = null;
  let draggingAccountId = null;

  function closeAccountMenu() {
    if (accountMenuAnchor) {
      accountMenuAnchor.setAttribute('aria-expanded', 'false');
      accountMenuAnchor = null;
    }
    if (!accountMenu) return;
    accountMenu.remove();
    accountMenu = null;
    window.removeEventListener('resize', closeAccountMenu);
    (document.querySelector('.sidebar-content') || document.querySelector('.sidebar'))?.removeEventListener(
      'scroll',
      closeAccountMenu,
    );
  }

  /** 账户「更多操作」菜单：重测、编辑、删除，避免常驻按钮挤占账户信息。 */
  function openAccountMenu(anchor, accountId) {
    const account = state.accounts.find((item) => item.id === accountId);
    if (!account || !anchor) return;
    closeAccountMenu();

    const menu = document.createElement('div');
    menu.className = 'account-menu';
    menu.dataset.accountId = accountId;
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', `${account.email} 的账户操作`);

    const group = groupedAccounts().find((entry) =>
      entry.accounts.some((item) => item.id === accountId),
    );
    const groupIds = group ? group.accounts.map((item) => item.id) : [];
    const position = groupIds.indexOf(accountId);
    const entries = [
      ['重新测试连接', 'test-account', '', false],
      ['编辑账户', 'edit-account', '', false],
    ];
    if (groupIds.length > 1) {
      entries.push(['上移', 'move-account-up', '', position <= 0]);
      entries.push(['下移', 'move-account-down', '', position === groupIds.length - 1]);
    }
    entries.push(['删除账户', 'delete-account', 'danger', false]);
    for (const [label, action, tone, disabled] of entries) {
      const entry = makeButton(label, 'account-menu-item', {
        action,
        dataset: { id: account.id },
      });
      entry.setAttribute('role', 'menuitem');
      if (tone) entry.classList.add(tone);
      if (disabled) entry.disabled = true;
      menu.append(entry);
    }

    menu.style.visibility = 'hidden';
    document.body.append(menu);
    const rect = anchor.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left - 8, window.innerWidth - menu.offsetWidth - 8));
    const top = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - menu.offsetHeight - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.style.visibility = '';

    anchor.setAttribute('aria-expanded', 'true');
    accountMenu = menu;
    accountMenuAnchor = anchor;
    const menuItems = () => Array.from(menu.querySelectorAll('[role="menuitem"]:not([disabled])'));
    menu.addEventListener('keydown', (event) => {
      const items = menuItems();
      if (!items.length) return;
      const current = items.indexOf(document.activeElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        items[(current + 1) % items.length].focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        items[(current - 1 + items.length) % items.length].focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        items[0].focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        items[items.length - 1].focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        const target = accountMenuAnchor;
        closeAccountMenu();
        target?.focus();
      } else if (event.key === 'Tab') {
        closeAccountMenu();
      }
    });
    menuItems()[0]?.focus();
    window.addEventListener('resize', closeAccountMenu);
    (document.querySelector('.sidebar-content') || document.querySelector('.sidebar'))?.addEventListener(
      'scroll',
      closeAccountMenu,
      { once: true },
    );
  }

  function accountItemFromEvent(event) {
    const target = event.target instanceof Element ? event.target : null;
    return target?.closest('.account-item') || null;
  }

  function clearAccountDragState() {
    draggingAccountId = null;
    for (const item of els.accountList.querySelectorAll('.account-item')) {
      item.classList.remove('is-dragging', 'drop-before', 'drop-after');
    }
  }

  function clearAccountDropMarks() {
    for (const item of els.accountList.querySelectorAll('.account-item')) {
      item.classList.remove('drop-before', 'drop-after');
    }
  }

  function handleAccountDragStart(event) {
    const item = accountItemFromEvent(event);
    if (!item) return;
    const siblings = els.accountList.querySelectorAll(`.account-item[data-group="${item.dataset.group}"]`);
    if (siblings.length < 2) {
      event.preventDefault();
      return;
    }
    draggingAccountId = item.dataset.accountId;
    item.classList.add('is-dragging');
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', draggingAccountId);
    }
  }

  function handleAccountDragOver(event) {
    const item = accountItemFromEvent(event);
    if (!item || !draggingAccountId) return;
    const dragging = els.accountList.querySelector('.account-item.is-dragging');
    if (!dragging || item === dragging || item.dataset.group !== dragging.dataset.group) {
      clearAccountDropMarks();
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const rect = item.getBoundingClientRect();
    const before = event.clientY < rect.top + rect.height / 2;
    clearAccountDropMarks();
    item.classList.add(before ? 'drop-before' : 'drop-after');
  }

  function handleAccountDragLeave(event) {
    const item = accountItemFromEvent(event);
    if (!item) return;
    const related = event.relatedTarget;
    if (related instanceof Node && item.contains(related)) return;
    item.classList.remove('drop-before', 'drop-after');
  }

  function handleAccountDrop(event) {
    const item = accountItemFromEvent(event);
    if (!item || !draggingAccountId) {
      clearAccountDragState();
      return;
    }
    const dragging = els.accountList.querySelector('.account-item.is-dragging');
    const targetId = item.dataset.accountId;
    if (!dragging || item === dragging || item.dataset.group !== dragging.dataset.group) {
      clearAccountDragState();
      return;
    }
    event.preventDefault();
    const rect = item.getBoundingClientRect();
    const before = event.clientY < rect.top + rect.height / 2;
    const groups = groupedAccounts();
    const group = groups.find((entry) => entry.key === dragging.dataset.group);
    if (!group) {
      clearAccountDragState();
      return;
    }
    const ids = group.accounts.map((account) => account.id).filter((id) => id !== draggingAccountId);
    let index = ids.indexOf(targetId);
    if (index === -1) {
      clearAccountDragState();
      return;
    }
    if (!before) index += 1;
    ids.splice(index, 0, draggingAccountId);
    const fullOrder = [];
    for (const entry of groups) {
      fullOrder.push(...(entry.key === group.key ? ids : entry.accounts.map((account) => account.id)));
    }
    clearAccountDragState();
    void persistAccountOrder(fullOrder);
  }

  /** 通过菜单上移/下移账户，兼容移动端与键盘操作。 */
  function moveAccountWithinGroup(accountId, direction) {
    const groups = groupedAccounts();
    const group = groups.find((entry) => entry.accounts.some((account) => account.id === accountId));
    if (!group) return;
    const ids = group.accounts.map((account) => account.id);
    const index = ids.indexOf(accountId);
    const target = index + direction;
    if (index === -1 || target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    const fullOrder = [];
    for (const entry of groups) {
      fullOrder.push(...(entry.key === group.key ? ids : entry.accounts.map((account) => account.id)));
    }
    void persistAccountOrder(fullOrder);
  }

  return {
    isOpen: () => Boolean(accountMenu),
    openAccountId: () => accountMenu?.dataset.accountId || null,
    openAccountMenu,
    closeAccountMenu,
    clearAccountDragState,
    handleAccountDragStart,
    handleAccountDragOver,
    handleAccountDragLeave,
    handleAccountDrop,
    moveAccountWithinGroup,
  };
}
