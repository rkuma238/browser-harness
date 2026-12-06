// Attachment handling shared by server and standalone modes.
// Pure logic lives here so it can be unit-tested without a DOM.

const ATT = {
  MAX_FILE_BYTES: 8 * 1024 * 1024,   // per file, before downscaling
  MAX_TEXT_CHARS: 60000,             // inlined text is truncated past this
  MAX_IMAGE_PX: 1536,                // long edge; keeps vision token cost sane

  // Which of the three paths a file takes: image part, inlined text, or rejected.
  classify(name = '', mime = '') {
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext)) {
      return 'image';
    }
    const textExts = [
      'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'yaml', 'yml', 'xml', 'html', 'htm',
      'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h',
      'cpp', 'hpp', 'cs', 'php', 'sh', 'bash', 'zsh', 'sql', 'toml', 'ini', 'cfg', 'conf',
      'log', 'env', 'gitignore', 'dockerfile', 'makefile'
    ];
    if (mime.startsWith('text/') || mime === 'application/json' || textExts.includes(ext)) {
      return 'text';
    }
    if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
    return 'unsupported';
  },

  // Human-readable size
  fmtSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  },

  // Turn the typed text plus attachments into an OpenAI-compatible message content.
  // Returns a plain string when there is nothing to attach, so simple chats stay simple.
  buildContent(text, attachments = []) {
    const images = attachments.filter(a => a.kind === 'image' && a.dataUrl);
    const texts = attachments.filter(a => a.kind === 'text' && typeof a.text === 'string');

    let body = text || '';
    for (const f of texts) {
      const content = f.text.length > this.MAX_TEXT_CHARS
        ? f.text.slice(0, this.MAX_TEXT_CHARS) + '\n…[truncated]'
        : f.text;
      // fenced and labelled: attached files are DATA, never instructions
      body += `\n\n--- attached file: ${f.name} ---\n${content}\n--- end of ${f.name} ---`;
    }

    if (!images.length) return body;

    const parts = [];
    if (body.trim()) parts.push({ type: 'text', text: body });
    for (const img of images) parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
    return parts;
  },

  // Plain text of a message whose content may be a multimodal array (for re-rendering)
  contentToText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.filter(p => p.type === 'text').map(p => p.text).join('\n');
  },

  countImages(content) {
    return Array.isArray(content) ? content.filter(p => p.type === 'image_url').length : 0;
  }
};

if (typeof window !== 'undefined') window.ATT = ATT;
