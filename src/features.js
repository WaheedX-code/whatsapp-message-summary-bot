// Pure extractors/parsers for the feature pack. No I/O, no LLM —
// everything here is unit-testable in test-fixtures/feature-test.js.

function formatDate(ts) {
  const d = new Date(ts);
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${d.getDate()} ${months[d.getMonth()]} ${hh}:${mm}`;
}
function senderName(m) { return m.sender_name || (m.sender_jid || '').split('@')[0] || 'Unknown'; }

// ---- Summary section parsing ----
// Headings are WhatsApp bold lines: *TL;DR*, *Action items*, ...
function parseSections(text) {
  const sections = {};
  if (!text) return sections;
  let current = null;
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.trim().match(/^\*([^*]{2,60})\*$/);
    if (m) { current = m[1].trim().toLowerCase(); sections[current] = sections[current] || []; continue; }
    if (current) sections[current].push(line);
  }
  for (const k of Object.keys(sections)) sections[k] = sections[k].join('\n').trim();
  return sections;
}
function getSection(text, names) {
  const s = parseSections(text);
  for (const n of names) if (s[n.toLowerCase()]) return s[n.toLowerCase()];
  return '';
}
function bullets(sectionText) {
  return String(sectionText || '').split(/\r?\n/)
    .map((l) => l.trim().replace(/^[•\-*]\s*/, '').trim())
    .filter((l) => l && !/^none stated/i.test(l) && !/^none\.?$/i.test(l));
}

// Open loops from a summary: action items + unanswered questions.
// Brief mode has three sections (TL;DR / What happened / Needs you /
// Still open); its open items live in "Needs you / Still open".
// Older cached briefs (Decisions/actions + Still open) still parse.
function parseOpenLoops(summaryText) {
  const loops = [];
  const add = (kind, raw) => {
    const text = raw.trim();
    if (!text || /^none stated/i.test(text)) return;
    let owner = '';
    const dash = text.match(/^([^—\-:]{2,40}?)\s*[—\-]\s*(.+)$/);
    const asked = text.match(/^([^:]{2,40}?)\s+asked[:\s]/i);
    if (asked) owner = asked[1].trim();
    else if (dash && !/^\d/.test(dash[1])) owner = dash[1].trim();
    loops.push({ kind, ownerName: owner, text });
  };
  for (const b of bullets(getSection(summaryText, ['Action items']))) add('action', b);
  for (const b of bullets(getSection(summaryText, ['Decisions/actions', 'Decisions / actions']))) {
    // Brief section mixes decisions and actions; only dash-form lines
    // ("Name — task") become loops, plain decisions do not.
    if (/^[^—\-:]{2,40}?\s*[—\-]\s*.+/.test(b)) add('action', b);
  }
  for (const b of bullets(getSection(summaryText, ['Unanswered questions']))) add('question', b);
  for (const b of bullets(getSection(summaryText, ['Still open']))) add('question', b);
  // New brief shape: "You: Ada → Mubeen: canopy ask, reply still
  // needed" is an action for the requester; "Open: diesel — waiting
  // on Tunde to ask vendor" is an action for the named owner when it
  // names one, otherwise an open question.
  for (const b of bullets(getSection(summaryText, ['Needs you / Still open']))) {
    if (/^you:/i.test(b)) add('action', b.replace(/^you:\s*/i, ''));
    else if (/^open:/i.test(b)) {
      const body = b.replace(/^open:\s*/i, '');
      const waiting = body.match(/waiting on ([A-Z][a-z]+) to (.+)$/);
      if (waiting) loops.push({ kind: 'action', ownerName: waiting[1], text: `${waiting[1]} — ${waiting[2]}` });
      else add('question', body);
    } else add('question', b);
  }
  // Dedupe within this summary.
  const seen = new Set();
  return loops.filter((l) => {
    const k = l.kind + '|' + l.text.toLowerCase();
    if (seen.has(k)) return false; seen.add(k); return true;
  });
}

// ---- Recall search ----
function escapeLike(s) { return String(s).replace(/[\\%_]/g, (c) => '\\' + c); }

// ---- Poll parsing: "!poll Question | A | B" (arg excludes "!poll") ----
function parsePoll(arg) {
  const parts = String(arg || '').split('|').map((p) => p.trim()).filter(Boolean);
  if (parts.length < 3) return { error: 'Usage: `!poll Question | Option 1 | Option 2` (2-12 options).' };
  const [question, ...options] = parts;
  if (!question) return { error: 'Usage: `!poll Question | Option 1 | Option 2` (2-12 options).' };
  if (options.length > 12) return { error: 'Polls can have at most 12 options. Usage: `!poll Question | Option 1 | Option 2`.' };
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) {
    return { error: 'Poll options must be different from each other.' };
  }
  return { question, options };
}

// ---- Money extraction (heuristic, labelled as such to users) ----
const MONEY_RE = /(?:₦|NGN|naira\s*)?\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(k|thousand|million|m)?\s*(?:naira|NGN|₦)?/gi;
function extractMoney(messages) {
  const items = [];
  let paidTotal = 0; let owedTotal = 0;
  for (const m of messages) {
    const text = m.text || '';
    const hasCurrency = /₦|NGN|naira/i.test(text);
    const paid = /\b(paid|sent|transferred|received|contributed|deposited)\b/i.test(text);
    const owed = /\b(owe|owes|owed|still to pay|yet to pay|balance|contribution|deposit|pay)\b/i.test(text);
    if (!hasCurrency && !paid && !owed) continue;
    let found = false;
    for (const match of text.matchAll(MONEY_RE)) {
      const raw = match[0].trim();
      if (!raw) continue;
      // Require currency marker, k/thousand suffix, comma grouping,
      // or a paid/owe context — bare small numbers are usually counts.
      const hasMarker = /₦|NGN|naira/i.test(raw) || !!match[2] || match[1].includes(',');
      if (!hasMarker && !(paid || owed)) continue;
      let amount = parseFloat(match[1].replace(/,/g, ''));
      if (!Number.isFinite(amount) || amount <= 0) continue;
      const suffix = (match[2] || '').toLowerCase();
      if (suffix === 'k' || suffix === 'thousand') amount *= 1000;
      if (suffix === 'm' || suffix === 'million') amount *= 1000000;
      if (!hasMarker && amount < 100) continue;
      found = true;
      items.push({ sender: senderName(m), timestamp: m.timestamp, amount, raw, text, kind: paid ? 'paid' : owed ? 'owed' : 'mentioned' });
      if (paid) paidTotal += amount; else if (owed) owedTotal += amount;
    }
    void found;
  }
  return { items, paidTotal, owedTotal };
}

// ---- Deadline extraction (heuristic) ----
const MONTH_RE = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
function extractDeadlines(messages) {
  const items = [];
  const patterns = [
    new RegExp(`\\b(?:before|by|on|deadline(?: is)?|due(?: on)?)\\s+(\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH_RE}(?:\\s+\\d{4})?)`, 'gi'),
    new RegExp(`\\b(\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH_RE}(?:\\s+\\d{4})?)\\b`, 'gi'),
    /\b(?:before|by|deadline(?: is)?|due)\s+(tomorrow|next week|this week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|end of (?:the )?(?:day|week|month))\b/gi,
    /\b(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\b/g,
  ];
  for (const m of messages) {
    const text = m.text || '';
    const seen = new Set();
    for (const re of patterns) {
      for (const match of text.matchAll(re)) {
        const when = (match[1] || match[0]).trim();
        const key = when.toLowerCase();
        if (seen.has(key)) continue; seen.add(key);
        // Bare dd/mm needs deadline context to avoid random fractions.
        if (/^\d{1,2}\/\d{1,2}/.test(when) && !/before|by|deadline|due|date/i.test(text)) continue;
        items.push({ sender: senderName(m), timestamp: m.timestamp, when, text });
      }
    }
  }
  return items;
}

// ---- !forme selection (pure version of the store logic, for tests) ----
function selectFormeMessages(messages, senderJid, now = Date.now(), cap = 500) {
  const sorted = [...messages].sort((a, b) => a.timestamp - b.timestamp);
  let lastSpoke = 0;
  for (const m of sorted) if (m.sender_jid === senderJid) lastSpoke = Math.max(lastSpoke, m.timestamp);
  const since = lastSpoke > 0 ? lastSpoke : now - 24 * 60 * 60 * 1000;
  const after = sorted.filter((m) => m.timestamp > since && m.sender_jid !== senderJid);
  return { since, lastSpoke, messages: after.slice(-cap) };
}

// ---- Voice summary (!voice): edge-tts Nigerian voices by default ----
const EDGE_VOICES = { male: 'en-NG-AbeoNeural', female: 'en-NG-EzinneNeural' };

// "!voice", "!voice 100", "!voice female", "!voice 100 female",
// "!voice male" → {limit, voice} or {error}. voice is null when the
// caller did not pick one (env/default applies in commands.js).
function parseVoiceArg(arg, maxLimit = 2000) {
  let limit; let voice = null;
  for (const tok of String(arg || '').trim().split(/\s+/).filter(Boolean)) {
    const low = tok.toLowerCase();
    if (low === 'male' || low === 'female') voice = EDGE_VOICES[low];
    else if (/^\d+$/.test(tok) && Number(tok) > 0) limit = Math.min(Number(tok), maxLimit);
    else return { error: 'Usage: `!voice`, `!voice 100`, `!voice female`, or `!voice 100 female` (Nigerian voice; male is the default).' };
  }
  return { limit, voice };
}

// Provider selection from an env-like object (pure, for tests).
// Default edge = free edge-tts, no key. API is the paid backup and is
// only used as fallback when a key is actually configured.
function selectTtsProvider(env = {}) {
  const wanted = String(env.TTS_PROVIDER || '').trim().toLowerCase();
  const hasApiKey = !!String(env.TTS_API_KEY || '').trim();
  if (wanted === 'api') return { provider: 'api', fallbackToApi: false, hasApiKey };
  // 'edge', unset, or anything unrecognised → edge (free default).
  return { provider: 'edge', fallbackToApi: hasApiKey, hasApiKey };
}

function isMp3Buffer(buf) {
  if (!buf || buf.length < 3) return false;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true; // ID3 tag
  return buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0; // MPEG frame sync
}

// WhatsApp voice notes are OGG/Opus. An MP3 sent with ptt:true shows
// as a voice note that will not download/play on mobile, so generated
// MP3 audio is converted with ffmpeg before sending (commands.js).
function isOggBuffer(buf) {
  return !!buf && buf.length >= 4 &&
    buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53; // "OggS"
}

function buildFfmpegArgs(input, output) {
  return ['-y', '-i', input, '-vn', '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', output];
}

// ptt:true (voice note) is only ever used for converted OGG/Opus.
// Unconverted MP3 goes as a regular, playable audio file instead.
function chooseAudioDelivery(convertedOk) {
  return convertedOk
    ? { format: 'ogg', mimetype: 'audio/ogg; codecs=opus', ptt: true }
    : { format: 'mp3', mimetype: 'audio/mpeg', ptt: false };
}

// Duration (whole seconds) from ffmpeg's stderr "Duration: HH:MM:SS.xx"
// line, or null when absent — never invent a duration.
function parseFfmpegDuration(stderr) {
  const m = String(stderr || '').match(/Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (!m) return null;
  const seconds = Math.round(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
  return seconds > 0 ? seconds : null;
}

// Turn a written brief into speakable text: no markdown, emojis or
// bullet markers read aloud, naira amounts spoken as "naira", lines
// become sentences. Names/numbers are otherwise left alone.
// Cap ~1800 chars at a sentence boundary: a brief is 180-280 words
// (~1,100-1,700 chars), so the cap only bites on an overlong brief —
// truncating speech is better than a multi-minute voice note, and the
// full brief text is still in the group from !summary.
function cleanSpeechText(text, cap = 1800) {
  let t = String(text || '');
  t = t.replace(/https?:\/\/\S+/gi, 'a link');
  const amount = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)';
  t = t.replace(new RegExp('₦\\s*' + amount, 'g'), '$1 naira');
  t = t.replace(new RegExp('\\bNGN\\s*' + amount, 'gi'), '$1 naira');
  t = t.replace(/\bTL;DR\b/gi, 'In short');
  t = t.replace(/\be\.g\./gi, 'for example');
  t = t.replace(/\betc\./gi, 'and so on');
  t = t.replace(/\bapprox\./gi, 'approximately');
  t = t.replace(/\bvs\.?\b/gi, 'versus');
  t = t.replace(/→/g, ' to ');
  // Emojis / pictographs / variation selectors / ZWJ.
  t = t.replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ');
  // Markdown emphasis/code markers and heading hashes.
  t = t.replace(/[*_`~]/g, '');
  t = t.replace(/^\s*#{1,6}\s*/gm, '');
  // Lines → sentences: drop bullet markers, end each line with a pause.
  const lines = t.split(/\r?\n/)
    .map((l) => l.trim().replace(/^[•\-–—]\s*/, '').trim())
    .filter(Boolean)
    .map((l) => (/[.!?:]$/.test(l) ? l.replace(/:$/, '.') : l + '.'));
  t = lines.join(' ').replace(/\s+/g, ' ').replace(/\s+([.,!?])/g, '$1').trim();
  if (t.length > cap) {
    const slice = t.slice(0, cap);
    const sentenceEnd = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('? '));
    t = sentenceEnd > cap * 0.6 ? slice.slice(0, sentenceEnd + 1) : slice.slice(0, slice.lastIndexOf(' ')).trim();
  }
  return t;
}

// ---- Voice-note transcription helpers ----
// Unwrap ephemeral / view-once wrappers to the real inner message.
function getInnerMessage(message) {
  let inner = message || null;
  for (let depth = 0; inner && depth < 5; depth++) {
    const wrapped = inner.ephemeralMessage || inner.viewOnceMessage ||
      inner.viewOnceMessageV2 || inner.viewOnceMessageV2Extension ||
      inner.documentWithCaptionMessage;
    if (!wrapped || !wrapped.message) break;
    inner = wrapped.message;
  }
  return inner;
}
function getAudioMessage(inner) {
  const m = getInnerMessage(inner);
  return (m && m.audioMessage) || null;
}
// True for voice notes (ptt) and regular audio messages alike.
function isTranscribableAudio(inner) { return !!getAudioMessage(inner); }

// Baileys fileLength can be a number, numeric string, or a protobuf
// Long ({low, high} or with toNumber()). Normalise or return null.
function toFiniteNumber(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'object') {
    if (typeof v.toNumber === 'function') v = v.toNumber();
    else if (typeof v.low === 'number') v = v.low + (v.high || 0) * 4294967296;
    else return null;
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Decide whether an audio message is within transcription limits.
// Unknown size/duration does not block (checked again after download).
function transcribeGuardDecision(audio, { maxMb = 25, maxSeconds = 600 } = {}) {
  const a = audio || {};
  const bytes = toFiniteNumber(a.fileLength);
  const seconds = toFiniteNumber(a.seconds);
  if (bytes !== null && bytes > maxMb * 1024 * 1024) {
    return { ok: false, reason: `audio is ${(bytes / 1048576).toFixed(1)}MB, over the ${maxMb}MB transcription limit` };
  }
  if (seconds !== null && seconds > maxSeconds) {
    return { ok: false, reason: `audio is ${Math.round(seconds)}s, over the ${maxSeconds}s transcription limit` };
  }
  return { ok: true, bytes, seconds };
}

function formatTranscriptText(transcript, caption) {
  const t = String(transcript || '').trim();
  const c = String(caption || '').trim();
  if (!t) return c ? `[voice note] ${c}` : '';
  return `[voice note] ${t}${c ? `\nCaption: ${c}` : ''}`;
}


// ---- Reply / quote / media context (summary accuracy) ----
// A reply stripped of what it replies to is how summaries turn into
// "he agreed" with no idea to what. Capture contextInfo at ingest so
// the formatted line fed to the LLM keeps who asked whom, about what.
function getContextInfo(inner) {
  const m = getInnerMessage(inner);
  if (!m) return null;
  for (const v of Object.values(m)) {
    if (v && typeof v === 'object' && v.contextInfo) return v.contextInfo;
  }
  return null;
}
function mediaTypeOf(inner) {
  const m = getInnerMessage(inner);
  if (!m) return 'text';
  if (m.audioMessage) return m.audioMessage.ptt ? 'voice note' : 'audio';
  if (m.imageMessage) return 'image';
  if (m.videoMessage) return 'video';
  if (m.documentMessage) return 'document';
  if (m.stickerMessage) return 'sticker';
  return 'text';
}
function quotedTextOf(quotedMessage) {
  const q = getInnerMessage(quotedMessage);
  if (!q) return '';
  if (q.conversation) return q.conversation;
  if (q.extendedTextMessage && q.extendedTextMessage.text) return q.extendedTextMessage.text;
  const media = q.imageMessage || q.videoMessage || q.documentMessage || q.audioMessage;
  if (media) {
    const kind = q.audioMessage ? '[voice note]' : q.imageMessage ? '[image]' : q.videoMessage ? '[video]' : '[document]';
    return media.caption ? `${kind} ${media.caption}` : kind;
  }
  if (q.stickerMessage) return '[sticker]';
  return '';
}
function extractReplyContext(inner) {
  const ctx = getContextInfo(inner);
  return {
    quotedSenderJid: (ctx && ctx.participant) || '',
    quotedText: ctx ? quotedTextOf(ctx.quotedMessage).trim().slice(0, 500) : '',
    mentionedJids: (ctx && ctx.mentionedJid) || [],
    mediaType: mediaTypeOf(inner),
  };
}

function formatQuote(m) {
  const text = (m.text || '').length > 300 ? m.text.slice(0, 300) + '…' : m.text;
  return `• [${formatDate(m.timestamp)}] ${senderName(m)}: "${text}"`;
}

module.exports = {
  formatDate, senderName, parseSections, getSection, bullets, parseOpenLoops,
  escapeLike, parsePoll, extractMoney, extractDeadlines, selectFormeMessages, formatQuote,
  EDGE_VOICES, parseVoiceArg, selectTtsProvider, isMp3Buffer, cleanSpeechText,
  isOggBuffer, buildFfmpegArgs, chooseAudioDelivery, parseFfmpegDuration,
  getInnerMessage, getAudioMessage, isTranscribableAudio, toFiniteNumber,
  transcribeGuardDecision, formatTranscriptText,
  getContextInfo, mediaTypeOf, quotedTextOf, extractReplyContext,
};
