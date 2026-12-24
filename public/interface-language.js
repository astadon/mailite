// 仅翻译应用自有的标签。账号名、主题、正文、附件和自定义文件夹保持原文。
const labels = {
  '暂无邮件':'No messages','当前页没有邮件':'No messages on this page','没有符合条件的邮件':'No messages match these filters',
  '未找到匹配的邮件':'No matches','这个文件夹里还没有邮件。':'This folder is empty.','清除筛选':'Clear filters',
  '清除搜索':'Clear search','在全部邮件中搜索':'Search all mail','回到第一页':'First page','搜索全部':'Search all',
  '关闭后将丢弃本次编辑的内容和附件。':'Your changes and attachments will be discarded.','丢弃并关闭':'Discard',
  '发送中…':'Sending…','服务器配置（必填）':'Server settings (required)','验证并保存':'Verify and save',
  '已恢复默认设置':'Defaults restored','已清除最近联系人':'Recent contacts cleared','已清除本次搜索':'Search cleared',
  '已清除邮件缓存':'Cache cleared','设置保存失败，请重试。':'Could not save settings. Please try again.',
  '移入废件箱':'Move to trash','永久删除':'Delete permanently','永久删除邮件':'Delete permanently','删除邮件':'Delete message',
  '撤销':'Undo','邮件已移入废件箱':'Moved to trash','邮件已永久删除':'Permanently deleted',
  '已标记为已读':'Marked as read','已标记为未读':'Marked as unread','邮件已发送':'Message sent',
  '设置':'Settings','设置 (⌘ / Ctrl + ,)':'Settings (⌘ / Ctrl + ,)','键盘快捷键（?）':'Shortcuts (?)',
  '打开键盘快捷键帮助':'Show shortcuts','刷新邮件列表':'Refresh messages','刷新':'Refresh',
  '搜索主题、发件人或收件人…':'Search subject, sender or recipient…','搜索当前文件夹的邮件':'Search this folder',
  '清空搜索':'Clear search','搜索':'Search','高级搜索':'Advanced','重置':'Reset','添加':'Add',
  '账户':'Accounts','添加账户':'Add account','文件夹':'Folders','收件箱':'Inbox','已发送':'Sent',
  '草稿箱':'Drafts','废件箱':'Trash','垃圾邮件':'Spam','全部邮件':'All mail','归档':'Archive','星标邮件':'Starred',
  '邮件':'Mail','未读':'Unread','星标':'Starred','全部已读':'Read all','只看未读邮件':'Unread only',
  '只看星标邮件':'Starred only','将当前文件夹全部标为已读':'Mark folder as read','选择一封邮件开始阅读':'Select a message to read',
  '写信':'Compose','写新邮件':'New message','快捷键':'Shortcuts','键盘快捷键':'Keyboard shortcuts',
  '新邮件':'New mail','开启新邮件系统通知':'Enable notifications','已开启新邮件系统通知，点击关闭':'Disable notifications',
  '欢迎使用轻邮 Mailite':'Welcome to Mailite',
  '连接 QQ 邮箱、Gmail、网易 163 或 126 邮箱，在本地安全地收发邮件。凭据仅加密保存在本机。':'Connect QQ Mail, Gmail, 163 or 126 Mail. Your credentials are encrypted on this device.',
  '连接 QQ 邮箱、Gmail 或网易 163 邮箱，在本地安全地收发邮件。凭据仅加密保存在本机。':'Connect your mailbox. Your credentials are encrypted on this device.',
  'QQ 邮箱':'QQ Mail','网易 163 邮箱':'163 Mail','网易 126 邮箱':'126 Mail','自定义邮箱':'Other accounts','自定义':'Custom',
  '添加 QQ 邮箱':'Add QQ Mail','添加 Gmail':'Add Gmail','添加 163 邮箱':'Add 163 Mail','添加 126 邮箱':'Add 126 Mail','添加自定义账户':'Add another account',
  '查看详细配置教程':'Setup guide','支持任意开启 IMAP/SMTP 的邮箱服务商。所有凭据仅保存在本机数据目录中。':'Any IMAP/SMTP provider is supported. Credentials stay on this device.',
  '登录 QQ 邮箱网页版，进入「设置 → 账户」。':'Open Settings → Account in QQ Mail.',
  '开启 IMAP/SMTP 服务，并按提示生成授权码。':'Enable IMAP/SMTP and generate an authorization code.',
  '添加账户时填写邮箱地址与授权码（不是 QQ 密码）。':'Enter your email address and authorization code.',
  '打开':'Open','Google 账号安全性':'Google Account Security','页面，开启「两步验证」。':'and enable 2-Step Verification.',
  ['应用专用密码']: 'App passwords','页面，创建并复制 16 位密码（找不到入口请看详细教程）。':'and create a 16-character password.',
  '在':'In','Gmail IMAP 设置':'Gmail IMAP settings','中启用 IMAP，保存后回到轻邮填写邮箱与密码。':'enable IMAP, save, then return to Mailite.',
  '登录':'Sign in to','网易 163 邮箱网页版':'163 Mail','网易 126 邮箱网页版':'126 Mail','，进入「设置 → POP3/SMTP/IMAP」。':' and open Settings → POP3/SMTP/IMAP.',
  '开启 IMAP/SMTP 服务，按提示生成客户端授权码。':'Enable IMAP/SMTP and generate an app password.',
  '填写完整的 @163.com 地址和授权码。':'Enter your full @163.com address and app password.',
  '填写完整的 @126.com 地址和授权码。':'Enter your full @126.com address and app password.',
  '当前处于离线状态，仅可查看已缓存邮件':'You are offline. Showing cached messages only.',
  '实时监听':'Live','离线缓存':'Offline','默认走系统代理':'System proxy by default',
  'AES-256-GCM 本地加密 · 直连邮箱服务商 · 无云端中转':'AES-256-GCM local encryption · Direct IMAP/SMTP · No cloud relay',
  '发现上次未发送的本地草稿':'Unsent local draft found','恢复草稿':'Restore draft','丢弃':'Discard','带入原附件':'Include original attachments',
  '取消':'Cancel','确定':'OK','删除':'Delete','保存':'Save','编辑':'Edit','关闭':'Close','重试':'Retry','加载中…':'Loading…',
  '加载更多':'Load more','重试加载':'Retry','主题':'Subject','发件人':'From','收件人':'To','抄送':'Cc','密送':'Bcc','正文':'Message',
  '发送':'Send','发送邮件':'Send message','回复':'Reply','回复邮件':'Reply','全部回复':'Reply all','转发':'Forward','转发邮件':'Forward',
  '移动到…':'Move to…','打印预览':'Print preview','加星标':'Star','取消星标':'Unstar','标记为已读':'Mark read','标记为未读':'Mark unread',
  '返回列表':'Back','上一封':'Previous','下一封':'Next','起始日':'From date','结束日':'To date','有附件':'Has attachment',
  '输入主题关键词':'Subject keywords','姓名或邮箱地址':'Name or email','输入姓名或邮箱地址':'Name or email','输入抄送地址':'Cc address',
  '其他收件人看不到密送地址':'Hidden from other recipients','添加邮箱账户':'Add mail account','编辑邮箱账户':'Edit account',
  '服务商':'Provider','显示名称':'Display name','（可选）':' (optional)','邮箱地址':'Email address',['授权码']: 'Authorization code',
  ['客户端授权码']: 'App password','邮件签名':'Signature','查看服务器配置':'Server settings','验证并添加':'Verify and add',
  '确认发送邮件？':'Send this message?','确认关闭写信窗口？':'Discard this message?','恢复默认设置？':'Restore defaults?',
  '恢复默认':'Restore','将重置偏好和账号排序，保留邮箱账户、授权信息和各账号签名。':'Reset preferences and account order. Accounts, credentials and account signatures will be kept.',
  '仅本次加载远程图片':'Load images once','添加附件':'Attach files','移除':'Remove','标为已读':'Mark read','标为未读':'Mark unread',
  '列表导航':'Navigation','阅读邮件':'Reading','其他':'Other','打开本帮助':'Show this help','聚焦搜索框':'Focus search',
  '搜索当前文件夹':'Search folder','下移高亮':'Move down','上移高亮':'Move up','打开高亮的邮件':'Open message',
  '切换星标':'Toggle star','给高亮邮件加星/取消星标':'Toggle star','将高亮邮件标为已读':'Mark read','将高亮邮件标为未读':'Mark unread',
  '全选已加载邮件':'Select loaded messages','关闭阅读区，返回列表':'Back to list','点击勾选框':'Click checkbox',
  '连续选择或取消选择':'Select range','关闭弹窗、侧栏或取消选择':'Dismiss or clear selection','补全联系人、转到下一栏或在正文换行':'Complete address, advance or insert line break',
};
export const SHORTCUT_EN_LABELS = {
  '/': 'Search',
  c: 'Compose',
  j: 'Next',
  k: 'Previous',
  u: 'Back',
  r: 'Reply',
  a: 'Reply all',
  f: 'Forward',
  p: 'Print',
  s: 'Star',
  '?': 'Help',
};

export function hasTranslation(label) {
  return Object.hasOwn(labels, label);
}

export function ui(label) {
  return document.documentElement.lang === 'en' && Object.hasOwn(labels,label) ? labels[label] : label;
}
const originals = new WeakMap();
export function localize(root) {
  const controls = root.querySelectorAll('.offline-banner,.topbar button,.topbar input,.section-head > *,.list-head-actions button,.batch-bar button,.onboarding :is(h1,h3,li,a,p,button,.provider-meta,.onboarding-trust span),.placeholder-title,.placeholder-hints,.reader-toolbar :is(button,.btn-text),.reader-footer-actions button,.modal:not(.settings) :is(.modal-header h2,.field-label,.optional,summary,button,input,textarea,.shortcut-section h3,.shortcut-row dd,.inbox-search label,.search-options span)');
  for (const node of controls) {
    const attrs = originals.get(node) || {};
    for (const name of ['title','placeholder','aria-label']) {
      const value = node.getAttribute(name);
      if (value && Object.hasOwn(labels,value)) attrs[name] = value;
      if (attrs[name]) node.setAttribute(name,ui(attrs[name]));
    }
    originals.set(node,attrs);
    for (const child of node.childNodes) {
      if (child.nodeType !== Node.TEXT_NODE) continue;
      const original = originals.get(child) || child.data;
      if (!Object.hasOwn(labels,original.trim())) continue;
      originals.set(child,original);
      child.data = original.replace(original.trim(),ui(original.trim()));
    }
  }
}
