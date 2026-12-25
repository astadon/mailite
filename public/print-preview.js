import { displaySubject, formatFullTime, joinAddresses } from './mail-format.js';
import { normalizeMailLinks } from './mail-body.js';

/** 转义文本，避免主题或地址中的特殊字符破坏打印文档结构。 */
export function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]),
  );
}

/** 生成打印文档：包含邮件头信息与正文，窄屏下同样流式适配。 */
export function buildPrintDocument(message, prefs) {
  const from = joinAddresses(message.from);
  const to = joinAddresses(message.to);
  const cc = joinAddresses(message.cc);
  const meta = [
    from ? `<div><strong>发件人：</strong>${escapeHtml(from)}</div>` : '',
    to ? `<div><strong>收件人：</strong>${escapeHtml(to)}</div>` : '',
    cc ? `<div><strong>抄送：</strong>${escapeHtml(cc)}</div>` : '',
    `<div><strong>时间：</strong>${escapeHtml(formatFullTime(message.date))}</div>`,
  ].join('');
  const body =
    typeof message.html === 'string' && message.html.trim()
      ? message.html
      : `<pre>${escapeHtml(message.text || '（无正文）')}</pre>`;
  const allowRemote = message.allowRemoteImages ?? prefs.remote;
  const imgSrc = allowRemote ? 'data: https: http:' : 'data:';
  const csp = `default-src 'none'; script-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; style-src 'unsafe-inline'; img-src ${imgSrc};`;
  const docLang = prefs.language === 'en' ? 'en' : 'zh-CN';
  return `<!doctype html><html lang="${docLang}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<title>${escapeHtml(displaySubject(message.subject))}</title>
<style>
@page{margin:14mm;}
html,body{margin:0;padding:0;background:#fff;color:#111;}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-size:13.5px;line-height:1.65;word-break:break-word;overflow-wrap:anywhere;}
.print-head{padding-bottom:12px;margin-bottom:16px;border-bottom:1px solid #d9dde5;}
.print-head h1{font-size:19px;line-height:1.4;margin:0 0 10px;}
.print-meta{display:grid;gap:3px;font-size:12.5px;color:#333;}
.print-meta strong{font-weight:600;color:#111;}
img{max-width:100%!important;height:auto;}
table{max-width:100%;border-collapse:collapse;}
pre{white-space:pre-wrap;word-break:break-word;font-family:inherit;}
a{color:#1a4f9c;}
blockquote{margin:8px 0;padding-left:12px;border-left:3px solid #d6dbe5;color:#555;}
@media screen{body{padding:18px 22px;}}
@media (max-width:600px){
  html,body{width:100%!important;overflow-x:hidden!important;}
  table{width:100%!important;max-width:100%!important;}
  td{word-break:break-word!important;overflow-wrap:anywhere!important;}
}
@media print{body{font-size:12pt;}}
</style></head><body>
<header class="print-head"><h1>${escapeHtml(displaySubject(message.subject))}</h1><div class="print-meta">${meta}</div></header>
<main class="print-body">${body}</main>
</body></html>`;
}

/** 打印预览弹窗：先确认排版，再调用浏览器打印对话框。 */
export function openPrintPreview(message, { prefs, makeButton, showModal, closeModal, toast }) {
  if (!message) return;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';

  const modal = document.createElement('div');
  modal.className = 'modal print-preview-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', '打印邮件');

  const header = document.createElement('div');
  header.className = 'modal-header';
  const title = document.createElement('h2');
  title.textContent = '打印邮件';
  const close = makeButton('✕', 'modal-close', { ariaLabel: '关闭打印预览' });
  header.append(title, close);

  const body = document.createElement('div');
  body.className = 'modal-body print-preview-body';
  const frame = document.createElement('iframe');
  frame.className = 'print-preview-frame';
  frame.title = '打印预览';
  frame.setAttribute('sandbox', 'allow-same-origin allow-modals allow-popups allow-popups-to-escape-sandbox');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.addEventListener('load', () => normalizeMailLinks(frame.contentDocument));
  frame.srcdoc = buildPrintDocument(message, prefs);
  body.append(frame);

  const footer = document.createElement('div');
  footer.className = 'modal-footer';
  const hint = document.createElement('span');
  hint.className = 'form-status';
  hint.textContent = '将使用浏览器打印对话框';
  const cancel = makeButton('关闭', 'btn ghost');
  const print = makeButton('打印', 'btn primary');
  footer.append(hint, cancel, print);

  modal.append(header, body, footer);
  overlay.append(modal);
  close.addEventListener('click', () => closeModal(overlay));
  cancel.addEventListener('click', () => closeModal(overlay));
  print.addEventListener('click', () => {
    try {
      const win = frame.contentWindow;
      if (!win) throw new Error('预览尚未就绪');
      win.focus();
      win.print();
    } catch (error) {
      toast(`无法打开打印：${error.message}`, 'error');
    }
  });
  showModal(overlay);
}
