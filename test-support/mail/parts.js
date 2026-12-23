// 普通 multipart 邮件只取正文和正文引用的内嵌图片。特殊结构交给完整 MIME 解析器。
export function planParts(root) {
  if (!root?.childNodes?.length) return null;
  const body = [];
  const files = [];
  function visit(node) {
    const type = String(node.type).toLowerCase();
    if (node.childNodes?.length) {
      return ['multipart/alternative','multipart/related','multipart/mixed'].includes(type) &&
        node.childNodes.every(visit);
    }
    if (!/^\d+(\.\d+)*$/.test(node.part) || type.startsWith('message/')) return false;
    const filename = node.dispositionParameters?.filename || node.parameters?.name;
    const attachment = node.disposition?.toLowerCase() === 'attachment';
    if (!attachment && !filename && ['text/plain','text/html'].includes(type)) {
      if (body.some(item => item.type === type)) return false;
      body.push({ type, part: node.part, charset: node.parameters?.charset || 'utf-8', size: node.size });
    } else {
      const inline = !attachment && Boolean(node.id) && type.startsWith('image/');
      files.push({ part: node.part, contentType: type, contentId: inline ? node.id : null,
        filename: filename || '附件' + (files.length + 1), size: node.size, inline });
    }
    return true;
  }
  return visit(root) && body.length ? { body, files } : null;
}

export async function readParts(client, raw, plan, signal) {
  const parts = await client.downloadMany(String(raw.uid), plan.body.map(node => node.part), { uid: true });
  signal?.throwIfAborted();
  const envelope = raw.envelope || {};
  const parsed = { subject: envelope.subject, date: envelope.date, attachments: plan.files,
    from: { value: envelope.from }, to: { value: envelope.to }, cc: { value: envelope.cc } };
  for (const node of plan.body) {
    const content = parts[node.part]?.content;
    if (!content) return null;
    try {
      parsed[node.type === 'text/html' ? 'html' : 'text'] = new TextDecoder(node.charset).decode(content);
    } catch { return null; }
  }
  const inline = plan.files.filter(file => file.inline && file.size <= 2 * 1024 * 1024 &&
    parsed.html?.toLowerCase().includes('cid:' + file.contentId.replace(/^<|>$/g, '').toLowerCase()));
  if (inline.length) {
    const images = await client.downloadMany(String(raw.uid), inline.map(file => file.part), { uid: true });
    for (const file of inline) file.content = images[file.part]?.content;
  }
  return parsed;
}
