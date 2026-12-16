export function removeAccountData(storage, id) {
  // 仅在用户删除账户时清理旧版遗留的数据。
  const base = 'mailite:draft:' + id;
  for (let i = storage.length - 1; i >= 0; i--) {
    const key = storage.key(i);
    if (key === base || key.startsWith(base + ':') ||
        key === 'mailite:folder:' + id || key === 'mailite:contacts:' + id) {
      storage.removeItem(key);
    }
  }
}
