// 浏览器与本地服务共用选项约束，旧配置缺失的字段使用默认值。
export const shortcuts = {
  '/': '搜索', c: '写信', j: '下一封', k: '上一封', u: '返回列表',
  r: '回复', a: '全部回复', f: '转发', p: '打印预览', s: '切换星标', '?': '快捷键帮助',
};
export const defaults = {
  updateAuto: true, updateFrequency: 'daily', updateChannel: 'stable', updateDownload: false,
  updateNotify: true, updateProxy: 'system', updateLast: 0, updateSkip: '', updateLater: '', updateResume: null,
  startup: '', lastAccount: '', lastFolders: {}, folder: 'last', refresh: 60, pageSize: 20, language: 'zh',
  theme: 'system', accent: 'blue', font: 'normal', bodySize: 16, density: 'normal',
  snippets: 1, avatars: true, pane: 'right', sidebar: 0, list: 0, motion: true,
  profiles: {}, sender: '', seenDelay: 0, remote: true, imageCache: true, confirmDelete: true, afterDelete: 'next',
  undo: 10, oldest: false, more: true, position: true, darkMail: true,
  signature: '', signNew: true, signReply: true, quote: true, cc: false, bcc: false,
  confirmSend: false, autocomplete: true, confirmClose: true,
  sound: false, showFrom: true, showSubject: true, showPreview: false, badge: true,
  background: true, quiet: false, start: '22:00', end: '08:00', privateNotice: false,
  proxy: 'system', scope: 'gmail', proxyAccounts: [], host: '127.0.0.1', port: 7890,
  ip: 'auto', timeout: 20, retries: 1, concurrency: 2, preload: true,
  listCache: 5, bodyCache: 15, diskCache: 500, prefetch: true, fallbackProxy: false, singleKeys: true, keys: {},
};
const choices = {
  updateFrequency: ['startup','daily','weekly'], updateChannel: ['stable','preview'],
  updateProxy: ['system','direct','custom'],
  folder: ['last','inbox'], refresh: [0,30,60,180,300,600], pageSize: [20,30,50],
  language: ['zh','en'], theme: ['system','light','dark'], accent: ['blue','purple','green','orange'],
  font: ['small','normal','large'], density: ['compact','normal','loose'], snippets: [0,1,2],
  pane: ['right','bottom','hidden'], seenDelay: [0,3,5,-1], afterDelete: ['next','previous','list'],
  undo: [5,10,15,30], proxy: ['direct','system','http','socks5'], scope: ['gmail','all','selected'],
  ip: ['auto','ipv4','ipv6'], timeout: [10,20,30,60], retries: [0,1,2,3],
  concurrency: [1,2,3,4,5], listCache: [1,5,15,30], bodyCache: [0,1,5,10,15], diskCache: [0,100,250,500,1024],
};
const record = v => v && typeof v === 'object' && !Array.isArray(v);
const id = v => typeof v === 'string' && /^[\w-]{1,100}$/.test(v) && !(v in Object.prototype);
const range = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const updateVersion = value => typeof value === 'string' && /^[0-9][0-9A-Za-z.+-]{0,99}$/.test(value);
const special = {
  updateLast: n => range(n,0,Number.MAX_SAFE_INTEGER), updateSkip: updateVersion, updateLater: updateVersion,
  updateResume: v => record(v) && updateVersion(v.version) && id(v.account) &&
    typeof v.folder === 'string' && v.folder.length <= 2048 && !/[\r\n\0]/.test(v.folder) &&
    range(v.uid,0,4294967295) && typeof v.validity === 'string' && v.validity.length <= 32 && range(v.top,0,1e9),
  lastFolders: v => record(v) && Object.entries(v).every(([key,path]) => id(key) &&
    typeof path === 'string' && path.length <= 2048 && !/[\r\n\0]/.test(path)),
  startup: id, lastAccount: id, sender: id, bodySize: n => range(n,12,24),
  sidebar: n => range(n,180,420), list: n => range(n,260,680),
  signature: v => typeof v === 'string' && v.length <= 2000,
  start: v => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v),
  port: n => range(n,1,65535),
  host: v => typeof v === 'string' && /^(?:[a-z0-9][a-z0-9.-]{0,252}|\[[a-f0-9:]+\])$/i.test(v),
  proxyAccounts: v => Array.isArray(v) && v.length <= 200 && v.every(id),
  profiles: v => record(v) && Object.entries(v).every(([key,p]) => id(key) && record(p) &&
    Object.entries(p).every(([k,x]) => ['sync','notify'].includes(k) ? typeof x === 'boolean' :
      k === 'color' ? typeof x === 'string' && /^#[\da-f]{6}$/i.test(x) :
      k === 'avatar' && typeof x === 'string' && x.length <= 6)),
  keys: v => record(v) && Object.entries(v).every(([k,x]) => Object.hasOwn(shortcuts,k) &&
    typeof x === 'string' && /^[a-z0-9/?]$/.test(x)) &&
    new Set(Object.keys(shortcuts).map(k => v[k] || k)).size === Object.keys(shortcuts).length,
};
special.end = special.start;
export function validateSettings(input) {
  if (!record(input)) throw Error('设置格式不正确');
  for (const [k,v] of Object.entries(input)) {
    if (!Object.hasOwn(defaults,k) || !(v === defaults[k] ||
        (choices[k] ? choices[k].includes(v) : special[k] ? special[k](v) :
          typeof defaults[k] === 'boolean' && typeof v === 'boolean'))) throw Error('设置值无效，请检查输入或快捷键冲突');
  }
  return input;
}
export function quietNow(p, date = new Date()) {
  const now = date.toTimeString().slice(0,5);
  return p.quiet && (p.start < p.end ? now >= p.start && now < p.end : now >= p.start || now < p.end);
}
