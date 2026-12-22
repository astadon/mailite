const errors = {
  network: ['无法连接更新服务，请检查网络或更新代理。', 'Check your network or update proxy.'],
  server: ['更新服务暂时不可用，请稍后重试。', 'Update service unavailable. Try again later.'],
  disk: ['无法写入更新缓存，请检查磁盘空间及权限。', 'Check available space and disk permissions.'],
  signature: ['更新签名校验失败，已丢弃安装包。', 'Signature verification failed. Package discarded.'],
  size: ['安装包不完整，请重试。', 'Incomplete download. Please retry.'],
  manifest: ['版本清单无效，请稍后重新检查。', 'Invalid update manifest. Check again later.'],
  platform: ['当前平台暂不支持在线更新。', 'Updates are unavailable for this platform.'],
  install: ['安装失败，请检查应用目录权限后重试。', 'Installation failed. Check folder permissions and retry.'],
  busy: ['正在处理邮件，请稍后再试。', 'Mail operations are in progress. Try again shortly.'],
  save: ['设置尚未保存，已暂停安装。', 'Could not save settings. Installation paused.'],
  expired: ['版本信息已过期，请重新检查。', 'Check for updates again.'],
  proxy: ['请在网络与性能中配置代理。', 'Configure a proxy in Network settings.'],
};
const mb = bytes => (bytes / 1048576).toFixed(1) + ' MB';

export function createUpdates({ prefs, sidebarUpdate, save, show, close, prepare, resume }) {
  const native = window.__TAURI_INTERNALS__;
  if (!native?.invoke) return null;
  const updateButton = sidebarUpdate.querySelector('button');
  const updateLabel = updateButton.querySelector('span');
  updateButton.onclick = present;
  const t = (zh, en) => prefs.language === 'en' ? en : zh;
  let phase = 'idle', offer, error, overlay, progress, speed, checkButton, details;
  let started = false, checked = false, deferred = false, retryAt = 0;
  let received = 0, rate = 0, generation = 0;
  const busy = () => ['checking','downloading','installing'].includes(phase);
  const key = () => [prefs.updateChannel, prefs.updateProxy, ...(prefs.updateProxy === 'custom' ? [prefs.proxy, prefs.host, prefs.port] : [])].join('|');
  let activeKey = key();

  function paint() {
    sidebarUpdate.hidden = !offer;
    updateButton.disabled = phase === 'checking' || phase === 'installing';
    updateButton.classList.toggle('update-highlight', !!offer && prefs.updateNotify && !deferred);
    if (offer) {
      updateLabel.textContent = phase === 'downloading' ? t('查看下载进度','View download progress') :
        phase === 'ready' ? t('安装更新','Install update') :
        phase === 'installing' ? t('正在安装…','Installing…') :
        t('更新到 v','Update to v') + offer.version;
    }
    if (!checkButton?.isConnected) return;
    checkButton.disabled = phase === 'checking' || phase === 'installing';
    checkButton.classList.toggle('checking', phase === 'checking');
    checkButton.textContent = phase === 'checking' ? t('检查中…','Checking…') :
      phase === 'downloading' ? t('查看进度','Progress') : phase === 'ready' ? t('安装更新','Install update') :
      offer ? t('查看更新','View update') : t('检查更新','Check for updates');
    const time = prefs.updateLast ? new Date(prefs.updateLast).toLocaleString() : t('从未','Never');
    const status = error || (phase === 'latest' ? t('已是最新版本','Up to date') :
      offer ? t('可用版本 ','Available version ') + offer.version : '');
    details.textContent = [status, t('上次检查  ','Last checked  ') + time].filter(Boolean).join(' · ');
    details.classList.toggle('update-failed', !!error);
  }

  function dismiss() { if (overlay) close(overlay); }
  function report(reason) {
    error = t(...(errors[reason] || errors.network));
    if (reason === 'expired') { offer = null; dismiss(); }
    phase = 'idle';
    paint();
    if (overlay) render();
  }
  function render() {
    if (!overlay) return;
    const modal = overlay.firstElementChild;
    modal.replaceChildren();
    function add(parent, tag, cls, text) {
      const node = document.createElement(tag);
      node.className = cls;
      node.textContent = text || '';
      parent.append(node);
      return node;
    }
    const header = add(modal,'header','modal-header');
    const heading = phase === 'ready' ? t('更新已准备就绪','Ready to install') :
      phase === 'downloading' ? t('正在下载更新','Downloading update') :
      phase === 'installing' ? t('正在安装更新…','Installing…') : t('发现新版本','Update available');
    add(header,'h2','',heading).id = 'update-title';
    if (phase !== 'installing') {
      const x = add(header,'button','modal-close','×');
      x.ariaLabel = t('关闭','Close');
      x.onclick = dismiss;
    }
    const body = add(modal,'section','modal-body');
    add(body,'strong','update-version','Mailite  ' + offer.current + '  →  ' + offer.version);
    add(body,'p','update-meta',[offer.date?.slice(0,10),mb(offer.size)].filter(Boolean).join(' · '));
    if (phase === 'downloading') {
      progress = add(body,'progress','update-progress');
      progress.max = offer.size;
      progress.value = received;
      progress.ariaLabel = heading;
      speed = add(body,'p','update-meta',t('正在连接…','Connecting…'));
      if (received) paintProgress();
    } else if (phase !== 'installing') {
      add(body,'div','update-notes',offer.notes || t('此版本未提供更新说明。','No release notes provided.'));
    }
    if (error) add(body,'p','update-failed',error).setAttribute('role','alert');
    const footer = add(modal,'footer','modal-footer');
    function action(label, fn, primary = false) {
      const button = add(footer,'button',primary ? 'btn primary' : 'btn ghost',label);
      button.onclick = fn;
      if (primary) button.dataset.autofocus = '';
    }
    if (phase === 'downloading') {
      action(t('取消下载','Cancel download'), async () => {
        try { await native.invoke('cancel_update'); } catch { /* 下载完成时可直接关闭 */ }
      });
      action(t('后台下载','Download in background'),dismiss,true);
    } else if (phase === 'ready') {
      action(t('稍后安装','Later'),dismiss);
      action(t('立即重启更新','Restart and install'),install,true);
    } else if (phase !== 'installing') {
      action(t('跳过此版本','Skip this version'),() => {
        void save({updateSkip:offer.version});
        offer = null;
        dismiss();
        paint();
      });
      action(t('稍后提醒','Remind me later'),() => {
        deferred = true;
        void save({updateLater:offer.version});
        dismiss();
        paint();
      });
      action(error ? t('重试下载','Retry download') : t('立即更新','Update now'),download,true);
    }
    if (modal.isConnected) modal.querySelector('[data-autofocus]')?.focus();
  }

  function present() {
    if (overlay || !offer || updateButton.disabled) return;
    overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'modal update-dialog';
    dialog.setAttribute('role','dialog');
    dialog.setAttribute('aria-modal','true');
    dialog.setAttribute('aria-labelledby','update-title');
    overlay.append(dialog);
    render();
    show(overlay,{canClose:()=>phase !== 'installing',onClose:()=>{ overlay = null; }});
  }
  window.addEventListener('mailite-progress', event => {
    if (phase !== 'downloading') return;
    [received, rate] = event.detail;
    if (overlay && progress) paintProgress();
  });
  function paintProgress() {
    progress.value = received;
    speed.textContent = Math.floor(received / offer.size * 100) + '% · ' + mb(received) + ' / ' + mb(offer.size) + ' · ' + mb(rate) + '/s';
  }

  async function download() {
    if (!offer || busy()) return;
    const token = generation;
    received = rate = 0;
    phase = 'downloading';
    error = '';
    paint();
    render();
    try {
      await native.invoke('download_update',{version:offer.version});
      if (token !== generation) return;
      phase = 'ready';
    } catch (reason) {
      if (token !== generation) return;
      if (reason !== 'cancelled') return report(reason);
      phase = 'available';
    }
    render();
    paint();
  }
  async function install() {
    if (phase !== 'ready') return;
    phase = 'installing';
    error = '';
    paint();
    render();
    try {
      await prepare(offer.version);
      await native.invoke('install_update',{version:offer.version});
    } catch (reason) {
      await resume();
      if (['signature','size','disk','expired'].includes(reason)) return report(reason);
      phase = 'ready';
      error = t(...(errors[reason] || errors.install));
      render();
      paint();
    }
  }
  async function check(manual) {
    if (busy()) return;
    if (manual && offer) return present();
    const token = generation;
    phase = 'checking';
    error = '';
    paint();
    try {
      let proxy = prefs.updateProxy;
      if (proxy === 'custom') proxy = (prefs.proxy === 'socks5' ? 'socks5' : 'http') + '://' + prefs.host + ':' + prefs.port;
      const result = await native.invoke('check_update',{preview:prefs.updateChannel === 'preview',proxy});
      if (token !== generation) return;
      checked = true;
      retryAt = 0;
      void save({updateLast:Date.now(),updateLater:''});
      deferred = false;
      if (!result || (!manual && result.version === prefs.updateSkip)) {
        offer = null;
        phase = result ? 'idle' : 'latest';
        return;
      }
      offer = result;
      phase = 'available';
      if (manual) {
        paint();
        present();
      }
      if (!manual && prefs.updateAuto && prefs.updateDownload) void download();
    } catch (reason) {
      if (token !== generation) return;
      retryAt = Date.now() + 900000;
      phase = 'idle';
      if (manual) report(reason);
    } finally { paint(); }
  }

  function auto() {
    if (!started || !prefs.updateAuto || !navigator.onLine || busy() || overlay || phase === 'ready' || deferred || Date.now() < retryAt) return;
    const interval = prefs.updateFrequency === 'weekly' ? 604800000 : 86400000;
    if ((!checked && prefs.updateLater) || (prefs.updateFrequency === 'startup' ? !checked : Date.now()-prefs.updateLast >= interval)) {
      void check(false);
    }
  }
  setTimeout(() => { started = true; auto(); },30000);
  setInterval(auto,60000);
  window.addEventListener('online',()=>{ retryAt = 0; auto(); });
  return {
    bind(button, note) {
      checkButton = button;
      details = note;
      button.onclick = () => phase === 'downloading' ? present() : check(true);
      paint();
    },
    paint,
    changed() {
      if (activeKey !== key()) {
        generation++;
        activeKey = key();
        checked = false;
        deferred = false;
        retryAt = 0;
        if (phase === 'downloading') void native.invoke('cancel_update').catch(()=>{});
        if (phase !== 'installing') {
          offer = null;
          phase = 'idle';
          error = '';
          dismiss();
        }
      }
      paint();
    },
  };
}
