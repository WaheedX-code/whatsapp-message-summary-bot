// Group commands. All handlers get one context object so wiring in
// index.js stays small. ctx.config is the LLM config {apiKey, baseUrl, model}.
//
// Summary shape: brief by default (one phone screen), full on demand.
// Full summaries go to the requester's DM by default so the group is
// not spammed with an essay (SUMMARY_FULL_TO_DM=0 sends full to group).

const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { summarizeDetailed, summarizeForme, summarizeVibe, callLLM, MAX_MESSAGES_PER_SUMMARY } = require('./summarize');
const features = require('./features');
const { createVideoService } = require('./video');
const { transcribeAudio } = require('./transcribe');

const DAY_MS = 24 * 60 * 60 * 1000;

const HELP_TEXT =
  `🤖 *Summary Bot — help*\n\n` +
  `*Summaries*\n` +
  `*!summary* / *!summary 100* — brief catch-up, one screen (since last summary, or last n)\n` +
  `*!summary full* / *!summary 200 full* — comprehensive version, sent to your DM\n` +
  `*!more* — full detail from the last summary, if cached (no new AI call)\n` +
  `*!forme* — your personal catch-up since you last spoke\n` +
  `*!voice 100* — brief summary as a Nigerian voice note (!voice female for the Ezinne voice)\n` +
  `*!vibe* — quote of the day, funniest exchange, member spotlight\n` +
  `*!digest* — brief daily digest summary

` +
  `*Video*\n` +
  `*!download <link>* — download a public video up to 5 minutes (YouTube, TikTok, Instagram, X…)\n` +
  `*!watch <link>* — longer video? Get a short narrated summary video instead (!watch female for Ezinne)\n` +
  `Reply to a link message with just *!download* or *!watch* — no copy-paste needed.\n\n` +
  `*Group memory*\n` +
  `*!recall <word>* — who said what about a topic, exact quotes\n` +
  `*!who <word>* — same search, grouped by person\n` +
  `*!decisions* / *!actions* / *!mentions* — that section of the last summary\n` +
  `*!loops* — open actions/questions · *!done <id>* closes one · *!nudge* reminds the group\n` +
  `*!money* — payments/contributions mentioned · *!deadlines* — dates/deadlines mentioned\n\n` +
  `*Fun*\n` +
  `*!poll Question | Option 1 | Option 2* — start a poll\n` +
  `*!help* — this message\n\n` +
  `The bot only sees messages after it joined, plus history shared when it was added. Voice notes are transcribed so summaries include them. ` +
  `Brief summaries still say who said what and who mentioned whom — full detail is one command away.`;

function parseCommand(text) {
  const t = (text || '').trim();
  if (!t.startsWith('!')) return null;
  const parts = t.slice(1).split(/\s+/);
  return { cmd: parts[0].toLowerCase(), arg: parts.slice(1).join(' ') };
}

// "!summary", "!summary 200", "!summary full", "!summary 200 full",
// "!summary brief 200" → {limit, mode} or {error}
function parseSummaryArg(arg) {
  let limit; let mode = 'brief';
  for (const tok of String(arg || '').trim().split(/\s+/).filter(Boolean)) {
    const low = tok.toLowerCase();
    if (low === 'full' || low === 'brief') mode = low;
    else if (/^\d+$/.test(tok) && Number(tok) > 0) limit = Math.min(Number(tok), MAX_MESSAGES_PER_SUMMARY);
    else return { error: 'Usage: `!summary`, `!summary 200`, `!summary full`, or `!summary 200 full`.' };
  }
  return { limit, mode };
}

function envFlag(name, defaultOn) {
  const v = (process.env[name] || '').trim();
  if (!v) return defaultOn;
  return !/^(0|false|no|off)$/i.test(v);
}

async function send(ctx, jid, content, quoted = true) {
  return ctx.sock.sendMessage(jid, content, quoted && ctx.msg ? { quoted: ctx.msg } : undefined);
}
async function sendText(ctx, text, jid = ctx.groupJid) {
  // Tag requester in group so Mentions-of-you notifies them.
  const mentions = jid === ctx.groupJid && ctx.senderJid ? [ctx.senderJid] : undefined;
  return send(ctx, jid, { text, mentions });
}

function cacheAndLoops(ctx, result, label, count) {
  try {
    ctx.store.saveSummaryCache(ctx.groupJid, {
      brief: result.brief, full: result.full, mode: result.mode, label,
      messageCount: count, requesterName: ctx.senderName, requesterJid: ctx.senderJid,
    });
    const loops = features.parseOpenLoops(result.full || result.brief || result.text || '');
    if (loops.length) ctx.store.addOpenLoops(ctx.groupJid, loops);
  } catch (err) { console.error('Cache/loops failed:', err.message); }
}

async function deliverSummary(ctx, result, title) {
  let brief = result.brief; let full = result.full;
  if (title) {
    if (brief) brief = brief.replace('📋 *Brief summary*', `☀️ *${title}*`);
    if (full) full = full.replace('📋 *Catch-up summary*', `☀️ *${title}*`);
  }
  if (result.mode === 'brief') {
    await sendText(ctx, brief);
    return;
  }
  // Full mode: DM by default, brief pointer in group.
  const toDm = envFlag('SUMMARY_FULL_TO_DM', true) && ctx.senderJid;
  if (toDm) {
    try {
      await ctx.sock.sendMessage(ctx.senderJid, { text: full });
      await sendText(ctx, brief
        ? brief + '\n\n_Full summary sent to your DM._'
        : '📋 Full summary sent to your DM. Type `!summary` for the brief version here.');
      return;
    } catch (err) {
      console.error('DM delivery failed, falling back to group:', err.message);
      await sendText(ctx, 'Could not DM you the full summary, so here it is:\n\n' + full);
      return;
    }
  }
  await sendText(ctx, full);
}

async function runSummary(ctx, { limit, title, mode = 'brief' } = {}) {
  const { store, config, groupJid, senderJid, senderName } = ctx;
  let messages; let label;
  if (limit) {
    messages = store.getLastMessages(groupJid, limit);
    label = `last ${messages.length} messages`;
  } else {
    const lastTs = store.getLastSummaryTs(groupJid);
    const sinceTs = lastTs > 0 ? lastTs : Date.now() - DAY_MS;
    messages = store.getMessagesSince(groupJid, sinceTs, MAX_MESSAGES_PER_SUMMARY);
    label = lastTs > 0 ? 'since last summary' : 'last 24h';
  }
  if (messages.length === 0) {
    await sendText(ctx, 'Nothing new to summarize yet — I only see messages sent after I joined the group, plus any history shared when I was added.');
    return;
  }
  await sendText(ctx, `⏳ Summarizing ${messages.length} messages (${mode}), one moment…`);
  const sinceTs = messages[0].timestamp;
  const mentions = store.getMentionMessages(groupJid, sinceTs, senderJid, senderName);
  const contributors = store.getTopContributors(groupJid, sinceTs);
  try {
    const result = await summarizeDetailed(messages, {
      config, requesterName: senderName, mentions, contributors, label, mode,
      cacheFull: envFlag('SUMMARY_CACHE_FULL', false),
    });
    if (!result || !result.text) { await sendText(ctx, 'I could not build a summary from those messages.'); return; }
    cacheAndLoops(ctx, result, label, messages.length);
    await deliverSummary(ctx, result, title);
    store.markSummarized(groupJid, messages[messages.length - 1].timestamp);
  } catch (err) {
    console.error('Summary failed:', err.message);
    await sendText(ctx, 'Sorry, the summary failed — the AI service may be down or the API key may be wrong. Try again in a bit.');
  }
}

async function runForme(ctx) {
  const { store, config, groupJid, senderJid, senderName } = ctx;
  const lastSpoke = store.getLastSenderMessageTs(groupJid, senderJid);
  const since = lastSpoke > 0 ? lastSpoke : Date.now() - DAY_MS;
  let messages = store.getMessagesSince(groupJid, since, 500)
    .filter((m) => m.sender_jid !== senderJid);
  if (messages.length === 0) {
    await sendText(ctx, `Nothing new for you, ${senderName} — no group messages since you last spoke.`);
    return;
  }
  const label = lastSpoke > 0 ? 'since you last spoke' : 'last 24h';
  await sendText(ctx, `⏳ Checking what needs you (${messages.length} messages), one moment…`);
  const mentions = store.getMentionMessages(groupJid, since, senderJid, senderName);
  try {
    const text = await summarizeForme(messages, { config, requesterName: senderName, mentions, label });
    await sendText(ctx, text || 'I could not build your catch-up from those messages.');
  } catch (err) {
    console.error('Forme failed:', err.message);
    await sendText(ctx, 'Sorry, that failed — the AI service may be down. Try again in a bit.');
  }
}

async function runVibe(ctx, arg) {
  const n = parseInt(arg, 10);
  const limit = Number.isNaN(n) || n <= 0 ? 200 : Math.min(n, 500);
  const messages = ctx.store.getLastMessages(ctx.groupJid, limit);
  if (!messages.length) { await sendText(ctx, 'No messages stored yet for a vibe check.'); return; }
  await sendText(ctx, '⏳ Checking the vibe, one moment…');
  try {
    const text = await summarizeVibe(messages, { config: ctx.config, label: `last ${messages.length} messages` });
    await sendText(ctx, text || 'No vibe to report yet.');
  } catch (err) {
    console.error('Vibe failed:', err.message);
    await sendText(ctx, 'Sorry, the vibe check failed — the AI service may be down. Try again in a bit.');
  }
}

// ---- Voice generation ----
// Default provider is edge-tts (free, Nigerian voices, no API key).
// TTS_PROVIDER=api uses an OpenAI-compatible /audio/speech endpoint
// instead; if edge fails and TTS_API_KEY is set, the API is tried as
// backup. Last resort is always the brief in text — never fake audio.

function execFileCapture(cmd, args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    // execFile without a shell: the summary text is one argv entry,
    // so nothing in it can be interpreted as a command.
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.stderr = String(stderr || ''); reject(err); }
      else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}
async function execFileAsync(cmd, args, timeoutMs = 60000) {
  return (await execFileCapture(cmd, args, timeoutMs)).stdout;
}

async function generateEdgeAudio(speechText, voice) {
  const tmpFile = path.join(os.tmpdir(), `summary-bot-voice-${process.pid}-${crypto.randomBytes(6).toString('hex')}.mp3`);
  const customCmd = (process.env.EDGE_TTS_CMD || '').trim();
  const attempts = customCmd
    ? [{ cmd: customCmd, prefix: [] }]
    : [{ cmd: 'edge-tts', prefix: [] }, { cmd: 'python3', prefix: ['-m', 'edge_tts'] }];
  try {
    let lastErr;
    for (const a of attempts) {
      try {
        await execFileAsync(a.cmd, [...a.prefix, '--voice', voice, '--text', speechText, '--write-media', tmpFile]);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        // Only fall through to the next command form when this one
        // does not exist; a generation failure (e.g. the unofficial
        // Microsoft endpoint refusing) would fail the same way again.
        if (err.code !== 'ENOENT') break;
      }
    }
    if (lastErr) {
      if (lastErr.code === 'ENOENT' || /No module named edge_tts/.test(lastErr.stderr || '')) {
        throw new Error('edge-tts is not installed on the server yet (see README voice setup)');
      }
      const detail = (lastErr.stderr || lastErr.message || '').trim().split(/\r?\n/)[0].slice(0, 160);
      throw new Error(`edge-tts failed${detail ? ': ' + detail : ''}`);
    }
    const audio = await fs.promises.readFile(tmpFile);
    if (!features.isMp3Buffer(audio)) throw new Error('edge-tts produced no valid MP3 audio');
    return audio;
  } finally {
    fs.promises.unlink(tmpFile).catch(() => {});
  }
}

async function generateApiAudio(speechText) {
  const ttsKey = (process.env.TTS_API_KEY || '').trim();
  const base = (process.env.TTS_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const res = await fetch(base + '/audio/speech', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ttsKey}` },
    body: JSON.stringify({
      model: process.env.TTS_MODEL || 'tts-1',
      voice: process.env.TTS_VOICE || 'alloy',
      input: speechText.slice(0, 4000),
    }),
  });
  if (!res.ok) throw new Error(`TTS API failed (${res.status})`);
  const audio = Buffer.from(await res.arrayBuffer());
  if (!audio.length) throw new Error('TTS API returned empty audio');
  return audio;
}

// WhatsApp voice notes are OGG/Opus; MP3 with ptt:true will not
// download/play on mobile. Convert generated MP3 with ffmpeg
// (execFile, no shell) before sending as a voice note.
async function convertMp3ToOggOpus(mp3Buffer) {
  const id = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const inFile = path.join(os.tmpdir(), `summary-bot-voice-${id}.mp3`);
  const outFile = path.join(os.tmpdir(), `summary-bot-voice-${id}.ogg`);
  const cmd = (process.env.FFMPEG_CMD || '').trim() || 'ffmpeg';
  try {
    await fs.promises.writeFile(inFile, mp3Buffer);
    let stderr;
    try {
      ({ stderr } = await execFileCapture(cmd, features.buildFfmpegArgs(inFile, outFile)));
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new Error('ffmpeg is not installed on the server yet (sudo apt install -y ffmpeg)');
      }
      const detail = (err.stderr || err.message || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
      throw new Error(`ffmpeg conversion failed${detail ? ': ' + detail.slice(0, 160) : ''}`);
    }
    const audio = await fs.promises.readFile(outFile);
    if (!audio.length || !features.isOggBuffer(audio)) {
      throw new Error('ffmpeg produced no valid OGG/Opus audio');
    }
    return { audio, seconds: features.parseFfmpegDuration(stderr) };
  } finally {
    fs.promises.unlink(inFile).catch(() => {});
    fs.promises.unlink(outFile).catch(() => {});
  }
}

// Shared by the edge and API paths: OGG/Opus voice note when ffmpeg
// conversion works; otherwise the original MP3 as a regular playable
// audio file (ptt:false) — never MP3 marked as a voice note again.
async function sendVoiceAudio(ctx, mp3Buffer) {
  try {
    const { audio, seconds } = await convertMp3ToOggOpus(mp3Buffer);
    const delivery = features.chooseAudioDelivery(true);
    const message = { audio, mimetype: delivery.mimetype, ptt: delivery.ptt };
    if (seconds) message.seconds = seconds;
    await send(ctx, ctx.groupJid, message);
  } catch (err) {
    console.error(`Voice note conversion failed: ${err.message}. ` +
      'Sending MP3 as regular audio instead. Install ffmpeg on the server ' +
      '(sudo apt install -y ffmpeg) for proper WhatsApp voice notes.');
    const delivery = features.chooseAudioDelivery(false);
    await send(ctx, ctx.groupJid, { audio: mp3Buffer, mimetype: delivery.mimetype, ptt: delivery.ptt });
  }
}

async function runVoice(ctx, arg) {
  const parsed = features.parseVoiceArg(arg, MAX_MESSAGES_PER_SUMMARY);
  if (parsed.error) { await sendText(ctx, parsed.error); return; }
  const { limit } = parsed;
  const messages = limit
    ? ctx.store.getLastMessages(ctx.groupJid, limit)
    : ctx.store.getMessagesSince(ctx.groupJid, Date.now() - DAY_MS, MAX_MESSAGES_PER_SUMMARY);
  if (!messages.length) { await sendText(ctx, 'Nothing new to read out yet.'); return; }
  await sendText(ctx, `⏳ Preparing your voice summary (${messages.length} messages), one moment…`);
  const sinceTs = messages[0].timestamp;
  const mentions = ctx.store.getMentionMessages(ctx.groupJid, sinceTs, ctx.senderJid, ctx.senderName);
  const contributors = ctx.store.getTopContributors(ctx.groupJid, sinceTs);
  let brief;
  try {
    const result = await summarizeDetailed(messages, {
      config: ctx.config, requesterName: ctx.senderName, mentions, contributors,
      label: `last ${messages.length} messages`, mode: 'brief',
    });
    brief = result && result.brief;
    if (result) cacheAndLoops(ctx, result, `last ${messages.length} messages`, messages.length);
  } catch (err) {
    console.error('Voice summary failed:', err.message);
    await sendText(ctx, 'Sorry, the summary failed — the AI service may be down. Try again in a bit.');
    return;
  }
  if (!brief) { await sendText(ctx, 'I could not build a summary from those messages.'); return; }
  const speechText = features.cleanSpeechText(brief);
  const selection = features.selectTtsProvider(process.env);
  const edgeVoice = parsed.voice || (process.env.EDGE_TTS_VOICE || '').trim() || features.EDGE_VOICES.male;
  const failures = [];
  const trySend = async (generate, label) => {
    try {
      const audio = await generate();
      await sendVoiceAudio(ctx, audio);
      return true;
    } catch (err) {
      console.error(`${label} voice failed:`, err.message);
      failures.push(err.message);
      return false;
    }
  };
  if (selection.provider === 'edge') {
    if (await trySend(() => generateEdgeAudio(speechText, edgeVoice), 'edge-tts')) return;
    if (selection.fallbackToApi && await trySend(() => generateApiAudio(speechText), 'TTS API')) return;
  } else if (!selection.hasApiKey) {
    failures.push('TTS_PROVIDER=api but TTS_API_KEY is not set in .env');
  } else if (await trySend(() => generateApiAudio(speechText), 'TTS API')) {
    return;
  }
  await sendText(ctx, brief + `\n\n_Voice generation failed (${failures.join('; ') || 'unknown error'}), so here is the brief in text._`);
}

// Narration for summary videos reuses the same TTS selection as
// !voice: edge-tts Nigerian voice by default, API backup if configured.
async function generateNarration(text, voice) {
  const speechText = features.cleanSpeechText(text, 2200);
  const selection = features.selectTtsProvider(process.env);
  if (selection.provider === 'edge') {
    try { return await generateEdgeAudio(speechText, voice); }
    catch (err) {
      if (!selection.fallbackToApi) throw err;
      console.error('edge-tts narration failed, trying TTS API:', err.message);
      return generateApiAudio(speechText);
    }
  }
  if (!selection.hasApiKey) throw new Error('TTS_PROVIDER=api but TTS_API_KEY is not set in .env');
  return generateApiAudio(speechText);
}

let videoService = null;
function getVideoService() {
  if (!videoService) {
    videoService = createVideoService({
      callLlm: callLLM,
      transcribe: transcribeAudio,
      generateNarration,
    });
  }
  return videoService;
}

async function runVideoCommand(ctx, cmd, arg) {
  const quotedText = ctx.msg
    ? features.extractReplyContext(ctx.msg.message).quotedText
    : '';
  await getVideoService().handle({
    senderJid: ctx.senderJid,
    senderName: ctx.senderName,
    config: ctx.config,
    sendText: (text) => sendText(ctx, text),
    sendVideo: (buffer, caption) => send(ctx, ctx.groupJid,
      { video: buffer, mimetype: 'video/mp4', caption }),
  }, cmd, arg, quotedText);
}

function cachedSectionReply(ctx, names, label) {
  const cache = ctx.store.getSummaryCache(ctx.groupJid);
  const text = cache && (cache.full || cache.brief);
  if (!text) return `No summary cached yet — run \`!summary\` first, then \`!${label}\` pulls that section with no new AI call.`;
  const section = features.getSection(text, names);
  if (!section) return `The last summary has no ${label} section. Run \`!summary full\` for the comprehensive version.`;
  return `*${label[0].toUpperCase() + label.slice(1)}* (from last summary, ${cache.label || ''})\n${section}`;
}

async function handleCommand(ctx) {
  const { sock, groupJid, msg } = ctx;
  const parsed = parseCommand(ctx.text);
  if (!parsed) return false;
  const arg = parsed.arg.trim();

  switch (parsed.cmd) {
    case 'summary': {
      const p = parseSummaryArg(arg);
      if (p.error) { await sendText(ctx, p.error); return true; }
      await runSummary(ctx, { limit: p.limit, mode: p.mode });
      return true;
    }
    case 'digest':
      await runSummary(ctx, { title: 'Daily digest', mode: 'brief' });
      return true;
    case 'more': {
      const cache = ctx.store.getSummaryCache(groupJid);
      if (cache && cache.full) {
        // Full detail without a new LLM call; DM it like !summary full.
        await deliverSummary(ctx, { mode: 'full', brief: cache.brief, full: cache.full });
      } else if (cache && cache.brief) {
        await sendText(ctx, 'The last summary was brief-only, so there is no cached full version to expand (that saves an AI call). Run `!summary full` for the comprehensive version, or set SUMMARY_CACHE_FULL=1 to cache both every time.');
      } else {
        await sendText(ctx, 'No summary cached yet — run `!summary` first, then `!more` expands it.');
      }
      return true;
    }
    case 'actions':
      await sendText(ctx, cachedSectionReply(ctx, ['Action items', 'Decisions/actions', 'Needs you / Still open'], 'actions'));
      return true;
    case 'mentions':
      await sendText(ctx, cachedSectionReply(ctx, ['Mentions of you', 'Who mentioned whom', 'Needs you / Still open'], 'mentions'));
      return true;
    case 'decisions':
      await sendText(ctx, cachedSectionReply(ctx, ['Decisions made', 'Decisions/actions', 'What happened'], 'decisions'));
      return true;
    case 'forme':
      await runForme(ctx);
      return true;
    case 'vibe':
      await runVibe(ctx, arg);
      return true;
    case 'voice':
      await runVoice(ctx, arg);
      return true;
    case 'download':
    case 'watch':
      await runVideoCommand(ctx, parsed.cmd, arg);
      return true;
    case 'loops': {
      const loops = ctx.store.listOpenLoops(groupJid);
      if (!loops.length) { await sendText(ctx, '🎉 No open loops — every action/question from recent summaries is closed.'); return true; }
      const lines = loops.map((l) => `• #${l.id} [${l.kind}] ${l.text}`);
      await sendText(ctx, `🔁 *Open loops* (${loops.length})\n${lines.join('\n')}\n\nClose one with \`!done <id>\`.`);
      return true;
    }
    case 'done': {
      const id = parseInt(arg, 10);
      if (Number.isNaN(id)) { await sendText(ctx, 'Usage: `!done <id>` — see IDs with `!loops`.'); return true; }
      const ok = ctx.store.closeOpenLoop(groupJid, id, ctx.senderName);
      await sendText(ctx, ok ? `✅ Loop #${id} closed by ${ctx.senderName}.` : `Loop #${id} is not open (already done, or wrong ID — check \`!loops\`).`);
      return true;
    }
    case 'nudge': {
      const loops = ctx.store.listOpenLoops(groupJid, 10);
      if (!loops.length) { await sendText(ctx, '🎉 Nothing to nudge — no open loops.'); return true; }
      const lines = loops.map((l) => `• #${l.id} ${l.owner_name ? l.owner_name + ' — ' : ''}${l.text}`);
      await sendText(ctx, `👋 *Gentle nudge* — these are still open:\n${lines.join('\n')}\n\nReply here, or close with \`!done <id>\` if sorted.`);
      return true;
    }
    case 'recall':
    case 'who': {
      if (!arg) { await sendText(ctx, `Usage: \`!${parsed.cmd} <keyword>\`, e.g. \`!recall projector\`.`); return true; }
      const rows = ctx.store.searchMessages(groupJid, features.escapeLike(arg), 20);
      if (!rows.length) { await sendText(ctx, `No stored messages mention "${arg}". I only search messages since I joined (plus shared history).`); return true; }
      if (parsed.cmd === 'recall') {
        await sendText(ctx, `🔎 *Recall: ${arg}* (${rows.length} message${rows.length === 1 ? '' : 's'})\n` + rows.map(features.formatQuote).join('\n'));
      } else {
        const by = new Map();
        for (const r of rows) {
          const name = features.senderName(r);
          if (!by.has(name)) by.set(name, []);
          by.get(name).push(r);
        }
        const parts = [...by.entries()].map(([name, rs]) =>
          `*${name}* (${rs.length})\n` + rs.map(features.formatQuote).join('\n'));
        await sendText(ctx, `🔎 *Who mentioned ${arg}*\n` + parts.join('\n\n'));
      }
      return true;
    }
    case 'money': {
      const messages = ctx.store.getLastMessages(groupJid, 500);
      const { items, paidTotal, owedTotal } = features.extractMoney(messages);
      if (!items.length) { await sendText(ctx, 'No money amounts found in the last 500 stored messages.'); return true; }
      const lines = items.slice(-20).map((i) =>
        `• [${features.formatDate(i.timestamp)}] ${i.sender} — ₦${i.amount.toLocaleString('en-NG')} (${i.kind}): "${i.text.slice(0, 140)}"`);
      await sendText(ctx,
        `💰 *Money mentions* (last 500 messages, extracted — not accounting, check before relying)\n` +
        lines.join('\n') +
        `\n\nHeuristic totals from explicit wording: paid/sent ₦${paidTotal.toLocaleString('en-NG')} · owed/to-pay ₦${owedTotal.toLocaleString('en-NG')}.`);
      return true;
    }
    case 'deadlines': {
      const messages = ctx.store.getLastMessages(groupJid, 500);
      const items = features.extractDeadlines(messages);
      if (!items.length) { await sendText(ctx, 'No dates/deadlines found in the last 500 stored messages.'); return true; }
      const lines = items.slice(-20).map((i) =>
        `• *${i.when}* — ${i.sender} [${features.formatDate(i.timestamp)}]: "${i.text.slice(0, 140)}"`);
      await sendText(ctx, `⏰ *Deadlines mentioned* (extracted from chat — confirm dates in the original messages)\n` + lines.join('\n'));
      return true;
    }
    case 'poll': {
      const p = features.parsePoll(arg);
      if (p.error) { await sendText(ctx, p.error); return true; }
      try {
        await sock.sendMessage(groupJid, { poll: { name: p.question, values: p.options, selectableCount: 1 } });
      } catch (err) {
        console.error('Poll send failed, text fallback:', err.message);
        const lines = p.options.map((o, i) => `${i + 1}. ${o}`);
        await sendText(ctx, `📊 *Poll: ${p.question}*\n${lines.join('\n')}\n\nReply with the number of your choice.`);
      }
      return true;
    }
    case 'help':
      await sock.sendMessage(groupJid, { text: HELP_TEXT }, msg ? { quoted: msg } : undefined);
      return true;
    default:
      return false; // unknown !command — stay quiet
  }
}

module.exports = {
  parseCommand, parseSummaryArg, handleCommand, runSummary, HELP_TEXT,
};
