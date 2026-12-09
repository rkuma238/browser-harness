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

  // ---- conversation trimming -------------------------------------------------
  // Every turn re-sends the whole conversation. Tool results and (especially)
  // base64 images make that grow without bound until requests slow to a crawl
  // and eventually time out — the classic "works for a while then hangs".
  //
  // Two levers, in order of cheapness:
  //   1. drop images from older user messages (text is kept)
  //   2. drop whole turns from the front
  // A turn starts at a user message and runs to just before the next one, so
  // an assistant tool_calls message is never separated from its tool replies —
  // splitting that pair makes the API reject the request outright.
  MAX_HISTORY_CHARS: 180000,
  KEEP_IMAGE_TURNS: 2,

  sizeOf(messages) {
    try { return JSON.stringify(messages).length; } catch { return Infinity; }
  },

  stripImages(content) {
    if (!Array.isArray(content)) return content;
    const text = content.filter(p => p.type === 'text').map(p => p.text).join('\n');
    const dropped = content.filter(p => p.type === 'image_url').length;
    if (!dropped) return content;
    const note = `[${dropped} image${dropped === 1 ? '' : 's'} from an earlier message omitted]`;
    return text ? `${text}\n${note}` : note;
  },

  // indices where each turn begins (every user message)
  turnStarts(messages) {
    const idx = [];
    messages.forEach((m, i) => { if (m.role === 'user') idx.push(i); });
    return idx;
  },

  trimHistory(messages, opts = {}) {
    const maxChars = opts.maxChars ?? this.MAX_HISTORY_CHARS;
    const keepImageTurns = opts.keepImageTurns ?? this.KEEP_IMAGE_TURNS;
    if (!Array.isArray(messages) || !messages.length) return { messages: messages || [], trimmed: false };

    let out = messages.slice();
    const before = this.sizeOf(out);
    let droppedTurns = 0, strippedImages = 0;

    // 1. images only stay on the most recent few turns
    const starts = this.turnStarts(out);
    // index from which images are KEPT; 0 means "keep them all"
    const imageCutoff = starts.length > keepImageTurns ? starts[starts.length - keepImageTurns] : 0;
    out = out.map((m, i) => {
      if (i >= imageCutoff || !Array.isArray(m.content)) return m;
      const n = this.countImages(m.content);
      if (!n) return m;
      strippedImages += n;
      return { ...m, content: this.stripImages(m.content) };
    });

    // 2. still too big — drop whole turns from the front, always keeping the last one
    while (this.sizeOf(out) > maxChars) {
      const s = this.turnStarts(out);
      if (s.length <= 1) break;                 // never drop the message being asked
      out = out.slice(s[1]);                    // everything before the 2nd turn goes
      droppedTurns++;
    }

    return {
      messages: out,
      trimmed: droppedTurns > 0 || strippedImages > 0,
      droppedTurns, strippedImages,
      beforeChars: before, afterChars: this.sizeOf(out)
    };
  },

  countImages(content) {
    return Array.isArray(content) ? content.filter(p => p.type === 'image_url').length : 0;
  }
};

if (typeof window !== 'undefined') window.ATT = ATT;
