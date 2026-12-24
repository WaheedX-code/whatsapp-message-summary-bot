// Video commands: !download <link> and !watch <link>.
//
// Locked behaviour (24 Dec 2026):
// - Commands only. A bare command replying to a message with a link
//   uses the quoted link.
// - Videos up to VIDEO_MAX_DOWNLOAD_SECONDS (default 300 = 5 minutes)
//   are downloaded and sent as the original (compressed for WhatsApp
//   when needed). !download refuses longer videos and suggests !watch.
// - !watch on a longer video builds a narrated summary video:
//   vertical 720x1280, Nigerian edge-tts narration, burned-in captions,
//   key points, title and source credited, plus a short text summary.
// - Public links only: no cookies, no login, no DRM/paywall/private
//   bypass. yt-dlp runs via execFile (no shell) with validated URLs.
// - One job at a time; the owner (OWNER_JID / OWNER_NUMBER) jumps the
//   waiting queue and is exempt from the per-user cooldown.
//
// Privacy note: for summary videos the audio is sent to the configured
// transcription provider (Groq Whisper by default) and the transcript
// to the configured LLM, same providers the summary bot already uses.

const { execFile } = require('child_process');
const crypto = require('crypto');
const dns = require('dns');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const EDGE_VOICES = { male: 'en-NG-AbeoNeural', female: 'en-NG-EzinneNeural' };
const MB = 1024 * 1024;

function envNumber(env, name, fallback) {
  const n = Number(String((env || {})[name] || '').trim());
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function videoConfig(env = process.env) {
  return {
    enabled: !/^(0|false|no|off)$/i.test(String(env.VIDEO_ENABLED || '').trim()),
    ytdlpCmd: String(env.YTDLP_CMD || '').trim() || 'yt-dlp',
    // Optional JS runtime for yt-dlp YouTube extraction, e.g.
    // deno:/home/ubuntu/.local/bin/deno (passed as --js-runtimes).
    ytdlpJsRuntime: String(env.YTDLP_JS_RUNTIME || '').trim(),
    // Optional bgutil PO-token provider HTTP server base URL, e.g.
    // http://127.0.0.1:4416. YouTube only; no account/cookies involved.
    ytdlpPotProviderUrl: String(env.YTDLP_POT_PROVIDER_URL || '').trim().replace(/\/$/, ''),
    ffmpegCmd: String(env.FFMPEG_CMD || '').trim() || 'ffmpeg',
    ffprobeCmd: String(env.FFPROBE_CMD || '').trim() || 'ffprobe',
    fontFile: String(env.VIDEO_FONT_FILE || '').trim(),
    maxDownloadSeconds: envNumber(env, 'VIDEO_MAX_DOWNLOAD_SECONDS', 300),
    summaryMaxSeconds: envNumber(env, 'VIDEO_SUMMARY_MAX_SECONDS', 7200),
    cooldownSeconds: envNumber(env, 'VIDEO_COOLDOWN_SECONDS', 120),
    maxQueue: Math.floor(envNumber(env, 'VIDEO_MAX_QUEUE', 5)),
    maxSourceMb: envNumber(env, 'VIDEO_MAX_SOURCE_MB', 64),
    maxSendMb: envNumber(env, 'VIDEO_MAX_MB', 15),
    ownerJid: ownerJidFromEnv(env),
  };
}

function normalizeJid(jid) {
  const s = String(jid || '').trim();
  const at = s.indexOf('@');
  if (at < 0) return s.replace(/[^0-9]/g, '');
  const user = s.slice(0, at).split(':')[0].replace(/[^0-9]/g, '');
  return user ? `${user}@${s.slice(at + 1)}` : s;
}

function ownerJidFromEnv(env = process.env) {
  const jid = String(env.OWNER_JID || '').trim();
  if (jid) return normalizeJid(jid.includes('@') ? jid : `${jid.replace(/[^0-9]/g, '')}@s.whatsapp.net`);
  const number = String(env.OWNER_NUMBER || '').replace(/[^0-9]/g, '');
  return number ? `${number}@s.whatsapp.net` : '';
}

function isOwner(senderJid, cfg) {
  return !!cfg.ownerJid && normalizeJid(senderJid) === cfg.ownerJid;
}

// ---- URL extraction + validation (pure) ----

function extractUrls(text) {
  const found = String(text || '').match(/https?:\/\/[^\s<>"']+/gi) || [];
  return found.map((u) => u.replace(/[)\]}>,.!?;:'"]+$/g, ''));
}

function isPrivateIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) {
    const p = ip.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 192 && p[1] === 0) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === '::1' || s === '::') return true;
    if (s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb')) return true;
    if (s.startsWith('fc') || s.startsWith('fd')) return true;
    if (s.startsWith('::ffff:')) return isPrivateIp(s.slice(7));
    return false;
  }
  return false;
}

// Returns {url} or {error}. Only public http/https links, no embedded
// credentials, no localhost/private/local-network targets. This is a
// first line of defence; yt-dlp still follows redirects, so the
// service also DNS-checks the hostname before running it.
function validatePublicUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return { error: 'That does not look like a valid link.' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { error: 'Only http/https video links are supported.' };
  }
  if (u.username || u.password) return { error: 'Links with embedded credentials are not supported.' };
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) {
    return { error: 'That link points to a local address, which is not supported.' };
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) return { error: 'That link points to a private address, which is not supported.' };
  } else if (/^[0-9.]+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    // Decimal/octal/hex IP spellings that net.isIP does not recognise.
    return { error: 'That link does not look like a public video page.' };
  } else if (!host.includes('.')) {
    return { error: 'That link does not look like a public video page.' };
  }
  return { url: u.toString(), hostname: host };
}

// "!download <link>", "!watch female <link>", bare "!watch" replying to
// a link message. quotedText supplies the link for the bare form.
function parseVideoCommand(cmd, arg, quotedText) {
  let voice = null;
  const tokens = String(arg || '').trim().split(/\s+/).filter(Boolean);
  const rest = [];
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if ((low === 'male' || low === 'female') && cmd === 'watch' && !voice) voice = EDGE_VOICES[low];
    else rest.push(tok);
  }
  const urls = extractUrls(rest.join(' '));
  const url = urls[0] || extractUrls(quotedText || '')[0] || '';
  if (!url) {
    return { error: `Usage: \`!${cmd} <video link>\` — or reply to a message containing a link with just \`!${cmd}\`.` };
  }
  const v = validatePublicUrl(url);
  if (v.error) return { error: v.error };
  return { url: v.url, hostname: v.hostname, voice };
}

// The locked 5-minute rule. Returns the action for a known duration.
function decideVideoAction(cmd, durationSeconds, cfg) {
  const d = Number(durationSeconds);
  if (!Number.isFinite(d) || d <= 0) return { action: 'unknown-duration' };
  if (d <= cfg.maxDownloadSeconds) return { action: 'download' };
  if (cmd === 'download') return { action: 'refuse-long' };
  if (d > cfg.summaryMaxSeconds) return { action: 'too-long' };
  return { action: 'summary' };
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const sec = s % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? h + ':' : ''}${mm}:${String(sec).padStart(2, '0')}`;
}

function cleanTitle(title, fallback = 'Video') {
  const t = String(title || '').replace(/\s+/g, ' ').trim();
  return (t || fallback).slice(0, 200);
}

// ---- yt-dlp / ffmpeg argument builders (pure) ----

function isYouTubeUrl(url) {
  try {
    const host = new URL(String(url || '')).hostname.toLowerCase();
    return host === 'youtu.be' || host === 'youtube.com' ||
      host.endsWith('.youtube.com') || host === 'youtube-nocookie.com' ||
      host.endsWith('.youtube-nocookie.com');
  } catch { return false; }
}

// Shared yt-dlp flags. --no-cookies always: no account is ever used.
// Optional JS runtime (YTDLP_JS_RUNTIME) and bgutil PO-token provider
// (YTDLP_POT_PROVIDER_URL, YouTube only) help when YouTube bot-checks
// datacenter IPs; neither guarantees bypassing an IP-based block.
function ytdlpCommonArgs(url, cfg) {
  const args = ['--no-playlist', '--no-warnings', '--no-cookies'];
  const runtime = String((cfg && cfg.ytdlpJsRuntime) || '').trim();
  if (/^[a-z0-9_-]+(:[^\s;]+)?$/i.test(runtime)) {
    args.push('--js-runtimes', runtime);
  }
  const potUrl = String((cfg && cfg.ytdlpPotProviderUrl) || '').trim();
  if (potUrl && isYouTubeUrl(url) && /^https?:\/\/[^\s;]+$/i.test(potUrl)) {
    args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${potUrl}`);
  }
  return args;
}

function ytdlpMetadataArgs(url, cfg) {
  return [...ytdlpCommonArgs(url, cfg), '--skip-download',
    '--dump-single-json', '--socket-timeout', '30', '--retries', '2',
    '--', url];
}

function ytdlpDownloadArgs(url, outTemplate, cfg) {
  return [...ytdlpCommonArgs(url, cfg),
    '--socket-timeout', '30', '--retries', '3',
    '--max-filesize', `${Math.floor(cfg.maxSourceMb)}M`,
    '-f', 'bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/bv*[height<=720]+ba/b[height<=720]/b',
    '--merge-output-format', 'mp4',
    '-o', outTemplate, '--', url];
}

function ytdlpAudioArgs(url, outTemplate, cfg) {
  return [...ytdlpCommonArgs(url, cfg),
    '--socket-timeout', '30', '--retries', '3',
    '--max-filesize', `${Math.max(Math.floor(cfg.maxSourceMb), 256)}M`,
    '-f', 'ba/b', '--extract-audio', '--audio-format', 'mp3',
    '--audio-quality', '64K',
    '-o', outTemplate, '--', url];
}

// Bitrate that lands a re-encode near the WhatsApp-friendly target.
function targetVideoKbps(durationSeconds, targetMb) {
  const d = Math.max(1, Number(durationSeconds) || 1);
  const totalKbps = (targetMb * 8 * 1024) / d;
  return Math.max(250, Math.min(2500, Math.floor(totalKbps - 96)));
}

function ffmpegCompressArgs(input, output, durationSeconds, cfg) {
  const kbps = targetVideoKbps(durationSeconds, cfg.maxSendMb - 0.5);
  return ['-y', '-i', input,
    '-vf', "scale='min(720,iw)':'min(720,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2",
    '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', `${kbps}k`,
    '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`,
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
    '-movflags', '+faststart', output];
}

function wrapText(text, width = 30, maxLines = 4) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    if (line && (line + ' ' + w).length > width) { lines.push(line); line = w; }
    else line = line ? line + ' ' + w : w;
    if (lines.length === maxLines) break;
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) {
    lines[maxLines - 1] = lines[maxLines - 1].replace(/…?$/, '…');
  }
  return lines.join('\n');
}

function srtTimestamp(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
}

// Timed captions from the narration script. Sentence timing is
// proportional to word count across the real narration duration.
function buildSrt(narration, durationSeconds) {
  const sentences = String(narration || '').replace(/\s+/g, ' ').trim()
    .match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) || [];
  const chunks = [];
  for (const s of sentences) {
    const words = s.trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i < words.length; i += 9) chunks.push(words.slice(i, i + 9).join(' '));
  }
  if (!chunks.length) return '';
  const totalWords = chunks.reduce((n, c) => n + c.split(/\s+/).length, 0);
  const dur = Math.max(1, Number(durationSeconds) || totalWords / 2.5);
  let t = 0;
  return chunks.map((c, i) => {
    const share = (c.split(/\s+/).length / totalWords) * dur;
    const start = t; t += share;
    const end = i === chunks.length - 1 ? dur : t;
    return `${i + 1}\n${srtTimestamp(start)} --> ${srtTimestamp(end)}\n${wrapText(c, 34, 2)}\n`;
  }).join('\n');
}

const FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
];
function findFontFile(cfg, exists = fs.existsSync) {
  if (cfg.fontFile) return cfg.fontFile;
  return FONT_CANDIDATES.find((p) => exists(p)) || '';
}

// Summary-video ffmpeg args. Run with cwd = the job temp dir and
// relative file names, so drawtext/subtitles paths need no escaping.
function ffmpegSummaryArgs({ hasBackground, durationSeconds, fontFile, crf = 26 }) {
  const dur = Math.max(1, Number(durationSeconds) || 60);
  const font = fontFile ? `fontfile=${fontFile}:` : '';
  const bg = hasBackground
    ? '[0:v]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,boxblur=20:5,eq=brightness=-0.28:saturation=0.85[bg]'
    : '[0:v]null[bg]';
  const filter = [
    bg,
    `[bg]drawtext=${font}textfile=title.txt:fontsize=46:fontcolor=white:line_spacing=10:` +
      `box=1:boxcolor=black@0.45:boxborderw=24:x=(w-text_w)/2:y=90[vt]`,
    `[vt]drawtext=${font}textfile=keypoints.txt:fontsize=36:fontcolor=white:line_spacing=14:` +
      `box=1:boxcolor=black@0.45:boxborderw=24:x=(w-text_w)/2:y=430[vk]`,
    `[vk]subtitles=captions.srt:force_style='FontName=DejaVu Sans,FontSize=19,Bold=1,` +
      `PrimaryColour=&HFFFFFF,OutlineColour=&H000000,BorderStyle=3,BackColour=&H90000000,` +
      `Alignment=2,MarginV=64'[v]`,
  ].join(';');
  const args = ['-y'];
  if (hasBackground) args.push('-loop', '1', '-i', 'background.jpg');
  else args.push('-f', 'lavfi', '-i', 'color=c=0x111827:s=720x1280:r=30');
  args.push('-i', 'narration.mp3',
    '-filter_complex', filter,
    '-map', '[v]', '-map', '1:a',
    '-t', String((dur + 0.4).toFixed(2)),
    '-r', '30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf),
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
    '-movflags', '+faststart', 'summary.mp4');
  return args;
}

// ---- Summary script prompt + parsing (pure) ----

function videoScriptPrompt({ title, source, durationSeconds, transcript }) {
  return {
    system:
      'You turn a video transcript into a short narrated summary video script. ' +
      'Reply with JSON only, no markdown fences. Keys: "narration" (150-220 words, ' +
      'spoken naturally, about 60-90 seconds; lead with what the video is about, then ' +
      'the main points in order, then the takeaway; exact names/numbers from the ' +
      'transcript; never invent facts; if the transcript is unclear on something, ' +
      'leave it out rather than guessing), "keyPoints" (3-5 short on-screen lines, ' +
      'max 8 words each), "textSummary" (2-3 sentences for a chat caption).',
    user:
      `Video title: ${title}\nSource: ${source}\nOriginal length: ${formatDuration(durationSeconds)}\n\n` +
      `Transcript:\n${transcript}`,
  };
}

function parseVideoScript(raw) {
  let text = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = text.indexOf('{'); const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) text = text.slice(start, end + 1);
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  const narration = String(data.narration || '').replace(/\s+/g, ' ').trim();
  if (narration.split(/\s+/).filter(Boolean).length < 40) return null;
  const keyPoints = (Array.isArray(data.keyPoints) ? data.keyPoints : [])
    .map((k) => String(k || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 5);
  const textSummary = String(data.textSummary || '').replace(/\s+/g, ' ').trim();
  return { narration, keyPoints, textSummary };
}

function friendlyYtdlpError(stderr) {
  const s = String(stderr || '');
  if (/confirm you.?re not a bot|not a bot|bot check/i.test(s)) {
    return 'YouTube is blocking the server right now (bot check). The video may be public — try again later, or send the link from another platform.';
  }
  if (/private video|login required|sign in|members.only|age.restricted|confirm your age/i.test(s)) {
    return 'That video is private, age-restricted, or needs a login, so I cannot fetch it. Public links only.';
  }
  if (/video unavailable|removed|deleted|not available|404/i.test(s)) {
    return 'That video looks unavailable or removed.';
  }
  if (/unsupported url|no suitable extractor/i.test(s)) {
    return 'I do not know how to download from that site yet. YouTube, TikTok, Instagram, X and similar public links work best.';
  }
  if (/geo|not available in your country|blocked.*country/i.test(s)) {
    return 'That video is blocked in the server\'s country.';
  }
  if (/live event|is live|premieres/i.test(s)) {
    return 'That looks like a live stream or premiere, which I cannot download.';
  }
  if (/drm/i.test(s)) return 'That video is DRM-protected, so I cannot download it.';
  return 'I could not fetch that link. It may be private, blocked, or the site changed how downloads work — try another link.';
}

// ---- Queue + cooldown (pure-ish, clock injectable) ----

function createVideoQueue({ maxQueue = 5, cooldownSeconds = 120, now = Date.now } = {}) {
  const waiting = [];
  const lastAccepted = new Map();
  let running = false;

  async function pump() {
    if (running) return;
    const job = waiting.shift();
    if (!job) return;
    running = true;
    try { job.resolve(await job.run()); }
    catch (err) { job.reject(err); }
    finally { running = false; pump(); }
  }

  return {
    // Returns {accepted, position} or {accepted:false, reason, retryAfterSeconds}
    enqueue({ senderJid, owner = false, run }) {
      const key = normalizeJid(senderJid);
      const t = now();
      if (!owner && cooldownSeconds > 0) {
        const last = lastAccepted.get(key) || 0;
        const waitMs = cooldownSeconds * 1000 - (t - last);
        if (waitMs > 0) {
          return { accepted: false, reason: 'cooldown', retryAfterSeconds: Math.ceil(waitMs / 1000) };
        }
      }
      if (waiting.length >= maxQueue) return { accepted: false, reason: 'queue-full' };
      if (!owner) lastAccepted.set(key, t);
      let resolve; let reject;
      const done = new Promise((res, rej) => { resolve = res; reject = rej; });
      const job = { run, resolve, reject, owner };
      if (owner) {
        // Owner jumps ahead of waiting group jobs, never interrupts a
        // job already running.
        const idx = waiting.findIndex((j) => !j.owner);
        if (idx === -1) waiting.push(job); else waiting.splice(idx, 0, job);
      } else waiting.push(job);
      const position = waiting.indexOf(job) + (running ? 1 : 0);
      pump();
      return { accepted: true, position, done };
    },
    get waitingCount() { return waiting.length; },
    get running() { return running; },
  };
}

// ---- Service ----

function defaultExecFile(cmd, args, { timeout = 60000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, cwd, maxBuffer: 32 * MB }, (err, stdout, stderr) => {
      if (err) { err.stderr = String(stderr || ''); err.stdout = String(stdout || ''); reject(err); }
      else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function defaultDnsCheck(hostname, lookup = dns.promises.lookup) {
  if (net.isIP(hostname)) return isPrivateIp(hostname) ? 'private' : 'ok';
  try {
    const rows = await lookup(hostname, { all: true });
    if (rows.some((r) => isPrivateIp(r.address))) return 'private';
    return 'ok';
  } catch {
    // DNS failure will surface as a plain yt-dlp failure; do not block
    // a public hostname because one lookup hiccuped.
    return 'unknown';
  }
}

function createVideoService(deps = {}) {
  const env = deps.env || process.env;
  const cfg = videoConfig(env);
  const exec = deps.execFileImpl || defaultExecFile;
  const fetchImpl = deps.fetchImpl || fetch;
  const dnsCheck = deps.dnsCheck || ((host) => defaultDnsCheck(host));
  const queue = createVideoQueue({
    maxQueue: cfg.maxQueue, cooldownSeconds: cfg.cooldownSeconds, now: deps.now,
  });

  async function runTool(cmd, args, opts, what) {
    try {
      return await exec(cmd, args, opts);
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new Error(`${what} is not installed on the server yet (see README video setup)`);
      }
      if (err.killed || err.signal === 'SIGTERM') {
        throw new Error(`${what} took too long and was stopped. Try a shorter video.`);
      }
      throw err;
    }
  }

  async function fetchMetadata(url) {
    const { stdout } = await runTool(cfg.ytdlpCmd, ytdlpMetadataArgs(url, cfg),
      { timeout: 90000 }, 'yt-dlp');
    let meta;
    try { meta = JSON.parse(stdout); } catch { throw new Error('Could not read that video\'s details.'); }
    if (meta.is_live || meta.live_status === 'is_live' || meta.live_status === 'is_upcoming') {
      throw new Error('That looks like a live stream or premiere, which I cannot download.');
    }
    if (meta.availability && !/public|unlisted/i.test(meta.availability)) {
      throw new Error('That video is not public, so I cannot fetch it. Public links only.');
    }
    return {
      title: cleanTitle(meta.title),
      duration: Number(meta.duration) || 0,
      uploader: cleanTitle(meta.uploader || meta.channel || meta.extractor_key || '', ''),
      source: cleanTitle(meta.extractor_key || '', 'video'),
      thumbnail: typeof meta.thumbnail === 'string' ? meta.thumbnail : '',
      webpageUrl: typeof meta.webpage_url === 'string' ? meta.webpage_url : url,
    };
  }

  function findOutput(dir, prefix) {
    const files = fs.readdirSync(dir)
      .filter((f) => f.startsWith(prefix + '.') && !f.endsWith('.part') && !f.endsWith('.ytdl'))
      .map((f) => path.join(dir, f))
      .filter((f) => fs.statSync(f).isFile() && fs.statSync(f).size > 0)
      .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    return files[0] || '';
  }

  async function probeDuration(file) {
    try {
      const { stdout } = await exec(cfg.ffprobeCmd,
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
        { timeout: 30000 });
      const d = Number(String(stdout).trim());
      return Number.isFinite(d) && d > 0 ? d : 0;
    } catch { return 0; }
  }

  async function downloadOriginal(ctx, meta, url, dir) {
    const template = path.join(dir, 'video.%(ext)s');
    await runTool(cfg.ytdlpCmd, ytdlpDownloadArgs(url, template, cfg),
      { timeout: 10 * 60 * 1000, cwd: dir }, 'yt-dlp');
    let file = findOutput(dir, 'video');
    if (!file) throw new Error('The download finished but no video file was produced.');
    const sizeMb = fs.statSync(file).size / MB;
    const isMp4 = path.extname(file).toLowerCase() === '.mp4';
    if (!isMp4 || sizeMb > cfg.maxSendMb) {
      const out = path.join(dir, 'video-send.mp4');
      await runTool(cfg.ffmpegCmd,
        ffmpegCompressArgs(file, out, meta.duration, cfg),
        { timeout: 10 * 60 * 1000, cwd: dir }, 'ffmpeg');
      if (!fs.existsSync(out) || !fs.statSync(out).size) {
        throw new Error('Compressing that video for WhatsApp failed.');
      }
      file = out;
    }
    const finalMb = fs.statSync(file).size / MB;
    if (finalMb > cfg.maxSendMb + 1) {
      throw new Error(
        `That video is still ${finalMb.toFixed(1)}MB after compression, too large to send here. ` +
        'Try `!watch <link>` for a summary video instead.');
    }
    const caption =
      `🎬 *${meta.title}*\n` +
      `${meta.uploader ? meta.uploader + ' · ' : ''}${formatDuration(meta.duration)} · via ${meta.source}\n` +
      meta.webpageUrl;
    await ctx.sendVideo(fs.readFileSync(file), caption);
  }

  async function downloadThumbnail(meta, dir) {
    if (!meta.thumbnail) return false;
    const v = validatePublicUrl(meta.thumbnail);
    if (v.error) return false;
    try {
      const res = await fetchImpl(meta.thumbnail, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) return false;
      const type = String(res.headers && res.headers.get ? res.headers.get('content-type') || '' : '');
      if (type && !/^image\//i.test(type)) return false;
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length || buf.length > 4 * MB) return false;
      const raw = path.join(dir, 'background-raw');
      fs.writeFileSync(raw, buf);
      await exec(cfg.ffmpegCmd,
        ['-y', '-i', raw, '-vf', 'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280',
          '-frames:v', '1', path.join(dir, 'background.jpg')],
        { timeout: 60000, cwd: dir });
      return fs.existsSync(path.join(dir, 'background.jpg'));
    } catch { return false; }
  }

  async function transcribeLongAudio(ctx, audioFile, dir) {
    const size = fs.statSync(audioFile).size;
    const limit = 24 * MB;
    let parts = [audioFile];
    if (size > limit) {
      const duration = await probeDuration(audioFile);
      const bytesPerSecond = duration > 0 ? size / duration : 8192;
      const segmentSeconds = Math.max(240, Math.min(900, Math.floor((20 * MB) / bytesPerSecond)));
      await runTool(cfg.ffmpegCmd,
        ['-y', '-i', audioFile, '-f', 'segment', '-segment_time', String(segmentSeconds),
          '-c', 'copy', path.join(dir, 'part-%03d.mp3')],
        { timeout: 10 * 60 * 1000, cwd: dir }, 'ffmpeg');
      parts = fs.readdirSync(dir).filter((f) => /^part-\d+\.mp3$/.test(f)).sort()
        .map((f) => path.join(dir, f));
      if (!parts.length) throw new Error('Splitting that audio for transcription failed.');
    }
    const texts = [];
    for (const part of parts) {
      const text = await deps.transcribe(fs.readFileSync(part), {
        config: ctx.config, mimetype: 'audio/mpeg', filename: 'audio.mp3',
      });
      if (text) texts.push(text);
    }
    return texts.join(' ').replace(/\s+/g, ' ').trim();
  }

  async function buildScript(ctx, meta, transcript) {
    let source = transcript;
    if (source.length > 60000) {
      // Long transcript: condense in slices first so the script call
      // sees the whole video, not only the opening.
      const slices = [];
      for (let i = 0; i < source.length; i += 30000) slices.push(source.slice(i, i + 30000));
      const notes = [];
      for (const slice of slices.slice(0, 8)) {
        notes.push(await deps.callLlm(ctx.config,
          'Summarise this transcript slice into dense factual notes: main points in order, exact names/numbers, no invention.',
          slice, 2500));
      }
      source = notes.join('\n');
    }
    const prompt = videoScriptPrompt({
      title: meta.title, source: meta.source,
      durationSeconds: meta.duration, transcript: source,
    });
    const raw = await deps.callLlm(ctx.config, prompt.system, prompt.user, 3000);
    const script = parseVideoScript(raw);
    if (!script) throw new Error('I could not write a summary script for that video. Try again in a bit.');
    return script;
  }

  async function summaryVideo(ctx, meta, url, dir, voice) {
    await ctx.sendText(
      `⏳ That one is ${formatDuration(meta.duration)} — making your summary video ` +
      '(downloading audio, transcribing, narrating). This can take a few minutes…');
    const template = path.join(dir, 'audio.%(ext)s');
    await runTool(cfg.ytdlpCmd, ytdlpAudioArgs(url, template, cfg),
      { timeout: 15 * 60 * 1000, cwd: dir }, 'yt-dlp');
    const audioFile = findOutput(dir, 'audio');
    if (!audioFile) throw new Error('The audio download produced no file.');
    const transcript = await transcribeLongAudio(ctx, audioFile, dir);
    if (transcript.split(/\s+/).filter(Boolean).length < 40) {
      throw new Error('I could not hear enough speech in that video to summarise it (it may be music or silent).');
    }
    const script = await buildScript(ctx, meta, transcript);
    const narration = await deps.generateNarration(script.narration, voice);
    if (!narration || !narration.length) throw new Error('Narration generation produced no audio.');
    fs.writeFileSync(path.join(dir, 'narration.mp3'), narration);
    const narrationDuration = await probeDuration(path.join(dir, 'narration.mp3')) ||
      script.narration.split(/\s+/).length / 2.5;
    fs.writeFileSync(path.join(dir, 'title.txt'), wrapText(meta.title, 26, 3));
    fs.writeFileSync(path.join(dir, 'keypoints.txt'),
      script.keyPoints.map((k) => '• ' + wrapText(k, 34, 2).replace(/\n/g, '\n  ')).join('\n') || '• Summary');
    fs.writeFileSync(path.join(dir, 'captions.srt'), buildSrt(script.narration, narrationDuration));
    const hasBackground = await downloadThumbnail(meta, dir);
    const fontFile = findFontFile(cfg);
    await runTool(cfg.ffmpegCmd,
      ffmpegSummaryArgs({ hasBackground, durationSeconds: narrationDuration, fontFile }),
      { timeout: 10 * 60 * 1000, cwd: dir }, 'ffmpeg');
    let out = path.join(dir, 'summary.mp4');
    if (!fs.existsSync(out) || !fs.statSync(out).size) {
      throw new Error('Building the summary video failed.');
    }
    if (fs.statSync(out).size / MB > cfg.maxSendMb + 1) {
      await runTool(cfg.ffmpegCmd,
        ffmpegSummaryArgs({ hasBackground, durationSeconds: narrationDuration, fontFile, crf: 34 }),
        { timeout: 10 * 60 * 1000, cwd: dir }, 'ffmpeg');
    }
    if (fs.statSync(out).size / MB > cfg.maxSendMb + 1) {
      throw new Error('The summary video came out too large to send. Try again, or ask for a shorter video.');
    }
    const caption =
      `🎬 *Summary: ${meta.title}*\n` +
      (script.textSummary ? script.textSummary + '\n' : '') +
      `Original (${formatDuration(meta.duration)}) via ${meta.source}: ${meta.webpageUrl}`;
    await ctx.sendVideo(fs.readFileSync(out), caption.slice(0, 1000));
  }

  async function processJob(ctx, cmd, parsed) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `summary-bot-video-${process.pid}-`));
    try {
      if (await dnsCheck(parsed.hostname) === 'private') {
        await ctx.sendText('That link resolves to a private address, which is not supported.');
        return;
      }
      let meta;
      try {
        meta = await fetchMetadata(parsed.url);
      } catch (err) {
        await ctx.sendText(err.stderr ? friendlyYtdlpError(err.stderr) : err.message);
        return;
      }
      const decision = decideVideoAction(cmd, meta.duration, cfg);
      if (decision.action === 'unknown-duration') {
        await ctx.sendText(`I could not tell how long “${meta.title}” is, so I cannot decide safely. Try a direct video link.`);
        return;
      }
      if (decision.action === 'refuse-long') {
        await ctx.sendText(
          `🎬 *${meta.title}* is ${formatDuration(meta.duration)} — longer than ${formatDuration(cfg.maxDownloadSeconds)}, ` +
          'so I will not dump the whole file here. Use `!watch <link>` and I will make a short narrated summary video instead.');
        return;
      }
      if (decision.action === 'too-long') {
        await ctx.sendText(
          `🎬 *${meta.title}* is ${formatDuration(meta.duration)} — over my ${formatDuration(cfg.summaryMaxSeconds)} ` +
          'summary limit. Send a shorter video and I will handle it.');
        return;
      }
      try {
        if (decision.action === 'download') {
          await ctx.sendText(`⏳ Downloading *${meta.title}* (${formatDuration(meta.duration)}), one moment…`);
          await downloadOriginal(ctx, meta, parsed.url, dir);
        } else {
          const voice = parsed.voice ||
            String(env.EDGE_TTS_VOICE || '').trim() || EDGE_VOICES.male;
          await summaryVideo(ctx, meta, parsed.url, dir, voice);
        }
      } catch (err) {
        console.error('Video job failed:', err.message);
        await ctx.sendText(err.stderr ? friendlyYtdlpError(err.stderr) : `Sorry — ${err.message}`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // ctx: {senderJid, senderName, config, sendText(text), sendVideo(buffer, caption)}
  async function handle(ctx, cmd, arg, quotedText) {
    if (!cfg.enabled) {
      await ctx.sendText('Video commands are turned off on this bot (VIDEO_ENABLED=0).');
      return true;
    }
    const parsed = parseVideoCommand(cmd, arg, quotedText);
    if (parsed.error) { await ctx.sendText(parsed.error); return true; }
    const owner = isOwner(ctx.senderJid, cfg);
    const result = queue.enqueue({
      senderJid: ctx.senderJid, owner,
      run: () => processJob(ctx, cmd, parsed),
    });
    if (!result.accepted) {
      if (result.reason === 'cooldown') {
        await ctx.sendText(
          `Easy — one video request per person every ${formatDuration(cfg.cooldownSeconds)}. ` +
          `Try again in about ${result.retryAfterSeconds}s.`);
      } else {
        await ctx.sendText('The video queue is full right now. Try again in a few minutes.');
      }
      return true;
    }
    if (result.position > 0) {
      await ctx.sendText(`⏳ Video request queued — ${result.position} job${result.position === 1 ? '' : 's'} ahead of yours.`);
    }
    // Do not block message handling for minutes; failures inside the
    // job are already reported to the group.
    result.done.catch((err) => console.error('Video queue job crashed:', err.message));
    return true;
  }

  return { handle, queue, config: cfg, _processJob: processJob };
}

module.exports = {
  createVideoService, createVideoQueue, videoConfig, parseVideoCommand,
  extractUrls, validatePublicUrl, isPrivateIp, decideVideoAction,
  formatDuration, ytdlpMetadataArgs, ytdlpDownloadArgs, ytdlpAudioArgs,
  ffmpegCompressArgs, ffmpegSummaryArgs, targetVideoKbps, wrapText,
  buildSrt, srtTimestamp, videoScriptPrompt, parseVideoScript,
  friendlyYtdlpError, isYouTubeUrl, ytdlpCommonArgs, normalizeJid, ownerJidFromEnv, isOwner, findFontFile,
  EDGE_VOICES,
};
