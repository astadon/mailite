import { api } from './api.js';
import {
  applyContact,
  matchContacts,
  mergeContacts,
  parseContact,
  parseRecipientText,
  splitRecipientInput,
} from './contacts.js';

const CONTACT_PREFIX = 'mailite:contacts:';
const CONTACT_LIMIT = 100;
const CONTACT_SUGGESTIONS = 6;

let autocompleteCounter = 0;

function sanitizeContactList(data) {
  if (!Array.isArray(data)) return [];
  return data
    .filter(
      (item) =>
        item &&
        typeof item.address === 'string' &&
        item.address.includes('@') &&
        !/[\s<>]/.test(item.address),
    )
    .slice(0, CONTACT_LIMIT);
}

function readLocalContacts(accountId) {
  try {
    const raw = localStorage.getItem(`${CONTACT_PREFIX}${accountId}`);
    return raw ? sanitizeContactList(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

export function createContactsStore({ getAccounts, getPrefs }) {
  const contactsCache = new Map();
  let contactsHydratePromise = null;

  async function hydrateContacts() {
    if (contactsHydratePromise) return contactsHydratePromise;
    contactsHydratePromise = api
      .getContacts()
      .then((data) => {
        const remoteMap = data?.contacts && typeof data.contacts === 'object' ? data.contacts : {};
        for (const [accountId, list] of Object.entries(remoteMap)) {
          const clean = sanitizeContactList(list);
          const existing = mergeContacts(contactsCache.get(accountId) || [], readLocalContacts(accountId), {
            limit: CONTACT_LIMIT,
          });
          const merged = mergeContacts(clean, existing, { limit: CONTACT_LIMIT });
          contactsCache.set(accountId, merged);
        }
        // 迁移历史上保存在 localStorage 中的联系人到后端加密存储。
        try {
          for (const key of Object.keys(localStorage)) {
            if (!key.startsWith(CONTACT_PREFIX)) continue;
            const accountId = key.slice(CONTACT_PREFIX.length);
            if (!accountId) continue;
            const localList = readLocalContacts(accountId);
            if (!localList.length) continue;
            const remoteList = sanitizeContactList(remoteMap[accountId]);
            const merged = mergeContacts(localList, remoteList, { limit: CONTACT_LIMIT });
            contactsCache.set(accountId, merged);
            if (merged.length > remoteList.length) {
              void api.saveContacts(accountId, merged).catch(() => {});
            }
          }
        } catch {
          // localStorage 不可访问时忽略迁移。
        }
      })
      .catch(() => {
        // 兼容模拟测试或旧服务未实现 /api/contacts 时静默降级到 localStorage。
      });
    return contactsHydratePromise;
  }

  function loadContacts(accountId) {
    const localList = readLocalContacts(accountId);
    const cached = contactsCache.get(accountId) || [];
    if (!cached.length) return localList;
    if (!localList.length) return cached;
    return mergeContacts(localList, cached, { limit: CONTACT_LIMIT });
  }

  function saveContacts(accountId, contacts) {
    contactsCache.set(accountId, contacts);
    try {
      localStorage.setItem(`${CONTACT_PREFIX}${accountId}`, JSON.stringify(contacts));
    } catch {
      // localStorage 不可用时静默降级，不影响收发邮件。
    }
    void api.saveContacts(accountId, contacts).catch(() => {});
  }

  /** 记录联系人：最新使用的排在前面，自动去重并排除当前账户自己的地址。 */
  function rememberContacts(accountId, items) {
    if (!getPrefs().autocomplete) return;
    if (!accountId) return;
    const own = getAccounts().find((a) => a.id === accountId)?.email?.trim().toLowerCase() || '';
    const incoming = (Array.isArray(items) ? items : [])
      .map((item) => parseContact(item))
      .filter((contact) => contact && contact.address.toLowerCase() !== own);
    if (incoming.length === 0) return;

    const merged = mergeContacts(loadContacts(accountId), incoming, { limit: CONTACT_LIMIT });
    if (merged.length > 0) saveContacts(accountId, merged);
  }

  function rememberMessageContacts(accountId, messages) {
    if (!Array.isArray(messages)) return;
    rememberContacts(
      accountId,
      messages.map((message) => message?.from).filter(Boolean),
    );
  }

  function rememberMessageParticipants(accountId, message) {
    if (!message) return;
    const items = [];
    for (const value of [message.from, message.to, message.cc]) {
      if (Array.isArray(value)) items.push(...value);
      else if (value) items.push(value);
    }
    rememberContacts(accountId, items);
  }

  async function clearContacts() {
    contactsCache.clear();
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(CONTACT_PREFIX)) localStorage.removeItem(key);
    }
    await api.clearContacts().catch(() => {});
  }

  return {
    hydrateContacts,
    loadContacts,
    saveContacts,
    rememberContacts,
    rememberMessageContacts,
    rememberMessageParticipants,
    clearContacts,
  };
}

/** 为收件人 / 抄送输入框挂载最近联系人候选列表。 */
export function attachRecipientAutocomplete(input, field, contacts, others) {
  const listId = `${input.id || `mailite-recipient-${++autocompleteCounter}`}-suggestions`;
  const list = document.createElement('div');
  list.className = 'recipient-suggestions';
  list.id = listId;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', '最近联系人');
  list.hidden = true;
  field.append(list);

  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  input.setAttribute('aria-controls', listId);

  let items = [];
  let activeIndex = -1;

  const close = () => {
    items = [];
    activeIndex = -1;
    list.hidden = true;
    list.replaceChildren();
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  };

  const updateActive = () => {
    const options = Array.from(list.querySelectorAll('.recipient-option'));
    options.forEach((option, index) => {
      const active = index === activeIndex;
      option.classList.toggle('is-active', active);
      option.setAttribute('aria-selected', String(active));
    });
    if (activeIndex >= 0 && options[activeIndex]) {
      input.setAttribute('aria-activedescendant', options[activeIndex].id);
      options[activeIndex].scrollIntoView({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  };

  const choose = (contact) => {
    input.value = applyContact(input.value, contact);
    close();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const end = input.value.length;
    input.setSelectionRange(end, end);
    input.focus();
  };

  const render = () => {
    list.replaceChildren();
    if (items.length === 0) {
      close();
      return;
    }
    items.forEach((contact, index) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.tabIndex = -1;
      option.className = 'recipient-option';
      option.id = `${listId}-option-${index}`;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');

      const name = document.createElement('span');
      name.className = 'recipient-option-name';
      name.textContent = contact.name || contact.address;
      option.append(name);
      if (contact.name) {
        const address = document.createElement('span');
        address.className = 'recipient-option-address';
        address.textContent = contact.address;
        option.append(address);
      }

      option.addEventListener('mousedown', (event) => {
        // 阻止输入框失焦，保证点击候选后仍能继续输入。
        event.preventDefault();
      });
      option.addEventListener('click', () => choose(contact));
      list.append(option);
    });
    activeIndex = -1;
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    updateActive();
  };

  const update = () => {
    if (input.selectionStart !== input.value.length || input.selectionEnd !== input.value.length) {
      close();
      return;
    }
    const { prefix, fragment } = splitRecipientInput(input.value);
    const needle = fragment.trim();
    if (!needle) {
      close();
      return;
    }
    const used = [prefix, ...others.map((other) => other.value)]
      .flatMap(parseRecipientText)
      .map((contact) => contact.address);
    items = matchContacts(contacts, needle, {
      limit: CONTACT_SUGGESTIONS,
      exclude: used,
    });
    render();
  };

  input.addEventListener('paste', (event) => {
    const text = event.clipboardData?.getData('text/plain');
    if (!text || !/[\r\n]/.test(text)) return;
    event.preventDefault();
    input.setRangeText(text.trim().replace(/[\r\n]+/g, ', '), input.selectionStart, input.selectionEnd, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  input.addEventListener('compositionstart', close);
  input.addEventListener('compositionend', update);
  input.addEventListener('input', (event) => {
    if (!event.isComposing) update();
  });
  input.addEventListener('focus', update);
  input.addEventListener('click', update);
  input.addEventListener('blur', close);
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (list.hidden) {
      if (event.key === 'ArrowDown' && input.value.trim()) update();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      activeIndex = (activeIndex + 1) % items.length;
      updateActive();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      activeIndex = activeIndex <= 0 ? items.length - 1 : activeIndex - 1;
      updateActive();
    } else if (event.key === 'Enter') {
      if (activeIndex >= 0) {
        event.preventDefault();
        choose(items[activeIndex]);
      } else {
        close();
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Tab') {
      close();
    }
  });
}
