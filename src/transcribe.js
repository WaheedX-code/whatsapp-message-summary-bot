// Voice-note transcription: download WhatsApp audio, send it to an
// OpenAI-compatible /audio/transcriptions endpoint (Groq Whisper by
// default, reusing the summary LLM key/base URL), store the transcript
// as a normal message row so summaries/recall/forme/loops include it.
//
// Privacy: the audio itself is sent to the transcription provider
// (Groq by default) and the resulting transcript text is stored in the
// same local SQLite database as typed messages. Set
// TRANSCRIBE_ENABLED=0 to turn the whole thing off.
//
// Transcriptions run one at a time through a queue so a burst of voice
// notes cannot blow the free-tier rate limit, and text message handling
// never blocks waiting for audio.

const features = require('./features');

function envNumber(env, name, fallback) {
  const n = Number(String(env[name] || '').trim());
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
function transcribeEnabled(env = process.env) {
  const v = String(env.TRANSCRIBE_ENABLED || '').trim();
  return !/^(0|false|no|off)$/i.test(v);
}

// One transcription API call. fetchImpl is injectable for tests.
async function transcribeAudio(buffer, { config, env = process.env, fetchImpl = fetch, mimetype, filename } = {}) {
  const base = String(config.baseUrl || '').replace(/\/$/, '');
  const model = String(env.TRANSCRIBE_MODEL || '').trim() || 'whisper-large-v3-turbo';
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimetype || 'audio/ogg' }), filename || 'audio.ogg');
  form.append('model', model);
  form.append('response_format', 'json');
  const language = String(env.TRANSCRIBE_LANGUAGE || '').trim();
  if (language) form.append('language', language);

  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetchImpl(base + '/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.apiKey}` },
      body: form,
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      return String(data.text || '').trim();
    }
    if (res.status === 429 && attempt < 2) {
      await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
      continue;
    }
    const body = res.text ? await res.text().catch(() => '') : '';
    throw new Error(`Transcription failed (${res.status}): ${String(body).slice(0, 200)}`);
  }
  throw new Error('Transcription failed: rate limited after retries');
}

// Sequential queue. enqueue(job) returns a promise for that job's
// result; jobs run strictly one at a time in arrival order.
function createTranscriptionQueue({ config, store, download, env = process.env, fetchImpl } = {}) {
  let chain = Promise.resolve();
  let pending = 0;

  async function processJob(job) {
    const { msg, groupJid, senderJid, senderName, timestamp, mentionedJids,
      quotedSenderName, quotedText } = job;
    const inner = features.getInnerMessage(msg && msg.message);
    const audio = features.getAudioMessage(inner);
    if (!audio) return { stored: false, reason: 'not audio' };

    const maxMb = envNumber(env, 'TRANSCRIBE_MAX_MB', 25);
    const maxSeconds = envNumber(env, 'TRANSCRIBE_MAX_SECONDS', 600);
    const guard = features.transcribeGuardDecision(audio, { maxMb, maxSeconds });
    if (!guard.ok) {
      console.log(`Skipping voice-note transcription: ${guard.reason}.`);
      return { stored: false, reason: guard.reason };
    }

    const buffer = await download(msg);
    if (!buffer || !buffer.length) throw new Error('downloaded audio was empty');
    if (buffer.length > maxMb * 1024 * 1024) {
      const reason = `downloaded audio is ${(buffer.length / 1048576).toFixed(1)}MB, over the ${maxMb}MB transcription limit`;
      console.log(`Skipping voice-note transcription: ${reason}.`);
      return { stored: false, reason };
    }

    const transcript = await transcribeAudio(buffer, {
      config, env, fetchImpl, mimetype: audio.mimetype,
    });
    if (!transcript) {
      // Silence / unintelligible: store nothing misleading.
      console.log('Voice-note transcription returned no text; nothing stored.');
      return { stored: false, reason: 'empty transcript' };
    }

    const text = features.formatTranscriptText(transcript, audio.caption);
    const stored = store.addMessage({
      id: msg.key.id,
      groupJid,
      senderJid,
      senderName,
      timestamp,
      text,
      mentionedJids: mentionedJids || [],
      quotedSenderName: quotedSenderName || '',
      quotedText: quotedText || '',
      mediaType: audio.ptt ? 'voice note' : 'audio',
    });
    return { stored, text };
  }

  return {
    enqueue(job) {
      pending += 1;
      const run = chain.then(async () => {
        try { return await processJob(job); }
        catch (err) {
          // Never spam the group about transcription failures.
          console.error('Voice-note transcription failed:', err.message);
          return { stored: false, reason: err.message };
        } finally { pending -= 1; }
      });
      // Keep the chain alive whatever happens to this job.
      chain = run.then(() => {}, () => {});
      return run;
    },
    get pending() { return pending; },
  };
}

module.exports = { transcribeAudio, createTranscriptionQueue, transcribeEnabled };
