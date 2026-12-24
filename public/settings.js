import { defaults, shortcuts, validateSettings } from './preferences.js';
import { SHORTCUT_EN_LABELS } from './interface-language.js';
import { api } from './api.js';

const sections = [
  ['通用设置|General','M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-8 2v4'],
  ['外观与布局|Appearance','M4 4h16v16H4zM10 4v16m0-10h10'],
  ['账号管理|Accounts','M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21v-2a8 6 0 0 1 16 0v2'],
  ['阅读与操作|Reading','M2 5q5-3 10 0 5-3 10 0v15q-5-3-10 0-5-3-10 0zM12 5v15'],
  ['写信与发送|Composing','M4 20l1-5L17 3l4 4L9 19zM14 6l4 4'],
  ['消息通知|Notifications','M6 8a6 6 0 0 1 12 0q0 6 3 9H3q3-3 3-9M10 21h4'],
  ['网络与性能|Network','M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M3 12h18M12 3q8 9 0 18-8-9 0-18'],
  ['隐私与数据|Privacy','M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM9 12l2 2 4-4'],
  ['快捷键|Shortcuts','M2 5h20v14H2zM6 9h.1M10 9h.1M14 9h.1M18 9h.1M8 15h8'],
  ['关于轻邮|About','M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M12 11v5M12 7h.01'],
];
const colors = { blue:'#2563eb', purple:'#8054da', green:'#12835d', orange:'#c45610' };
const el = (tag, cls = '', text = '') => {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
};
export function applyAppearance(p) {
  const root = document.documentElement;
  root.lang = p.language === 'en' ? 'en' : 'zh-CN';
  const dark = p.theme === 'dark' || (p.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  root.dataset.theme = dark ? 'dark' : 'light';
  root.dataset.mode = p.theme;
  root.classList.toggle('legacy-theme',!CSS.supports('color','light-dark(black, white)'));
  root.style.colorScheme = p.theme === 'system' ? 'light dark' : root.dataset.theme;
  for (const k of ['density','snippets','avatars','motion','pane','font']) root.dataset[k] = p[k];
  for (const k of ['sidebar','list']) root.style.setProperty('--'+k+'-width', p[k] ? p[k]+'px' : '');
  root.style.setProperty('--mail-size',p.bodySize+'px');
  for (const key of ['accent','accent-soft','accent-hover','blue']) root.style.removeProperty('--'+key);
  if (p.accent !== 'blue') {
    const color = colors[p.accent];
    root.style.setProperty('--blue',color);
    root.style.setProperty('--accent',dark ? 'color-mix(in srgb,'+color+' 58%,white)' : color);
    root.style.setProperty('--accent-soft','color-mix(in srgb,var(--accent) 14%,var(--panel))');
    root.style.setProperty('--accent-hover','color-mix(in srgb,var(--accent) 85%,var(--text))');
  }
}

export function openSettings(ctx) {
  const { p, icon, toast, accounts, save } = ctx;
  let tab = 0;
  const tr = label => {
    const [zh,en] = label.split('|');
    return p.language === 'en' && en ? en : zh;
  };
  const overlay = el('div','modal-overlay');
  const dialog = el('div','modal settings');
  dialog.setAttribute('role','dialog');
  dialog.setAttribute('aria-modal','true');
  dialog.setAttribute('aria-labelledby','settings-title');
  const header = el('header','modal-header');
  const title = el('h2');
  title.id = 'settings-title';
  function button(name, fn, cls = 'btn small') {
    const b = el('button',cls,tr(name));
    b.type = 'button';
    b.onclick = fn;
    return b;
  }
  const close = button('',()=>ctx.close(overlay),'modal-close');
  close.append(icon(['M6 6l12 12M18 6 6 18']));
  const status = el('span','pref-status');
  status.setAttribute('role','status');
  header.append(title,status,close);
  const layout = el('div','pref-layout');
  const nav = el('nav','pref-nav');
  const panel = el('section','pref-panel');
  layout.append(nav,panel);
  dialog.append(header,layout);
  overlay.append(dialog);
  let group;
  let seq = 0;
  let tabController = null;
  function abortTabRequests() {
    tabController?.abort();
    tabController = null;
  }
  function change(key, value, repaint = false) {
    const current = ++seq;
    try { validateSettings({[key]:value}); }
    catch (e) { toast(e.message,'error'); render(); return; }
    status.textContent = tr('保存中…|Saving…');
    save({[key]:value}).then(ok => {
      if (current === seq) status.textContent = ok ? tr('已保存|Saved') : tr('保存失败|Save failed');
      if (!ok && dialog.isConnected) render();
    });
    if (repaint) render(true);
  }
  function block(name) {
    panel.append(el('h4','',tr(name)));
    group = el('div','pref-group');
    panel.append(group);
  }
  function row(name, control, note = '') {
    const box = el('div','pref-row');
    const text = el('div','pref-label',tr(name));
    if (note) text.append(el('small','',tr(note)));
    if (control.matches('input,select,textarea')) control.setAttribute('aria-label',tr(name));
    box.append(text,control);
    group.append(box);
    return control;
  }
  function field(key,name,options,note) {
    const bool = typeof p[key] === 'boolean';
    const input = el(options ? 'select' : key === 'signature' ? 'textarea' : 'input');
    input.name = key;
    if (options) {
      for (const [value,label] of Object.entries(options)) {
        const account = value && ['startup','sender'].includes(key);
        input.add(new Option(account ? label : tr(label),value));
      }
      input.value = p[key];
      if (input.selectedIndex < 0) input.selectedIndex = 0;
    } else if (bool) {
      input.type = 'checkbox';
      input.setAttribute('role','switch');
      input.checked = p[key];
    } else {
      if (key === 'start' || key === 'end') input.type = 'time';
      if (key === 'port') { input.type = 'number'; input.min = 1; input.max = 65535; }
      input.value = p[key];
      if (key === 'signature' || key === 'host') input.maxLength = key === 'host' ? 253 : 2000;
    }
    input.onchange = () => change(key, bool ? input.checked : typeof p[key] === 'number' ? Number(input.value) : input.value,
      ['updateAuto','updateProxy','language','proxy','fallbackProxy','scope','quiet','privateNotice','pane'].includes(key));
    return row(name,input,note);
  }
  const options = (values,unit='') => Object.fromEntries(values.map(n => [n,n+unit]));
  const accountsById = () => Object.fromEntries(accounts().map(a=>[a.id,a.label || a.email]));
  const minutes = options([1,5,10],' min');
  const off = '关闭|Off';
  const normal = '标准|Standard';
  function action(label,caption,fn,description) { return row(label,button(caption,fn),description); }
  function switchControl(checked, onChange) {
    const input = el('input');
    input.type = 'checkbox';
    input.setAttribute('role','switch');
    input.checked = checked;
    input.onchange = () => onChange(input.checked);
    return input;
  }
  function toggle(label,checked,fn) {
    return row(label,switchControl(checked,fn));
  }
  function updateAccountProfile(id, patch) {
    change('profiles', { ...p.profiles, [id]: { ...p.profiles[id], ...patch } });
  }
  function accountsPage() {
    block('发件与同步|Sending and sync');
    field('sender','默认发件账号|Default sender',{'':'当前账号|Current account',...accountsById()},'回复和转发沿用原账号|Replies and forwards use the original account');
    action('邮箱账户|Mail accounts','添加账户|Add account',()=>ctx.edit());
    let dragged;
    for (const account of accounts()) {
      const { id, email } = account;
      const profile = p.profiles[id] || {};
      const update = patch => updateAccountProfile(id, patch);
      const item = el('details','pref-group pref-account');
      const summary = el('summary','',email);
      summary.draggable = true;
      summary.ondragstart = e => { dragged = account; e.dataTransfer.setData('text/plain',id); };
      summary.ondragend = () => { dragged = null; };
      summary.ondragover = e => { if (dragged?.provider === account.provider) e.preventDefault(); };
      summary.ondrop = e => {
        e.preventDefault();
        if (!dragged || dragged.provider !== account.provider || dragged === account) return;
        const order = accounts().map(a=>a.id);
        const to = order.indexOf(id);
        order.splice(order.indexOf(dragged.id),1);
        order.splice(to,0,dragged.id);
        ctx.reorder(order);
        render(true);
      };
      item.append(summary);
      panel.append(item);
      group = item;
      const tools = el('div','pref-tools');
      tools.append(button('编辑|Edit',()=>ctx.edit(account)),button('测试连接|Test',e=>diagnose(account,e.currentTarget)),
        button('删除|Remove',()=>ctx.remove(id),'btn small danger'));
      group.append(tools);
      const avatar = el('input');
      avatar.value = profile.avatar || '';
      avatar.maxLength = 6;
      avatar.placeholder = 'Aa';
      avatar.onchange = () => update({avatar:avatar.value.trim()});
      row('头像文字|Initials',avatar);
      const color = el('input');
      color.type = 'color';
      color.value = profile.color || colors.blue;
      color.onchange = () => update({color:color.value});
      row('标识颜色|Badge color',color);
      toggle('自动同步|Auto sync',profile.sync !== false,sync => update({sync}));
      toggle('新邮件通知|Notifications',profile.notify !== false,notify => update({notify}));
      row('上次同步|Last sync',el('span','',ctx.lastSync(id)));
      row('连接状态|Connection',el('span','pref-result',ctx.results.get(id) || tr('未测试|Not tested')));
    }
    panel.append(el('p','pref-note',tr('拖动邮箱地址调整同一服务商内的顺序。编辑可修改签名和连接信息。|Drag to reorder within a provider. Edit to change signature and connection details.')));
  }
  async function diagnose(account,btn) {
    btn.disabled = true;
    let start;
    let result;
    try {
      if (!await ctx.flush()) throw Error(tr('请先保存网络设置|Save network settings first'));
      start = performance.now();
      await api.testAccount(account.id);
      result = 'IMAP + SMTP · '+Math.round(performance.now()-start)+' ms';
    } catch (error) { result = tr('连接失败|Failed') + ' · ' + error.message; }
    ctx.results.set(account.id,result);
    const target = btn.closest('.pref-account')?.querySelector('.pref-result') || btn.closest('.pref-row')?.querySelector('small');
    if (target) target.textContent = result;
    btn.disabled = false;
  }
  function render(keep = false) {
    abortTabRequests();
    tabController = new AbortController();
    const { signal } = tabController;
    const focused = keep && panel.contains(document.activeElement) ? document.activeElement : null;
    const focusName = focused?.getAttribute?.('name') || '';
    const focusId = focused?.id || '';
    const scroll = keep ? panel.scrollTop : 0;
    title.textContent = tr('设置|Settings');
    close.setAttribute('aria-label',tr('关闭设置|Close settings'));
    nav.replaceChildren();
    sections.forEach(([label,path],i) => {
      const b = button(label,()=>{tab=i;render();nav.children[i].focus({preventScroll:true});},'pref-nav-item');
      b.prepend(icon([path],17));
      if (tab === i) b.setAttribute('aria-current','page');
      nav.append(b);
    });
    nav.children[tab].scrollIntoView({block:'nearest',inline:'nearest'});
    panel.replaceChildren(el('h3','',tr(sections[tab][0])));
    switch(tab) {
      case 0:
        block('启动|Startup');
        field('startup','启动时打开|Start with',{'':'上次使用的账号|Last account',...accountsById()});
        field('folder','默认文件夹|Default folder',{last:'上次浏览|Last folder',inbox:'收件箱|Inbox'});
        block('邮件列表|Mail list');
        field('refresh','自动刷新|Refresh interval',{0:off,30:'30 s',60:'1 min',180:'3 min',300:'5 min',600:'10 min'});
        field('pageSize','每页邮件数量|Messages per page',options([20,30,50]));
        block('语言|Language');
        field('language','界面语言|Language',{zh:'简体中文',en:'English'});
        break;
      case 1: {
        block('外观|Appearance');
        const modes = el('div','pref-themes');
        for (const [key,label] of Object.entries({system:'跟随系统|System',light:'浅色|Light',dark:'深色|Dark'})) {
          const b = button(label,()=>change('theme',key,true),'pref-theme');
          b.dataset.mode = key;
          b.setAttribute('aria-pressed',String(key===p.theme));
          b.prepend(el('span'));
          modes.append(b);
        }
        group.append(modes);
        const dots = el('div','pref-colors');
        for (const [k,c] of Object.entries(colors)) {
          const dot = button('',()=>change('accent',k,true),'');
          dot.style.backgroundColor = c;
          dot.setAttribute('aria-label',tr({blue:'蓝色|Blue',purple:'紫色|Purple',green:'绿色|Green',orange:'橙色|Orange'}[k]));
          dot.setAttribute('aria-pressed',String(p.accent===k));
          dots.append(dot);
        }
        row('强调色|Accent',dots);
        field('font','界面字号|Interface size',{small:'小|Small',normal,large:'大|Large'});
        field('bodySize','邮件正文字号|Message size',options(Array.from({length:13},(_,i)=>i+12),' px'));
        field('motion','界面动画|Animations');
        block('布局|Layout');
        field('density','列表密度|Density',{compact:'紧凑|Compact',normal,loose:'宽松|Relaxed'});
        field('snippets','邮件摘要|Preview lines',{0:'不显示|None',1:'1',2:'2'});
        field('avatars','发件人头像|Sender avatars');
        field('pane','阅读窗格|Reading pane',{right:'右侧|Right',bottom:'底部|Bottom',hidden:'隐藏|Hidden'});
        action('栏宽|Column widths','恢复自动|Reset',()=>{change('sidebar',0);change('list',0);},'拖动主界面的分隔线调整宽度|Drag dividers in the main window');
        break;
      }
      case 2: accountsPage(); break;
      case 3:
        block('阅读|Reading');
        field('seenDelay','标记为已读|Mark read',{0:'立即|Immediately',3:'3 s',5:'5 s',[-1]:'手动|Manually'});
        field('remote','自动加载远程图片|Load remote images',null,'远程图片可能向发件人透露打开记录|Remote images may reveal opens');
        field('imageCache','临时缓存远程图片|Cache remote images in memory',null,'自动加载和正文缓存开启时，最多在内存中保留 3 封图文邮件，5 分钟后释放。|Keep up to 3 illustrated messages in memory for 5 minutes when automatic loading and message caching are on.');
        field('darkMail','正文适配深色模式|Dark mode for messages');
        field('position','记忆阅读位置|Remember scroll position');
        field('oldest','最早的邮件优先|Oldest first');
        field('more','自动加载下一页|Load more on scroll');
        block('删除|Deletion');
        field('confirmDelete','删除前确认|Confirm deletion',null,'永久删除始终确认|Always confirm permanent deletion');
        field('afterDelete','删除后打开|After deleting',{next:'下一封|Next',previous:'上一封|Previous',list:'返回列表|Back to list'});
        field('undo','撤销删除时限|Undo window',options([5,10,15,30],' s'));
        break;
      case 4:
        block('发件与签名|Sender and signature');
        field('sender','默认发件账号|Default sender',{'':'当前账号|Current account',...accountsById()});
        field('signature','默认签名|Default signature',null,'优先使用账号独立签名|Account signatures take priority');
        field('signNew','新邮件自动插入签名|Sign new messages');
        field('signReply','回复和转发插入签名|Sign replies and forwards');
        field('quote','回复保留原文|Quote replies');
        block('写信|Composing');
        field('cc','展开抄送|Show Cc');
        field('bcc','展开密送|Show Bcc');
        field('autocomplete','收件人自动补全|Suggest recipients');
        action('最近联系人|Recent contacts','清除|Clear',ctx.clearContacts);
        field('confirmSend','发送前确认|Confirm sending');
        field('confirmClose','丢弃编辑前确认|Confirm discard');
        break;
      case 5: {
        block('系统通知|System notifications');
        const paused = el('p','pref-note',tr('总开关已关闭。账号设置仍可修改，重新开启后生效。|System notifications are off. Account preferences apply when you turn them back on.'));
        paused.hidden = ctx.notify();
        const enabled = toggle('新邮件系统通知|System notifications',ctx.notify(),async()=> {
          enabled.disabled = true;
          try {
            await ctx.toggleNotify();
          } finally {
            enabled.checked = ctx.notify();
            paused.hidden = enabled.checked;
            enabled.disabled = !ctx.supported();
          }
        });
        enabled.disabled = !ctx.supported();
        if (enabled.disabled) group.append(el('p','pref-note',tr('当前环境不支持系统通知|System notifications unavailable')));

        block('按邮箱账号通知|Notifications by account');
        group.before(paused);
        const mailboxes = accounts();
        if (!mailboxes.length) {
          const empty = el('div','pref-row');
          empty.append(el('div','pref-label',tr('添加邮箱账号后可在这里设置通知。|Add a mail account to manage its notifications.')));
          group.append(empty);
        }
        for (const { id, label, email } of mailboxes) {
          const box = el('div','pref-row');
          const control = switchControl(p.profiles[id]?.notify !== false, notify => updateAccountProfile(id, { notify }));
          control.id = 'pref-account-notify-' + id;
          const name = el('label','pref-label',label || email);
          name.htmlFor = control.id;
          if (label && label !== email) name.append(el('small','',email));
          box.append(name,control);
          group.append(box);
        }
        block('通知内容与行为|Notification behavior');
        field('sound','提示音|Sound');
        field('badge','Dock 未读角标|Dock unread count',null,'macOS 桌面版|macOS desktop');
        field('background','后台接收通知|Notify in background');
        field('privateNotice','隐藏通知详情|Hide notification details');
        if (!p.privateNotice) {
          field('showFrom','显示发件人|Sender');
          field('showSubject','显示主题|Subject');
          field('showPreview','显示摘要|Snippet');
        }
        block('勿扰模式|Do not disturb');
        field('quiet','定时勿扰|Scheduled silence');
        if (p.quiet) {
          field('start','开始时间|From');
          field('end','结束时间|Until',null,'起止时间相同表示全天|Equal times mute all day');
        }
        break;
      }
      case 6:
        block('收发代理|Mail proxy');
        field('proxy','代理方式|Proxy',{direct:'直连|Direct',system:'系统代理|System',http:'HTTP',socks5:'SOCKS5'});
        if (p.proxy === 'direct') {
          field('fallbackProxy','收信直连失败时使用系统代理|Use system proxy if direct IMAP fails');
        }
        if (p.proxy !== 'direct' || p.fallbackProxy) {
          field('scope','代理范围|Scope',{gmail:'仅 Gmail|Gmail only',all:'全部账号|All accounts',selected:'指定账号|Selected'});
          if (p.scope === 'selected') for (const a of accounts()) toggle(a.email,p.proxyAccounts.includes(a.id),on =>
            change('proxyAccounts',on ? [...p.proxyAccounts,a.id] : p.proxyAccounts.filter(id=>id!==a.id)));
          if (['socks5','http'].includes(p.proxy)) {
            field('host','代理主机|Host');
            field('port','端口|Port');
          } else group.append(el('p','pref-note',tr('读取系统静态代理或环境变量，不支持 PAC。|Static proxies and environment variables only. No PAC.')));
        }
        block('连接与缓存|Connections and cache');
        field('ip','IP 优先级|IP preference',{auto:'自动|Auto',ipv4:'IPv4',ipv6:'IPv6'});
        field('timeout','连接超时|Timeout',options([10,20,30,60],' s'));
        field('retries','建连重试次数|Connection retries',options([0,1,2,3]));
        field('concurrency','后台并发账号数|Parallel accounts',options([1,2,3,4,5]));
        field('preload','切换账号预加载|Preload inboxes');
        field('listCache','列表缓存|List cache',options([1,5,15,30],' min'));
        field('bodyCache','正文内存缓存|Message memory cache',{0:off,...minutes,15:'15 min'});
        field('prefetch','空闲时预加载正文|Preload messages when idle');
        field('diskCache','加密本地缓存|Encrypted local cache',{0:off,...options([100,250,500,1024],' MB')});
        block('连接诊断|Diagnostics');
        const stats = api.networkStats(signal).catch(() => ({}));
        action('收信连接|Incoming connections','重新连接|Reconnect',async () => {
          await ctx.reconnect();
          if (dialog.isConnected) render(true);
        });
        if (!accounts().length) group.append(el('p','pref-note',tr('添加邮箱后可测试连接|Add an account to test connectivity')));
        for (const a of accounts()) {
          const mode = !navigator.onLine ? '离线|Offline' : !p.refresh || p.profiles[a.id]?.sync === false
            ? '手动同步|Manual' : ctx.listening(a.id) ? '实时监听|Live' : '定时同步|Polling';
          action(a.email,'检测|Test',e=>diagnose(a,e.currentTarget),
            ctx.results.get(a.id) || [tr(mode), tr('上次同步|Last sync') + ' ' + ctx.lastSync(a.id)].join(' · '));
          const details = el('p', 'pref-note');
          const reads = ctx.readStats(a.id);
          group.append(details);
          stats.then(data => {
            if (signal.aborted || !details.isConnected) return;
            const connection = data[a.id];
            const parts = [];
            if (connection?.route) {
              const routes = { direct: '直连|Direct', proxy: '代理|Proxy', fallback: '备用代理|Fallback proxy' };
              parts.push(tr(routes[connection.route]) + ' ' + connection.elapsed + ' ms');
            }
            if (connection?.requests) {
              parts.push(tr('连接复用|Connection reuse') + ' ' + Math.round(100 * connection.reused / connection.requests) + '%');
              parts.push(tr('重连|Reconnects') + ' ' + connection.reconnects);
              for (const [key, label] of [['listMs','列表|List'],['writeMs','写入|Write'],['folderMs','目录|Folders']]) {
                if (Number.isFinite(connection[key])) parts.push(tr(label) + ' ' + connection[key] + ' ms');
              }
            }
            if (connection?.issue) parts.push(connection.issue);
            if (reads) {
              parts.push(tr('平均读信|Average read') + ' ' + reads.average + ' ms');
              parts.push(tr('缓存命中率|Cache hits') + ' ' + reads.percent + '% (' + reads.count + ')');
            }
            if (parts.length) details.textContent = parts.join(' · ');
            else details.remove();
          });
        }
        break;
      case 7: {
        block('本机数据|Local data');
        const location = el('code','','…');
        row('存储位置|Location',location);
        api.settingsInfo(signal).then(info=>{ if (!signal.aborted && location.isConnected) location.textContent=info.dataDir; }).catch(()=>{ if (!signal.aborted && location.isConnected) location.textContent='—'; });
        const used = el('span','','…');
        row('本地邮件缓存|Local mail cache',used);
        api.localMail({}, signal).then(info => {
          if (!signal.aborted && used.isConnected) used.textContent = ((info.bytes || 0) / 1048576).toFixed(1) + ' MB';
        }).catch(() => { if (!signal.aborted && used.isConnected) used.textContent = '—'; });
        action('邮件缓存|Mail cache','清除|Clear',async()=>{await ctx.clearCache();render(true);},ctx.cacheSize());
        for (const account of accounts()) {
          action(account.email,'清除缓存|Clear cache',async()=>{await ctx.clearCache(account.id);render(true);});
        }
        action('搜索记录|Search history','清除|Clear',ctx.clearSearch,'搜索仅保留在当前会话|Session only');
        action('最近联系人|Recent contacts','清除|Clear',ctx.clearContacts);
        field('privateNotice','隐藏通知详情|Hide notification details');
        block('重置|Reset');
        action('恢复默认设置|Restore defaults','恢复默认|Restore',async()=>{if(await ctx.reset()) render();},
          '保留邮箱、授权信息和账号签名|Keep accounts, credentials and account signatures');
        break;
      }
      case 8:
        block('键盘操作|Keyboard');
        field('singleKeys','启用单键快捷键|Single-key shortcuts');
        action('全部快捷键|All shortcuts','查看|View',ctx.help);
        action('自定义按键|Custom keys','恢复默认|Reset',()=>change('keys',{},true));
        block('单键快捷键|Single keys');
        for (const [key,label] of Object.entries(shortcuts)) {
          const input = el('input','pref-key');
          input.maxLength=1;
          input.value=p.keys[key] || key;
          input.onchange = ()=>change('keys',{...p.keys,[key]:input.value.toLowerCase()});
          row(p.language === 'en' ? (SHORTCUT_EN_LABELS[key] || label) : label, input);
        }
        break;
      case 9: {
        const brand = el('div','pref-brand');
        const mark = el('img');
        mark.src = '/mailite-icon.svg';
        mark.alt = '';
        mark.width = 52;
        mark.height = 52;
        brand.append(mark);
        panel.append(brand);
        const version = el('strong','','Mailite');
        brand.append(version);
        api.settingsInfo(signal).then(info=>{ if (!signal.aborted && version.isConnected) version.textContent='Mailite  v'+info.version; }).catch(()=>{});
        if (ctx.updates) {
          block('软件更新|Software updates');
          const check = action('更新状态|Update status','检查更新|Check for updates',()=>{},' ');
          const note = check.parentElement.querySelector('small');
          note.setAttribute('role','status');
          ctx.updates.bind(check,note);
          field('updateAuto','自动检查更新|Check automatically');
          if (p.updateAuto) {
            field('updateFrequency','检查频率|Check frequency',{startup:'每次启动|At startup',daily:'每天|Daily',weekly:'每周|Weekly'});
            field('updateDownload','自动下载更新|Download automatically',null,'安装前会询问你|Ask before installing');
            field('updateNotify','突出显示左下角的更新入口|Highlight available updates');
          }
          field('updateChannel','更新通道|Release channel',{stable:'正式版|Stable',preview:'预览版|Preview'});
          field('updateProxy','更新代理|Update proxy',{system:'系统代理|System',direct:'直连|Direct',custom:'自定义代理|Custom'},
            p.updateProxy === 'custom' ? '使用「网络与性能」中的主机、端口和代理类型|Uses host, port and type from Network settings' : '');
        }
        block('项目|Project');
        for (const [label,path] of [...(ctx.updates ? [] : [['检查更新|Check for updates','/releases/latest']]),['更新日志|Changelog','/releases'],['GitHub',''],['问题反馈|Feedback','/issues/new'],['开源许可证|License','/blob/main/LICENSE']]) {
          const link = el('a','',tr(label)+' ↗');
          link.target='_blank'; link.rel='noopener noreferrer';
          link.href='https://github.com/astadon/mailite'+path;
          const line=el('div','pref-row');line.append(link);group.append(line);
        }
        action('脱敏诊断信息|Anonymous diagnostics','复制|Copy',async()=>{
          try {
            await navigator.clipboard.writeText([version.textContent,navigator.platform,'accounts='+accounts().length,
              'theme='+p.theme,'proxy='+p.proxy,'timeout='+p.timeout,'cache='+ctx.cacheSize()].join('\n'));
            toast(tr('已复制诊断信息|Diagnostics copied'),'success');
          } catch { toast(tr('无法访问剪贴板|Clipboard unavailable'),'error'); }
        });
        break;
      }
    }
    ctx.updates?.paint();
    panel.scrollTop = scroll;
    if (keep && (focusName || focusId)) {
      const target = (focusId && panel.querySelector(`#${CSS.escape(focusId)}`))
        || (focusName && panel.querySelector(`[name="${CSS.escape(focusName)}"]`));
      if (target instanceof HTMLElement) target.focus({ preventScroll: true });
    }
  }
  render();
  ctx.show(overlay, {
    canClose: () => {
      if (dialog.contains(document.activeElement)) document.activeElement.blur();
      return true;
    },
    onClose: abortTabRequests,
  });
}

export function installDividers(save) {
  const workspace = document.querySelector('.workspace');
  for (const [name, selector, min, max, label] of [
    ['sidebar', '.sidebar', 180, 420, '调整侧栏宽度'],
    ['list', '.list-pane', 260, 680, '调整邮件列表宽度'],
  ]) {
    const pane = workspace.querySelector(selector);
    const bar = el('div', 'pane-divider divider-' + name);
    bar.setAttribute('role', 'separator');
    bar.setAttribute('aria-orientation', 'vertical');
    bar.setAttribute('aria-label', label);
    bar.setAttribute('aria-valuemin', String(min));
    bar.setAttribute('aria-valuemax', String(max));
    bar.tabIndex = 0;
    workspace.append(bar);
    const update = () => {
      bar.style.left = pane.offsetLeft + pane.offsetWidth + 'px';
      bar.setAttribute('aria-valuenow', String(Math.round(pane.offsetWidth)));
    };
    const observer = new ResizeObserver(update);
    observer.observe(pane);
    observer.observe(workspace.querySelector('.sidebar'));
    bar.ondblclick = () => save({ [name]: 0 });
    bar.onkeydown = event => {
      if (event.key === 'Home') {
        event.preventDefault();
        document.documentElement.style.removeProperty('--' + name + '-width');
        save({ [name]: 0 });
        return;
      }
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const delta = event.key === 'ArrowRight' ? 16 : -16;
      const width = Math.round(Math.max(min, Math.min(max, pane.offsetWidth + delta)));
      document.documentElement.style.setProperty('--' + name + '-width', width + 'px');
      save({ [name]: width });
    };
    bar.onpointerdown = event => {
      if (event.button !== 0) return;
      event.preventDefault();
      bar.setPointerCapture(event.pointerId);
      const x = event.clientX, initial = pane.offsetWidth;
      let width;
      bar.onpointermove = e => {
        width = Math.round(Math.max(min,Math.min(max,initial+e.clientX-x)));
        document.documentElement.style.setProperty('--'+name+'-width',width+'px');
      };
      bar.onlostpointercapture = () => {
        bar.onpointermove = null;
        if (width) save({[name]:width});
      };
    };
  }
}
