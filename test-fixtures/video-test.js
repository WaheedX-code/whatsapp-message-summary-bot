// Video command tests. Pure helpers + mocked yt-dlp/ffmpeg/LLM/TTS.
// No network, no real downloads, no WhatsApp connection.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const video = require('../src/video');

let passed = 0;
const pending = [];
function check(name, fn) {
  try { fn(); passed++; console.log('PASS -', name); }
  catch (e) { console.error('FAIL -', name, ':', e.message); process.exitCode = 1; }
}
function checkAsync(name, fn) {
  pending.push((async () => {
    try { await fn(); passed++; console.log('PASS -', name); }
    catch (e) { console.error('FAIL -', name, ':', e.message); process.exitCode = 1; }
  })());
}

const cfg = video.videoConfig({});

// URL extraction / validation
check('extractUrls trims punctuation', () => {
  assert.deepStrictEqual(
    video.extractUrls('watch (https://youtu.be/abc123), then https://www.tiktok.com/@x/video/1.'),
    ['https://youtu.be/abc123', 'https://www.tiktok.com/@x/video/1']);
});
check('validatePublicUrl accepts public, rejects local/private/creds', () => {
  assert.ok(video.validatePublicUrl('https://www.youtube.com/watch?v=x').url);
  assert.ok(video.validatePublicUrl('https://8.8.8.8/video').url);
  for (const bad of [
    'http://localhost:8080/x', 'http://127.0.0.1/x', 'http://192.168.1.5/x',
    'http://10.0.0.2/x', 'http://172.16.0.9/x', 'http://[::1]/x',
    'http://[fd00::1]/x', 'https://user:pass@example.com/x',
    'ftp://example.com/x', 'https://intranet/x', 'https://2130706433/x',
    'https://printer.local/x', 'not a url',
  ]) assert.ok(video.validatePublicUrl(bad).error, bad);
});
check('parseVideoCommand link, female, quoted link, usage', () => {
  assert.strictEqual(video.parseVideoCommand('download', 'https://youtu.be/a').url, 'https://youtu.be/a');
  const w = video.parseVideoCommand('watch', 'female https://youtu.be/a');
  assert.strictEqual(w.voice, 'en-NG-EzinneNeural');
  const q = video.parseVideoCommand('watch', '', 'check this https://www.instagram.com/reel/xyz/ please');
  assert.strictEqual(q.url, 'https://www.instagram.com/reel/xyz/');
  assert.ok(video.parseVideoCommand('download', '').error.includes('Usage'));
  assert.ok(video.parseVideoCommand('download', 'http://127.0.0.1/x').error);
});

// Locked 5-minute decision
check('decideVideoAction 300s rule', () => {
  assert.strictEqual(video.decideVideoAction('download', 300, cfg).action, 'download');
  assert.strictEqual(video.decideVideoAction('watch', 60, cfg).action, 'download');
  assert.strictEqual(video.decideVideoAction('download', 301, cfg).action, 'refuse-long');
  assert.strictEqual(video.decideVideoAction('watch', 3600, cfg).action, 'summary');
  assert.strictEqual(video.decideVideoAction('watch', 7201, cfg).action, 'too-long');
  assert.strictEqual(video.decideVideoAction('watch', 0, cfg).action, 'unknown-duration');
  assert.strictEqual(video.formatDuration(3661), '1:01:01');
  assert.strictEqual(video.formatDuration(300), '5:00');
});

// Argument builders: no shell, no cookies, caps present
check('yt-dlp args safe', () => {
  const meta = video.ytdlpMetadataArgs('https://youtu.be/a');
  assert.ok(meta.includes('--dump-single-json') && meta.includes('--no-cookies'));
  assert.strictEqual(meta[meta.length - 1], 'https://youtu.be/a');
  assert.strictEqual(meta[meta.length - 2], '--');
  const dl = video.ytdlpDownloadArgs('https://youtu.be/a', '/tmp/v.%(ext)s', cfg);
  assert.ok(dl.join(' ').includes('height<=720'));
  assert.ok(dl.includes('--max-filesize') && dl.includes('--merge-output-format'));
  const au = video.ytdlpAudioArgs('https://youtu.be/a', '/tmp/a.%(ext)s', cfg);
  assert.ok(au.includes('--extract-audio') && au.includes('mp3'));
});
check('ffmpeg compress + summary args', () => {
  const c = video.ffmpegCompressArgs('in.webm', 'out.mp4', 300, cfg);
  assert.ok(c.includes('libx264') && c.includes('+faststart'));
  assert.ok(video.targetVideoKbps(300, 14.5) >= 250);
  const s = video.ffmpegSummaryArgs({ hasBackground: false, durationSeconds: 75, fontFile: '/f.ttf' });
  const joined = s.join(' ');
  assert.ok(joined.includes('720x1280') && joined.includes('subtitles=captions.srt'));
  assert.ok(joined.includes('drawtext') && joined.includes('title.txt'));
  assert.ok(joined.includes('keypoints.txt') && joined.includes('libx264'));
  const s2 = video.ffmpegSummaryArgs({ hasBackground: true, durationSeconds: 75, fontFile: '' });
  assert.ok(s2.join(' ').includes('background.jpg') && s2.join(' ').includes('boxblur'));
});

// Captions + script parsing
check('buildSrt timing covers narration', () => {
  const srt = video.buildSrt('First point here. Second point follows now. Final takeaway for everyone watching today.', 30);
  assert.ok(srt.includes('00:00:00,000 -->'));
  assert.ok(srt.includes('00:00:30,000'));
  assert.strictEqual(video.srtTimestamp(3661.5), '01:01:01,500');
});
check('parseVideoScript strict + tolerant', () => {
  const narration = Array(60).fill('word').join(' ') + '.';
  const ok = video.parseVideoScript('```json\n' + JSON.stringify({
    narration, keyPoints: ['One', 'Two', 'Three', 'Four', 'Five', 'Six'],
    textSummary: 'Short version.',
  }) + '\n```');
  assert.strictEqual(ok.keyPoints.length, 5);
  assert.strictEqual(ok.textSummary, 'Short version.');
  assert.strictEqual(video.parseVideoScript('not json'), null);
  assert.strictEqual(video.parseVideoScript('{"narration":"too short"}'), null);
  const p = video.videoScriptPrompt({ title: 'T', source: 'Youtube', durationSeconds: 900, transcript: 'hello' });
  assert.ok(p.system.includes('150-220 words') && p.user.includes('15:00'));
});
check('js runtime + PO-token args only when configured, YouTube only', () => {
  const potCfg = video.videoConfig({
    YTDLP_JS_RUNTIME: 'deno:/home/ubuntu/.local/bin/deno',
    YTDLP_POT_PROVIDER_URL: 'http://127.0.0.1:4416',
  });
  const meta = video.ytdlpMetadataArgs('https://youtu.be/QGIY1frbVik', potCfg).join(' ');
  assert.ok(meta.includes('--js-runtimes deno:/home/ubuntu/.local/bin/deno'));
  assert.ok(meta.includes('--extractor-args youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416'));
  assert.ok(meta.includes('--no-cookies'));
  const tt = video.ytdlpDownloadArgs('https://www.tiktok.com/@x/video/1', '/tmp/v.%(ext)s', potCfg).join(' ');
  assert.ok(!tt.includes('youtubepot-bgutilhttp'), 'no POT args for non-YouTube');
  assert.ok(tt.includes('--js-runtimes'));
  const plain = video.ytdlpAudioArgs('https://youtu.be/a', '/tmp/a.%(ext)s', cfg).join(' ');
  assert.ok(!plain.includes('--js-runtimes') && !plain.includes('youtubepot'));
  assert.ok(video.isYouTubeUrl('https://music.youtube.com/watch?v=x'));
  assert.ok(!video.isYouTubeUrl('https://notyoutube.com/watch?v=x'));
});
check('friendlyYtdlpError plain messages', () => {
  const bot = video.friendlyYtdlpError("ERROR: [youtube] QGIY1frbVik: Sign in to confirm you're not a bot. Use --cookies");
  assert.ok(bot.includes('blocking the server') && bot.includes('bot check'));
  assert.ok(!/private/i.test(bot), 'bot check must never be called private');
  assert.ok(video.friendlyYtdlpError('ERROR: Private video').includes('private'));
  assert.ok(video.friendlyYtdlpError('ERROR: Unsupported URL').includes('do not know'));
  assert.ok(video.friendlyYtdlpError('ERROR: DRM protected').includes('DRM'));
});
check('owner env + jid normalisation', () => {
  assert.strictEqual(video.ownerJidFromEnv({ OWNER_NUMBER: '+234 801 234 5678' }), '2348012345678@s.whatsapp.net');
  assert.strictEqual(video.normalizeJid('2348012345678:3@s.whatsapp.net'), '2348012345678@s.whatsapp.net');
  const c = video.videoConfig({ OWNER_JID: '2348012345678@s.whatsapp.net' });
  assert.ok(video.isOwner('2348012345678:9@s.whatsapp.net', c));
  assert.ok(!video.isOwner('2349999999999@s.whatsapp.net', c));
});

// Queue: one at a time, owner priority, cooldown
checkAsync('queue order, owner jumps waiting, cooldown', async () => {
  let t = 1000000;
  const q = video.createVideoQueue({ maxQueue: 5, cooldownSeconds: 120, now: () => t });
  const order = [];
  let release;
  const blocker = new Promise((r) => { release = r; });
  const a = q.enqueue({ senderJid: '1@s.whatsapp.net', run: async () => { await blocker; order.push('a'); } });
  const b = q.enqueue({ senderJid: '2@s.whatsapp.net', run: async () => { order.push('b'); } });
  const owner = q.enqueue({ senderJid: '3@s.whatsapp.net', owner: true, run: async () => { order.push('owner'); } });
  assert.ok(a.accepted && b.accepted && owner.accepted);
  const again = q.enqueue({ senderJid: '2@s.whatsapp.net', run: async () => {} });
  assert.strictEqual(again.accepted, false);
  assert.strictEqual(again.reason, 'cooldown');
  t += 121000;
  const later = q.enqueue({ senderJid: '2@s.whatsapp.net', run: async () => { order.push('later'); } });
  assert.ok(later.accepted);
  release();
  await Promise.all([a.done, b.done, owner.done, later.done]);
  assert.deepStrictEqual(order, ['a', 'owner', 'b', 'later']);
});

// Full mocked service flows
function mockService({ duration, title = 'Test Video' }) {
  const sent = { texts: [], videos: [] };
  const calls = [];
  const execFileImpl = async (cmd, args, opts) => {
    calls.push({ cmd, args });
    const joined = args.join(' ');
    if (joined.includes('--dump-single-json')) {
      return { stdout: JSON.stringify({
        title, duration, uploader: 'Creator', extractor_key: 'Youtube',
        thumbnail: '', webpage_url: 'https://youtu.be/test', availability: 'public',
      }), stderr: '' };
    }
    if (cmd === 'ffprobe') return { stdout: '72.5\n', stderr: '' };
    // yt-dlp download/audio: write the output file the template names.
    const oIdx = args.indexOf('-o');
    if (oIdx >= 0) {
      const file = args[oIdx + 1].replace('%(ext)s', joined.includes('--extract-audio') ? 'mp3' : 'mp4');
      fs.writeFileSync(file, Buffer.alloc(2048, 1));
      return { stdout: '', stderr: '' };
    }
    // ffmpeg summary build writes summary.mp4 in cwd.
    if (joined.includes('summary.mp4')) {
      fs.writeFileSync(path.join(opts.cwd, 'summary.mp4'), Buffer.alloc(4096, 2));
      return { stdout: '', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  const service = video.createVideoService({
    env: { VIDEO_COOLDOWN_SECONDS: '1' },
    execFileImpl,
    dnsCheck: async () => 'ok',
    fetchImpl: async () => ({ ok: false }),
    callLlm: async () => JSON.stringify({
      narration: ('This video explains the main idea clearly with examples and a strong finish. ').repeat(12),
      keyPoints: ['Main idea', 'Key example', 'Takeaway'],
      textSummary: 'A clear explanation of the main idea.',
    }),
    transcribe: async () => ('spoken words about the topic with useful detail and examples ').repeat(30),
    generateNarration: async () => Buffer.alloc(1024, 3),
  });
  const ctx = {
    senderJid: '2348011111111@s.whatsapp.net', senderName: 'Tester',
    config: { apiKey: 'test', baseUrl: 'https://example.invalid/v1', model: 'test' },
    sendText: async (t) => { sent.texts.push(t); },
    sendVideo: async (buf, caption) => { sent.videos.push({ size: buf.length, caption }); },
  };
  return { service, ctx, sent, calls };
}
async function waitFor(fn, ms = 5000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

checkAsync('mock !download short sends original', async () => {
  const { service, ctx, sent } = mockService({ duration: 240 });
  await service.handle(ctx, 'download', 'https://youtu.be/test', '');
  assert.ok(await waitFor(() => sent.videos.length === 1), sent.texts.join(' | '));
  assert.ok(sent.videos[0].caption.includes('Test Video'));
  assert.ok(sent.videos[0].caption.includes('4:00'));
});
checkAsync('mock !download long refuses, suggests !watch', async () => {
  const { service, ctx, sent } = mockService({ duration: 900 });
  await service.handle(ctx, 'download', 'https://youtu.be/test', '');
  assert.ok(await waitFor(() => sent.texts.some((t) => t.includes('!watch'))));
  assert.strictEqual(sent.videos.length, 0);
});
checkAsync('mock !watch long builds summary video', async () => {
  const { service, ctx, sent, calls } = mockService({ duration: 900 });
  await service.handle(ctx, 'watch', 'https://youtu.be/test', '');
  assert.ok(await waitFor(() => sent.videos.length === 1), sent.texts.join(' | '));
  assert.ok(sent.videos[0].caption.includes('Summary: Test Video'));
  assert.ok(sent.videos[0].caption.includes('Original (15:00)'));
  assert.ok(calls.some((c) => c.args.join(' ').includes('--extract-audio')));
  assert.ok(calls.some((c) => c.args.join(' ').includes('subtitles=captions.srt')));
});
checkAsync('mock !watch short downloads original via quoted link', async () => {
  const { service, ctx, sent } = mockService({ duration: 120 });
  await service.handle(ctx, 'watch', '', 'see https://youtu.be/test');
  assert.ok(await waitFor(() => sent.videos.length === 1), sent.texts.join(' | '));
  assert.ok(!sent.videos[0].caption.includes('Summary:'));
});
checkAsync('mock private DNS target refused before yt-dlp', async () => {
  const { service, ctx, sent, calls } = mockService({ duration: 60 });
  // Rebuild with a private DNS answer.
  const svc = video.createVideoService({
    env: {}, execFileImpl: async (...a) => { calls.push(a); return { stdout: '{}', stderr: '' }; },
    dnsCheck: async () => 'private',
    callLlm: async () => '', transcribe: async () => '', generateNarration: async () => Buffer.alloc(1),
  });
  await svc.handle(ctx, 'download', 'https://example.com/video', '');
  assert.ok(await waitFor(() => sent.texts.some((t) => t.includes('private address'))));
  assert.strictEqual(calls.length, 0);
  void service;
});

Promise.all(pending).then(() => {
  console.log(`\nVIDEO TESTS: ${passed} passed`);
  if (process.exitCode) console.error('Some video tests FAILED');
});
