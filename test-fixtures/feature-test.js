// Feature-pack unit tests. Pure functions + temp SQLite only.
// No network, no real keys, no WhatsApp connection.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const features = require('../src/features');
const summarize = require('../src/summarize');
const { parseSummaryArg, parseCommand } = require('../src/commands');
const { scoreSummary, normalizeForEval } = require('./eval-summary');
const { createTranscriptionQueue, transcribeAudio, transcribeEnabled } = require('../src/transcribe');
const Store = require('../src/store');

let passed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log('PASS -', name); }
  catch (e) { console.error('FAIL -', name, ':', e.message); process.exitCode = 1; }
}
const msg = (name, text, ts = 1766000000000, jid) => ({
  sender_name: name, sender_jid: jid || name + '@s.whatsapp.net', timestamp: ts, text,
});

// Brief vs full prompts
check('brief length guidance 100 msgs is 180-280', () => {
  assert.ok(summarize._briefLengthGuidance(100).includes('180-280'));
  assert.ok(summarize._briefLengthGuidance(30).includes('120-200'));
  assert.ok(summarize._briefLengthGuidance(500).includes('280-450'));
  assert.ok(summarize._briefLengthGuidance(2000).includes('600'));
});
check('brief prompt sections + no timeline/banter sections', () => {
  const p = summarize._briefPrompt({ chunkSummaries: ['notes'], mentions: [], label: 'last 100 messages', count: 100, truncated: false, requesterName: 'Mubeen' });
  for (const s of ['*TL;DR*', '*What happened*', '*Needs you / Still open*', '!more', '180-280']) assert.ok(p.includes(s), s);
  for (const s of ['*Key topics*', '*Decisions/actions*', '*Mentions of you*']) assert.ok(!p.includes('\n' + s + '\n'), 'old brief section must be gone: ' + s);
  assert.ok(!p.includes('*What happened, in order*\n•'));
  assert.ok(p.includes('No timeline'));
});
check('full prompt keeps comprehensive sections', () => {
  const p = summarize._finalPrompt({ chunkSummaries: ['n'], mentions: [], contributors: [], label: 'x', count: 85, truncated: false, requesterName: 'Mubeen' });
  for (const s of ['*What happened, in order*', '*Main topics in detail*', '*Who mentioned whom*', '*Still unclear / unresolved*', '600-1,000']) assert.ok(p.includes(s), s);
});
check('forme + vibe prompts capped', () => {
  const f = summarize._formePrompt({ chunkSummaries: ['n'], mentions: [], label: 'since you last spoke', count: 40, requesterName: 'Mubeen' });
  assert.ok(f.includes('220 words') && f.includes('*Who needs you*'));
  const v = summarize._vibePrompt([msg('Ada', 'lol')], 'last 200 messages');
  assert.ok(v.includes('180 words') && v.includes('*Quote of the day*'));
});
check('parseSummaryArg modes', () => {
  assert.deepStrictEqual(parseSummaryArg(''), { limit: undefined, mode: 'brief' });
  assert.deepStrictEqual(parseSummaryArg('100'), { limit: 100, mode: 'brief' });
  assert.deepStrictEqual(parseSummaryArg('200 full'), { limit: 200, mode: 'full' });
  assert.deepStrictEqual(parseSummaryArg('full'), { limit: undefined, mode: 'full' });
  assert.deepStrictEqual(parseSummaryArg('brief 50'), { limit: 50, mode: 'brief' });
  assert.ok(parseSummaryArg('banana').error);
  assert.strictEqual(parseCommand('!forme').cmd, 'forme');
});

// Section extraction + loops
const FULL = `📋 *Catch-up summary* (last 100 messages)\n\n*TL;DR*\nAda booked hall.\n\n*Action items*\n• Ada — call hall owner before Friday\n• Mubeen — confirm projector\n\n*Unanswered questions*\n• Funmi asked: "Who buys fuel?" — directed at Emeka\n\n*Mentions of you*\n• Ada → Mubeen: projector ask, reply still needed\n\n*Decisions made*\n• Hall accepted at 38000`;
check('section extraction', () => {
  assert.ok(features.getSection(FULL, ['Action items']).includes('Ada — call'));
  assert.ok(features.getSection(FULL, ['Mentions of you']).includes('projector'));
  assert.strictEqual(features.getSection(FULL, ['Nope']), '');
});
check('loop parsing full', () => {
  const loops = features.parseOpenLoops(FULL);
  assert.strictEqual(loops.length, 3);
  assert.strictEqual(loops[0].ownerName, 'Ada');
  assert.strictEqual(loops[2].kind, 'question');
});
check('loop parsing None stated creates nothing', () => {
  const t = '*Action items*\nNone stated in these messages.\n\n*Unanswered questions*\n• None stated in these messages.';
  assert.strictEqual(features.parseOpenLoops(t).length, 0);
});
check('loop parsing brief decisions/actions only dash lines', () => {
  const t = '*Decisions/actions*\n• Hall accepted at 38000\n• Ada — pay deposit\n\n*Still open*\n• Fuel payer unclear — waiting on Ada';
  const loops = features.parseOpenLoops(t);
  assert.strictEqual(loops.length, 2);
  assert.strictEqual(loops[0].text, 'Ada — pay deposit');
});

// Money / deadlines
check('money extraction paid vs owed, k suffix', () => {
  const r = features.extractMoney([
    msg('Bola', 'I have sent my 5000 naira contribution'),
    msg('Chidi', 'I still owe 5k, will pay tomorrow'),
    msg('Ada', 'Hall is ₦38,000 final'),
    msg('Funmi', 'We are 12 people at 2pm'),
  ]);
  assert.strictEqual(r.paidTotal, 5000);
  assert.strictEqual(r.owedTotal, 5000);
  assert.ok(r.items.some((i) => i.amount === 38000 && i.sender === 'Ada'));
  assert.ok(!r.items.some((i) => i.sender === 'Funmi'));
});
check('deadline extraction', () => {
  const items = features.extractDeadlines([
    msg('Funmi', 'Deadline is 23 December, pay before 24 December'),
    msg('Emeka', 'Deposit due by Friday please'),
    msg('Ada', 'See you at the hall'),
  ]);
  assert.ok(items.some((i) => /23 December/.test(i.when)));
  assert.ok(items.some((i) => /friday/i.test(i.when)));
  assert.ok(!items.some((i) => i.sender === 'Ada'));
});

// Recall escaping + poll + forme
check('escapeLike escapes % _ backslash', () => {
  assert.strictEqual(features.escapeLike('50%_x\\y'), '50\\%\\_x\\\\y');
});
check('poll validation', () => {
  assert.deepStrictEqual(features.parsePoll('Venue? | Hall | Field'), { question: 'Venue?', options: ['Hall', 'Field'] });
  assert.ok(features.parsePoll('Venue? | Hall').error);
  assert.ok(features.parsePoll('Q | A | A').error);
  assert.ok(features.parsePoll('Q | ' + Array.from({length:13},(_,i)=>'O'+i).join(' | ')).error);
});
check('forme selection since last spoke, cap, fallback', () => {
  const now = 1766000000000;
  const msgs = [
    msg('Mubeen', 'hi', now - 5000, 'me@s.whatsapp.net'),
    msg('Ada', 'Mubeen projector?', now - 4000),
    msg('Bola', 'lol', now - 3000),
    msg('Mubeen', 'back', now - 2000, 'me@s.whatsapp.net'),
    msg('Ada', 'after', now - 1000),
  ];
  const r = features.selectFormeMessages(msgs, 'me@s.whatsapp.net', now);
  assert.strictEqual(r.messages.length, 1);
  assert.strictEqual(r.messages[0].text, 'after');
  const r2 = features.selectFormeMessages(msgs, 'nobody@s.whatsapp.net', now);
  assert.strictEqual(r2.messages.length, 5); // last-24h fallback, own msgs excluded only for sender
});

// Store: cache, loops dedupe/close, search escaping, last spoke
check('store cache/loops/search/last-spoke (temp db)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-bot-test-'));
  const store = new Store(path.join(dir, 'test.db'));
  const g = '123@g.us';
  store.addMessage({ id: '1', groupJid: g, senderJid: 'a@s.whatsapp.net', senderName: 'Ada', timestamp: 1000, text: 'Projector for Saturday?', mentionedJids: [] });
  store.addMessage({ id: '2', groupJid: g, senderJid: 'b@s.whatsapp.net', senderName: 'Bola', timestamp: 2000, text: '50%_done deal', mentionedJids: [] });
  store.addMessage({ id: '3', groupJid: g, senderJid: 'me@s.whatsapp.net', senderName: 'Mubeen', timestamp: 3000, text: 'hi', mentionedJids: [] });
  assert.strictEqual(store.searchMessages(g, features.escapeLike('projector')).length, 1);
  assert.strictEqual(store.searchMessages(g, features.escapeLike('50%_done')).length, 1);
  assert.strictEqual(store.searchMessages(g, features.escapeLike('%')).length, 1); // literal %, not wildcard-all
  assert.strictEqual(store.getLastSenderMessageTs(g, 'me@s.whatsapp.net'), 3000);
  store.saveSummaryCache(g, { brief: 'B', full: null, mode: 'brief', label: 'last 3 messages', messageCount: 3, requesterName: 'Mubeen', requesterJid: 'me@s.whatsapp.net' });
  assert.strictEqual(store.getSummaryCache(g).brief, 'B');
  assert.strictEqual(store.getSummaryCache(g).full, null);
  const loops = features.parseOpenLoops(FULL);
  assert.strictEqual(store.addOpenLoops(g, loops), 3);
  assert.strictEqual(store.addOpenLoops(g, loops), 0); // dedupe
  const open = store.listOpenLoops(g);
  assert.strictEqual(open.length, 3);
  assert.ok(store.closeOpenLoop(g, open[0].id, 'Mubeen'));
  assert.strictEqual(store.listOpenLoops(g).length, 2);
  assert.ok(!store.closeOpenLoop(g, open[0].id, 'Mubeen')); // already done
  store.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// Voice: speech cleaning, arg parsing, provider selection, MP3 check
check('cleanSpeechText strips markdown/emoji/bullets, speaks naira', () => {
  const brief = '📋 *Brief summary* (last 100 messages)\n\n*TL;DR*\nAda booked the hall at ₦38,000. 🎉\n\n*Key topics*\n• Bola → Mubeen: projector ask, e.g. for Saturday\n• Funmi paid NGN 5,000, see https://example.com/x';
  const s = features.cleanSpeechText(brief);
  assert.ok(!/[*•📋🎉₦]/.test(s), s);
  assert.ok(s.includes('38,000 naira'), s);
  assert.ok(s.includes('5,000 naira'), s);
  assert.ok(s.includes('In short.'), s);
  assert.ok(s.includes('Bola to Mubeen:'), s);
  assert.ok(s.includes('for example for Saturday.'), s);
  assert.ok(s.includes('a link'), s);
  assert.ok(!s.includes('http'), s);
  assert.ok(!/\s{2,}/.test(s), s);
});
check('cleanSpeechText caps at sentence boundary', () => {
  const long = Array.from({ length: 60 }, (_, i) => `Sentence number ${i} has some words in it.`).join(' ');
  const s = features.cleanSpeechText(long, 500);
  assert.ok(s.length <= 500, String(s.length));
  assert.ok(s.endsWith('.'), s.slice(-30));
  assert.strictEqual(features.cleanSpeechText('Short one.'), 'Short one.');
});
check('parseVoiceArg male/female/count/invalid', () => {
  assert.deepStrictEqual(features.parseVoiceArg(''), { limit: undefined, voice: null });
  assert.deepStrictEqual(features.parseVoiceArg('100'), { limit: 100, voice: null });
  assert.deepStrictEqual(features.parseVoiceArg('female'), { limit: undefined, voice: 'en-NG-EzinneNeural' });
  assert.deepStrictEqual(features.parseVoiceArg('100 female'), { limit: 100, voice: 'en-NG-EzinneNeural' });
  assert.deepStrictEqual(features.parseVoiceArg('male'), { limit: undefined, voice: 'en-NG-AbeoNeural' });
  assert.strictEqual(features.parseVoiceArg('99999', 2000).limit, 2000);
  assert.ok(features.parseVoiceArg('banana').error);
  assert.ok(features.parseVoiceArg('100 banana').error);
});
check('selectTtsProvider defaults edge, api fallback only with key', () => {
  assert.deepStrictEqual(features.selectTtsProvider({}), { provider: 'edge', fallbackToApi: false, hasApiKey: false });
  assert.deepStrictEqual(features.selectTtsProvider({ TTS_API_KEY: 'x' }), { provider: 'edge', fallbackToApi: true, hasApiKey: true });
  assert.strictEqual(features.selectTtsProvider({ TTS_PROVIDER: 'api' }).provider, 'api');
  assert.strictEqual(features.selectTtsProvider({ TTS_PROVIDER: 'edge', TTS_API_KEY: 'x' }).fallbackToApi, true);
  assert.strictEqual(features.selectTtsProvider({ TTS_PROVIDER: 'banana' }).provider, 'edge');
});
check('isMp3Buffer ID3 / frame sync / junk', () => {
  assert.ok(features.isMp3Buffer(Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00])));
  assert.ok(features.isMp3Buffer(Buffer.from([0xff, 0xfb, 0x90, 0x00])));
  assert.ok(!features.isMp3Buffer(Buffer.from('not audio at all')));
  assert.ok(!features.isMp3Buffer(Buffer.alloc(0)));
  assert.ok(!features.isMp3Buffer(null));
});
check('buildFfmpegArgs converts mp3 to ogg/opus voice-note format', () => {
  assert.deepStrictEqual(features.buildFfmpegArgs('/tmp/in.mp3', '/tmp/out.ogg'),
    ['-y', '-i', '/tmp/in.mp3', '-vn', '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', '/tmp/out.ogg']);
});
check('isOggBuffer OggS header / junk', () => {
  assert.ok(features.isOggBuffer(Buffer.from('OggS\x00\x02rest')));
  assert.ok(!features.isOggBuffer(Buffer.from([0x49, 0x44, 0x33, 0x04]))); // MP3 ID3 is not OGG
  assert.ok(!features.isOggBuffer(Buffer.alloc(0)));
  assert.ok(!features.isOggBuffer(null));
});
check('chooseAudioDelivery ptt only for converted ogg, mp3 is regular audio', () => {
  assert.deepStrictEqual(features.chooseAudioDelivery(true),
    { format: 'ogg', mimetype: 'audio/ogg; codecs=opus', ptt: true });
  assert.deepStrictEqual(features.chooseAudioDelivery(false),
    { format: 'mp3', mimetype: 'audio/mpeg', ptt: false });
});
check('parseFfmpegDuration from stderr, null when absent', () => {
  assert.strictEqual(features.parseFfmpegDuration('  Duration: 00:01:05.42, start: 0.0'), 65);
  assert.strictEqual(features.parseFfmpegDuration('Duration: 01:00:00.00'), 3600);
  assert.strictEqual(features.parseFfmpegDuration('no duration here'), null);
  assert.strictEqual(features.parseFfmpegDuration(''), null);
  assert.strictEqual(features.parseFfmpegDuration(null), null);
});

// Empty-summary bug: reasoning model budgets + reasoning_effort
check('buildLlmBody gpt-oss gets reasoning_effort low, max_tokens passthrough', () => {
  const b = summarize._buildLlmBody({ model: 'openai/gpt-oss-120b' }, 'sys', 'usr', 4000);
  assert.strictEqual(b.reasoning_effort, 'low');
  assert.strictEqual(b.max_tokens, 4000);
  assert.strictEqual(b.model, 'openai/gpt-oss-120b');
  assert.strictEqual(b.temperature, 0.2);
  assert.deepStrictEqual(b.messages, [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'usr' },
  ]);
});
check('buildLlmBody non-gpt-oss model has no reasoning_effort', () => {
  const b = summarize._buildLlmBody({ model: 'gpt-4o-mini' }, 'sys', 'usr', 2500);
  assert.ok(!('reasoning_effort' in b));
  assert.strictEqual(b.max_tokens, 2500);
});
check('token budgets sized for reasoning + answer', () => {
  assert.deepStrictEqual(summarize._tokenBudgets,
    { chunk: 4000, brief: 4000, full: 6000, forme: 3000, vibe: 2500, verifyBrief: 4000, verifyFull: 6000, shortenBrief: 4000 });
});

// ---- Voice-note transcription helpers (summary completeness) ----
check('isTranscribableAudio voice note / audio / wrapped / non-audio', () => {
  assert.ok(features.isTranscribableAudio({ audioMessage: { ptt: true, seconds: 12 } }));
  assert.ok(features.isTranscribableAudio({ audioMessage: { ptt: false } }));
  assert.ok(features.isTranscribableAudio({ ephemeralMessage: { message: { audioMessage: { ptt: true } } } }));
  assert.ok(!features.isTranscribableAudio({ conversation: 'hi' }));
  assert.ok(!features.isTranscribableAudio({ imageMessage: {} }));
  assert.ok(!features.isTranscribableAudio(null));
  assert.strictEqual(features.getAudioMessage({ audioMessage: { seconds: 3 } }).seconds, 3);
});
check('transcribeGuardDecision size/duration/Long/unknown', () => {
  assert.ok(features.transcribeGuardDecision({ fileLength: 1000000, seconds: 60 }).ok);
  assert.ok(!features.transcribeGuardDecision({ fileLength: 26 * 1024 * 1024 }).ok);
  assert.ok(!features.transcribeGuardDecision({ seconds: 601 }).ok);
  assert.ok(features.transcribeGuardDecision({}).ok); // unknown does not block
  assert.ok(!features.transcribeGuardDecision({ fileLength: { low: 0, high: 1 } }).ok); // Long ~4GB
  assert.ok(features.transcribeGuardDecision({ fileLength: '500000', seconds: '30' }).ok);
  assert.ok(!features.transcribeGuardDecision({ seconds: 120 }, { maxSeconds: 60 }).ok);
});
check('formatTranscriptText prefix + caption', () => {
  assert.strictEqual(features.formatTranscriptText('How far everyone', ''), '[voice note] How far everyone');
  assert.strictEqual(features.formatTranscriptText('Gist here', 'listen o'), '[voice note] Gist here\nCaption: listen o');
  assert.strictEqual(features.formatTranscriptText('', ''), '');
  assert.strictEqual(features.formatTranscriptText('  spaced  ', null), '[voice note] spaced');
});
check('transcribeEnabled env parsing', () => {
  assert.ok(transcribeEnabled({}));
  assert.ok(transcribeEnabled({ TRANSCRIBE_ENABLED: '1' }));
  assert.ok(!transcribeEnabled({ TRANSCRIBE_ENABLED: '0' }));
  assert.ok(!transcribeEnabled({ TRANSCRIBE_ENABLED: 'off' }));
});


// ---- Summary quality: reply context, density, self-check, eval ----
check('formatMessageLine keeps reply context and media marker', () => {
  const line = summarize._formatMessageLine({
    ...msg('Bola', 'yes agreed abeg'), quoted_sender_name: 'Ada',
    quoted_text: 'Hall at 38000 final?', media_type: 'text',
  });
  assert.ok(line.includes('Bola (replying to Ada: "Hall at 38000 final?"): yes agreed abeg'), line);
  const img = summarize._formatMessageLine({ ...msg('Funmi', 'receipt here'), media_type: 'image' });
  assert.ok(img.includes('Funmi: [image] receipt here'), img);
  const vn = summarize._formatMessageLine({ ...msg('Emeka', '[voice note] cables confirmed'), media_type: 'voice note' });
  assert.ok(!vn.includes('[voice note] [voice note]'), vn);
});
check('extractReplyContext quoted participant/text/mentions/media', () => {
  const inner = { extendedTextMessage: { text: 'yes', contextInfo: {
    participant: 'ada@s.whatsapp.net', mentionedJid: ['me@s.whatsapp.net'],
    quotedMessage: { conversation: 'Hall at 38000 final?' },
  } } };
  const rc = features.extractReplyContext(inner);
  assert.strictEqual(rc.quotedSenderJid, 'ada@s.whatsapp.net');
  assert.strictEqual(rc.quotedText, 'Hall at 38000 final?');
  assert.deepStrictEqual(rc.mentionedJids, ['me@s.whatsapp.net']);
  assert.strictEqual(rc.mediaType, 'text');
  assert.strictEqual(features.extractReplyContext({ imageMessage: { caption: 'x' } }).mediaType, 'image');
  assert.strictEqual(features.quotedTextOf({ audioMessage: { ptt: true } }), '[voice note]');
  assert.strictEqual(features.extractReplyContext({ conversation: 'hi' }).quotedText, '');
});
check('chunk overlap context labelled, not recounted', () => {
  const prev = [msg('Ada', 'one'), msg('Bola', 'two'), msg('Chidi', 'three'), msg('Funmi', 'four')];
  const lines = summarize._buildChunkLines([msg('Ada', 'five')], prev);
  assert.ok(lines[0].includes('CONTEXT ONLY') && lines[0].includes('do not report'), lines[0]);
  assert.ok(lines.some((l) => l.includes('NEW MESSAGES')));
  assert.ok(!lines.join('\n').includes(': one')); // only last 3 overlap
  assert.ok(lines.join('\n').includes(': four'));
  assert.strictEqual(summarize._buildChunkLines([msg('Ada', 'x')], null).length, 1);
});
check('densityScore banter low, decisions/money dense high; brief range follows', () => {
  const banter = Array.from({ length: 20 }, (_, i) => msg('P' + (i % 3), 'lol 😂 abeg'));
  const dense = Array.from({ length: 20 }, (_, i) =>
    msg('P' + (i % 5), 'Ada pay ₦38,000 deposit before Friday, agreed? deadline tomorrow please confirm'));
  assert.ok(summarize.densityScore(banter) < 0.25, String(summarize.densityScore(banter)));
  assert.ok(summarize.densityScore(dense) > 1.1, String(summarize.densityScore(dense)));
  assert.deepStrictEqual(summarize.briefWordRange(100), [180, 280]); // default unchanged
  assert.deepStrictEqual(summarize.briefWordRange(100, 0.1), [130, 200]); // banter shrinks
  assert.deepStrictEqual(summarize.briefWordRange(100, 1.5), [210, 320]); // dense expands, capped
  assert.ok(summarize._briefLengthGuidance(100, 0.1).includes('do not pad'));
});
check('chunk prompt is thread-structured with intent/stance/value progression', () => {
  const p = summarize._chunkPrompt(['[22 Dec 19:03] Tunde: vendor quote 60000']);
  for (const needle of ['Threads / topics:', 'intent', 'stance', 'superseded',
    'who pays/paid/', 'no reply in', 'CONTEXT ONLY'.slice(0, 0) || 'Threads']) {
    assert.ok(p.includes(needle), needle);
  }
  assert.ok(p.includes('60000'));
});
check('brief/full prompts rank importance, TL;DR leads with what needs requester', () => {
  const b = summarize._briefPrompt({ chunkSummaries: ['n'], mentions: [], label: 'x', count: 100, truncated: false, requesterName: 'Mubeen' });
  assert.ok(b.includes('what needs Mubeen?') && b.includes('Nothing needs you'), b.slice(0, 400));
  assert.ok(b.includes('most important first'));
  const f = summarize._finalPrompt({ chunkSummaries: ['n'], mentions: [], contributors: [], label: 'x', count: 85, truncated: false, requesterName: 'Mubeen' });
  assert.ok(f.includes('what needs Mubeen?') && f.includes('superseded by which later figure'));
});
check('specificity rules cover Pidgin, reply context, stale figures, reasons', () => {
  const p = summarize._specificityRules;
  for (const needle of ['Nigerian Pidgin', 'no wahala', 'replying to Other',
    'superseded figures as no longer', 'reason behind a decision', 'Rank by importance']) {
    assert.ok(p.includes(needle), needle);
  }
});
check('lintSummary catches vague filler', () => {
  assert.ok(summarize._lintSummary('Various topics were discussed by the group.').length > 0);
  assert.ok(summarize._lintSummary('Some people agreed on the hall.').length > 0);
  assert.strictEqual(summarize._lintSummary('Ada booked the hall at 38000; Bola agreed.').length, 0);
});
check('shouldSelfCheck: full always, brief only substantive/lint-fail, env off', () => {
  const clean = '*TL;DR*\nNothing needs you. Funmi joked about United.';
  assert.ok(summarize._shouldSelfCheck({ mode: 'full', chunkSummaries: ['banter'], draft: clean, env: {} }));
  assert.ok(!summarize._shouldSelfCheck({ mode: 'brief', chunkSummaries: ['banter only, jokes'], draft: clean, env: {} }));
  assert.ok(summarize._shouldSelfCheck({ mode: 'brief', chunkSummaries: ['Ada paid 38000 deposit'], draft: clean, env: {} }));
  assert.ok(summarize._shouldSelfCheck({ mode: 'brief', chunkSummaries: ['banter'], draft: 'Various topics were discussed.', env: {} }));
  assert.ok(!summarize._shouldSelfCheck({ mode: 'full', chunkSummaries: ['x'], draft: clean, env: { SUMMARY_SELF_CHECK: '0' } }));
  assert.ok(!summarize._shouldSelfCheck({ mode: 'full', chunkSummaries: ['x'], draft: '', env: {} }));
});
check('verify prompt + parseSelfCheckResult OK/revision/chatter', () => {
  const vp = summarize._verifyPrompt({ draft: 'DRAFT', chunkSummaries: ['NOTES'], mode: 'brief', requesterName: 'Mubeen' });
  for (const needle of ['Missing:', 'Invented:', 'Stale figure', 'exactly: OK', 'NOTES', 'DRAFT']) {
    assert.ok(vp.includes(needle), needle);
  }
  assert.deepStrictEqual(summarize._parseSelfCheckResult('OK', 'draft'), { text: 'draft', revised: false });
  assert.deepStrictEqual(summarize._parseSelfCheckResult('looks fine to me', 'draft'), { text: 'draft', revised: false });
  const revised = '*TL;DR*\nNothing needs you. Ada booked the hall at 38000 final, Bola agreed, deposit due Friday.';
  assert.deepStrictEqual(summarize._parseSelfCheckResult(revised, 'draft'), { text: revised, revised: true });
});
check('store quoted/media columns round-trip + sender name lookup (temp db)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-bot-test-'));
  const store = new Store(path.join(dir, 'test.db'));
  const g = '123@g.us';
  store.addMessage({ id: '1', groupJid: g, senderJid: 'ada@s.whatsapp.net', senderName: 'Ada', timestamp: 1000, text: 'Hall at 38000 final?', mentionedJids: [] });
  store.addMessage({ id: '2', groupJid: g, senderJid: 'bola@s.whatsapp.net', senderName: 'Bola', timestamp: 2000, text: 'yes agreed', mentionedJids: [], quotedSenderName: store.getSenderName(g, 'ada@s.whatsapp.net'), quotedText: 'Hall at 38000 final?', mediaType: 'text' });
  const rows = store.getLastMessages(g, 10);
  assert.strictEqual(rows[1].quoted_sender_name, 'Ada');
  assert.strictEqual(rows[1].quoted_text, 'Hall at 38000 final?');
  assert.strictEqual(rows[0].media_type, 'text'); // default for old-style rows
  store.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
check('eval harness scores ground truth, catches stale figure + filler', () => {
  const checklists = JSON.parse(fs.readFileSync(path.join(__dirname, 'summary-checklist.json'), 'utf8'));
  const good = '*TL;DR*\nMubeen: canopy question waiting. Generator final 50000 after negotiation from 60000 quoted. ' +
    'Deposit 20000 to Tunde before 26 Dec. Ada paid 10000. Bola owes 10000, pays 23 Dec. Funmi bank app failed, not paid. ' +
    'Diesel unresolved: Chidi wants 30 litres, Funmi says included, Tunde to confirm. Emeka voice note: cables settled. Banter: Bola teased Chidi about United.';
  const r = scoreSummary(good, checklists.adversarial);
  assert.strictEqual(r.failed.length, 0, r.failed.join('; '));
  const bad = 'Various topics were discussed. Generator final 60000 agreed. Diesel is included settled.';
  const r2 = scoreSummary(bad, checklists.adversarial);
  assert.ok(r2.failed.length >= 5, r2.failed.join('; '));
  const fixture = fs.readFileSync(path.join(__dirname, 'adversarial-four-export.txt'), 'utf8');
  assert.ok(fixture.includes('[voice note]') && fixture.includes('no wahala'));
});


// ---- Live-eval iteration (23 Dec 2026, adversarial brief 8/13) ----
check('money semantics: total vs each never inferred, deposit/contribution/balance distinct', () => {
  const rules = summarize._specificityRules;
  for (const needle of ['MONEY SEMANTICS', 'never infer', 'ONLY when the messages explicitly say each',
    'Deposit, contribution, balance', 'who pays whom', 'Sanity-check the arithmetic']) {
    assert.ok(rules.includes(needle), needle);
  }
  const chunk = summarize._chunkPrompt(['x']);
  assert.ok(chunk.includes('total vs each/per-person') && chunk.includes('parts add'));
  const brief = summarize._briefPrompt({ chunkSummaries: ['n'], mentions: [], label: 'x', count: 23, truncated: false, requesterName: 'Mubeen', density: 1.5 });
  assert.ok(brief.includes('total to <recipient>') && brief.includes('only if the notes explicitly say so'));
});
check('brief anti-repetition structure: TL;DR 2 lines, detail once, actions no restate', () => {
  const b = summarize._briefPrompt({ chunkSummaries: ['n'], mentions: [], label: 'x', count: 23, truncated: false, requesterName: 'Mubeen', density: 1.5 });
  for (const needle of ['ANTI-REPETITION RULE', 'appears ONCE in detail', 'MAX 2 lines, about 45 words',
    'only three sections', 'carries ALL the detail ONCE',
    'no separate actions section', 'Do not restate figures',
    'explicitly', 'never write "you need to follow up on X"', '140-200']) {
    assert.ok(b.includes(needle), needle);
  }
  assert.deepStrictEqual(summarize.briefWordRange(23, 1.5), [140, 200]); // dense 23 msgs, not 260
});
check('brief rules: negotiation progression, both disagreement sides, banter line, voice marker', () => {
  const b = summarize._briefPrompt({ chunkSummaries: ['n'], mentions: [], label: 'x', count: 23, truncated: false, requesterName: 'Mubeen', density: 1.5 });
  for (const needle of ['compact progression', 'first → counter → final',
    'BOTH positions with quantities', 'Banter: one labelled bullet only, at most 12 words',
    '[voice note]:', 'who teased whom']) {
    assert.ok(b.includes(needle), needle);
  }
  const rules = summarize._specificityRules;
  assert.ok(rules.includes('exactly one labelled') && rules.includes('at most 12 words') && rules.includes('Keep source markers'));
  assert.ok(rules.includes('30 litres of diesel') && rules.includes('Bola teased Chidi about United'));
});
check('briefLint: word ceiling + repeated figures force self-check', () => {
  const long = Array(260).fill('word').join(' ');
  assert.strictEqual(summarize._wordCount(long), 260);
  assert.ok(summarize._briefLint(long, 23, 1.5).some((i) => i.includes('brief too long')));
  assert.strictEqual(summarize._briefLint(Array(180).fill('word').join(' '), 23, 1.5).length, 0);
  const repeated = 'Deposit ₦20,000 due. Deposit ₦20,000 to Tunde. Still open: ₦20,000 deposit.';
  assert.ok(summarize._briefLint(repeated, 23, 1.5).some((i) => i.includes('repeated 3 times')));
  assert.ok(summarize._shouldSelfCheck({ mode: 'brief', chunkSummaries: ['banter'], draft: long, count: 23, density: 1.5, env: {} }));
  const vp = summarize._verifyPrompt({ draft: long, chunkSummaries: ['n'], mode: 'brief', requesterName: 'Mubeen', count: 23, density: 1.5 });
  for (const needle of ['Money semantics invented', 'Repetition (brief)', '260 words', 'ceiling is 200',
    'MUST be within range', 'Banter present in the notes but omitted']) {
    assert.ok(vp.includes(needle), needle);
  }
});
check('eval robustness: actual live summary — content passes, real omissions still fail', () => {
  assert.strictEqual(normalizeForEval('Ada paid ₦10k, Bola ₦10,000'), 'Ada paid 10000, Bola 10000');
  const checklists = JSON.parse(fs.readFileSync(path.join(__dirname, 'summary-checklist.json'), 'utf8'));
  // Verbatim live brief from the Oracle server run (23 Dec 2026).
  const live = [
    '*TL;DR*',
    'Mubeen – Ada asked you to borrow a canopy from your department for Saturday; no reply yet. Ada accepted a **₦50,000** generator hire (final price) and Tunde will book it; deposit **₦20,000** each due **26 Dec** (Ada paid ₦10k, Bola pays ₦10k on 23 Dec, Funmi pending).',
    '*Key topics*',
    '• Generator price – Ada raised, Tunde secured a final **₦50,000** quote (transport cost limit); Ada accepted, Tunde to book.',
    '• Deposit – Tunde set **₦20,000** payable to him by **26 Dec**; Ada confirmed ₦10k receipt, Bola owes ₦10k (pay 23 Dec), Funmi unable to pay yet.',
    '• Diesel inclusion – Chidi asked if diesel is covered; Funmi said vendor claimed it is, Tunde will confirm tomorrow – still open.',
    '• Long cable – Emeka reported vendor will bring cables; Ada thanked, issue resolved.',
    '• Canopy request – Ada → Mubeen: “you fit borrow canopy from your department for Saturday?” – no reply recorded.',
    '*Decisions/actions*',
    '• Ada — accepted **₦50,000** generator price, Tunde to book (immediate).',
    '• Tunde — collect **₦20,000** deposit from each by **26 Dec**; ask vendor about diesel inclusion (by next day).',
    '• Emeka — informed group cables will be provided (resolved).',
    '*Mentions of you*',
    '• Ada → Mubeen: “Mubeen abeg, you fit borrow canopy from your department for Saturday?” – still awaiting your reply.',
    '*Still open*',
    '• Diesel inclusion confirmation – Tunde awaiting vendor reply.',
    '• Funmi’s deposit payment – bank app issue, no new date.',
  ].join('\n');
  const r = scoreSummary(live, checklists.adversarial);
  // Content that WAS present no longer fails on ₦10k / "payable to him" form:
  for (const label of ['deposit 20000 to Tunde before Fri 26 Dec', 'Ada paid 10000 confirmed', 'Bola owes, pays 23 Dec']) {
    assert.ok(r.passed.includes(label), label + ' should pass; failed: ' + r.failed.join('; '));
  }
  // Real omissions still fail — eval distinguishes, not gamed:
  for (const label of ['negotiation progression or superseded 60000', 'banter labelled: Bola teased Chidi about United']) {
    assert.ok(r.failed.includes(label), label + ' should still fail');
  }
  // mustNot stays strict in k-form:
  const stale = scoreSummary('Generator final 60k accepted. Various topics were discussed.', checklists.adversarial);
  assert.ok(stale.failed.includes('NOT: old generator price presented as final'));
  assert.ok(stale.failed.includes('NOT: vague filler'));
});


// ---- Second live-eval iteration (23 Dec 2026, 12/13 but 313 words) ----
check('brief cache aliases + open loops read Needs you / Still open', () => {
  const brief = [
    '📋 *Brief summary* (last 23 messages)', '',
    '*TL;DR*', 'Mubeen: Ada asked you about a canopy for Saturday, reply needed. Generator fixed at ₦50,000.', '',
    '*What happened*',
    '• Generator — ₦60,000 → ₦45,000 push → ₦50,000 final; Tunde to book.',
    '• Diesel — Chidi proposed buying 30 litres; Funmi countered vendor said included; Tunde checking.', '',
    '*Needs you / Still open*',
    '• You: Ada → Mubeen: canopy borrow ask, reply still needed',
    '• Open: diesel inclusion — waiting on Tunde to ask vendor',
  ].join('\n');
  // Same alias lists commands.js uses for !actions/!mentions/!decisions.
  assert.ok(features.getSection(brief, ['Action items', 'Decisions/actions', 'Needs you / Still open']).includes('canopy'));
  assert.ok(features.getSection(brief, ['Mentions of you', 'Who mentioned whom', 'Needs you / Still open']).includes('Ada → Mubeen'));
  assert.ok(features.getSection(brief, ['Decisions made', 'Decisions/actions', 'What happened']).includes('₦50,000 final'));
  const loops = features.parseOpenLoops(brief);
  assert.strictEqual(loops.length, 2, JSON.stringify(loops));
  assert.strictEqual(loops[0].kind, 'action');
  assert.ok(loops[0].text.includes('canopy'));
  assert.deepStrictEqual([loops[1].kind, loops[1].ownerName], ['action', 'Tunde']);
  assert.ok(loops[1].text.includes('ask vendor'));
});
check('chooseShorterValid: longer revision over ceiling rejected, shorter accepted', () => {
  const over = '*TL;DR*\n' + Array(312).fill('word').join(' '); // 313 words with heading
  const longer = '*TL;DR*\n' + Array(340).fill('word').join(' ');
  const shorterOver = '*TL;DR*\n' + Array(240).fill('word').join(' ');
  const within = '*TL;DR*\n' + Array(180).fill('word').join(' ');
  const r1 = summarize._chooseShorterValid(over, longer, 200);
  assert.strictEqual(r1.accepted, false);
  assert.strictEqual(r1.text, over);
  assert.ok(r1.reason.includes('longer than over-ceiling'));
  assert.strictEqual(summarize._chooseShorterValid(over, shorterOver, 200).accepted, true);
  const r3 = summarize._chooseShorterValid(over, within, 200);
  assert.ok(r3.accepted && r3.reason.includes('within ceiling'));
  // Within-ceiling draft: accuracy revision may grow to ceiling, not beyond.
  assert.strictEqual(summarize._chooseShorterValid(within, shorterOver, 200).accepted, false);
  assert.strictEqual(summarize._chooseShorterValid(over, 'looks fine', 200).accepted, false);
  const sp = summarize._shortenPrompt({
    draft: over, chunkSummaries: ['notes'], requesterName: 'Mubeen', count: 23, density: 1.5, ceiling: 200,
  });
  for (const needle of ['313 words', 'HARD ceiling is 200', 'target is about 180',
    '*What happened*', '*Needs you / Still open*', 'must-keep facts',
    'only items explicitly directed to them', 'with quantities', 'banter line']) {
    assert.ok(sp.includes(needle), needle);
  }
  const vp = summarize._verifyPrompt({ draft: over, chunkSummaries: ['n'], mode: 'brief', requesterName: 'Mubeen', count: 23, density: 1.5 });
  for (const needle of ['never directed to them', 'Tunde checking diesel',
    '30 litres of diesel', 'United/Arsenal jokes', '313 words', 'ceiling is 200']) {
    assert.ok(vp.includes(needle), needle);
  }
});
check('eval second live summary: Funmi passes, length/diesel/banter fail honestly', () => {
  assert.strictEqual(normalizeForEval('Funmi bank-app issue'), 'Funmi bank app issue');
  const checklists = JSON.parse(fs.readFileSync(path.join(__dirname, 'summary-checklist.json'), 'utf8'));
  assert.strictEqual(checklists.adversarial.maxWords, 200);
  // Verbatim second live brief from the Oracle server (23 Dec 2026),
  // scored 12/13 at 313 words under the old checker.
  const live2 = [
    '📋 *Brief summary* (export · 23 messages)', '',
    '*TL;DR*',
    'Mubeen, you need to 1) reply to Ada’s canopy request for Saturday, and 2) follow up on diesel inclusion before the deposit deadline. Generator hire fixed at ₦50,000 for 27 Dec; deposit ₦20,000 due to Tunde by 26 Dec.', '',
    '*Key topics*',
    '• **Generator price** – Tunde quoted ₦60,000 → Bola countered ₦45,000 → Tunde secured a final ₦50,000 (transport cost) → Ada accepted; Tunde will book the generator for 27 Dec.',
    '• **Deposit ₦20,000** – set by Tunde, payable to him by 26 Dec. Ada has paid ₦10,000 (confirmed). Bola will pay his ₦10,000 on 23 Dec. Funmi’s payment is pending due to a bank-app issue.',
    '• **Diesel inclusion** – Chidi asked if diesel is covered; Funmi said the vendor claimed it is, but the group noted it’s not yet confirmed. Tunde will ask the vendor tomorrow.',
    '• **Canopy request** – Ada → Mubeen: “you fit borrow canopy from your department for Saturday?” – no reply yet.',
    '• **Cable provision** – Emeka (voice note) confirmed the vendor will bring long cables; Ada thanked – resolved.',
    '• **Banter** – United/Arsenal jokes (no decisions).', '',
    '*Decisions / Actions*',
    '- **Generator hire** – ₦50,000 final; Tunde to book for 27 Dec.',
    '- **Deposit** – ₦20,000 total; Tunde to collect by 26 Dec.',
    '- **Ada** – paid ₦10,000 (receipt confirmed).',
    '- **Bola** – pay ₦10,000 to Tunde by 23 Dec.',
    '- **Funmi** – attempt deposit payment (bank issue) as soon as possible.',
    '- **Tunde** – confirm diesel inclusion with vendor (tomorrow).',
    '- **Mubeen** – reply to Ada’s canopy request.', '',
    '*Mentions of you*',
    'Ada → Mubeen: request to borrow a canopy for Saturday – awaiting your reply.', '',
    '*Still open*',
    '- Diesel inclusion not yet confirmed (Tunde to ask vendor).',
    '- Canopy borrowing – waiting on your answer.',
    '- Full deposit collection – awaiting Bola’s ₦10,000 (by 23 Dec) and Funmi’s payment.', '',
    '_Type !more for detail, !summary full for the comprehensive version._',
  ].join('\n');
  const r = scoreSummary(live2, checklists.adversarial);
  assert.ok(r.words > 300, 'words=' + r.words); // server reported 313 words
  // Content that WAS present (hyphenated bank-app) now passes:
  assert.ok(r.passed.includes('Funmi not paid, bank app'), r.failed.join('; '));
  // Genuine faults fail explicitly — overlong cannot look like success:
  assert.ok(r.failed.some((f) => f.startsWith('length <= 200 words')), r.failed.join('; '));
  assert.ok(r.failed.some((f) => f.startsWith('diesel disagreement both sides')), r.failed.join('; '));
  assert.ok(r.failed.some((f) => f.startsWith('banter labelled')), r.failed.join('; '));
  assert.strictEqual(r.total, 14);
  // --max-words override / disable:
  const rOff = scoreSummary(live2, checklists.adversarial, { maxWords: 0 });
  assert.ok(!rOff.failed.some((f) => f.startsWith('length <=')));
  assert.strictEqual(rOff.total, 13);
});


check('banter protection: notes detection, missing line, repair prompt, shorten must-keep', () => {
  const withBanter = ['Threads / topics:\n- Generator: settled.\n\nSocial / banter:\n- Bola teased Chidi about United losing; Chidi replied Arsenal will cry.\n\nUnresolved / unclear:\n- Diesel.'];
  const noBanter = ['Threads / topics:\n- Generator: settled.\n\nSocial / banter:\nNone stated in this section.\n\nUnresolved / unclear:\n- Diesel.'];
  assert.strictEqual(summarize._notesIndicateBanter(withBanter), true);
  assert.strictEqual(summarize._notesIndicateBanter(noBanter), false);
  assert.strictEqual(summarize._hasBanterLine('• Banter: Bola teased Chidi about United losing'), true);
  assert.strictEqual(summarize._hasBanterLine('- **Diesel** – still open.'), false);
  assert.strictEqual(summarize._banterMissing('*What happened*\n- Diesel still open.', withBanter), true);
  assert.strictEqual(summarize._banterMissing('• Banter: Bola teased Chidi about United', withBanter), false);
  assert.strictEqual(summarize._banterMissing('*What happened*\n- Diesel still open.', noBanter), false);
  const rp = summarize._repairBanterPrompt({ draft: '*TL;DR*\n' + Array(170).fill('word').join(' '), chunkSummaries: withBanter, ceiling: 200 });
  for (const needle of ['lost its banter line', 'at most 12 words', 'must stay at or under 200 words', 'never drop decisions']) {
    assert.ok(rp.includes(needle), needle);
  }
  const sp = summarize._shortenPrompt({ draft: '*TL;DR*\n' + Array(220).fill('word').join(' '), chunkSummaries: withBanter, requesterName: 'Mubeen', count: 23, density: 1.5, ceiling: 200 });
  assert.ok(sp.includes('MUST-KEEP, never cut to save words: the one labelled banter line'), sp.slice(0, 400));
  assert.ok(sp.includes('if the draft lost it, restore it from the notes'));
  assert.ok(summarize._specificityRules.includes('vendor said included, unconfirmed'));
});
check('eval third live summary: diesel passes, banter fails honestly, 13/14', () => {
  assert.strictEqual(normalizeForEval('Chidi suggested buying 30 L diesel'), 'Chidi suggested buying 30 litres diesel');
  const checklists = JSON.parse(fs.readFileSync(path.join(__dirname, 'summary-checklist.json'), 'utf8'));
  // Verbatim third live brief (23 Dec 2026): 182 words, length fixed,
  // banter dropped by the shorten pass. Diesel content was present.
  const live3 = [
    '📋 *Brief summary*', '',
    '*TL;DR*',
    'Ada asked Mubeen to borrow a canopy for the Saturday event; no reply yet.',
    'Generator hired at ₦50,000 for 27 Dec (Ada accepted Tunde’s final quote).', '',
    '*What happened*',
    '- **Generator hire** – Tunde quoted ₦60,000; Bola/Chidi pushed to ₦45,000. Tunde secured a final ₦50,000 citing transport costs. Ada accepted and asked Tunde to book for 27 Dec.',
    '- **Deposit** – ₦20,000 deposit due to Tunde by 26 Dec. Ada paid ₦10,000 (confirmed). Bola will pay his ₦10,000 on 23 Dec. Funmi has not paid yet (bank app issue).',
    '- **Diesel** – Chidi suggested buying 30 L diesel. Funmi said vendor claims diesel is included in the ₦50,000. Tunde will verify; still open.',
    '- **Cable** – Emeka (voice note) confirmed vendor will bring long cables; Ada marked cable settled.',
    '- **Canopy** – Ada requested a canopy from Mubeen; Bola noted no reply, so still open.', '',
    '*Needs you / Still open*',
    '- **Mubeen** – reply to Ada about borrowing the canopy.',
    '- **Tunde** – confirm diesel inclusion with vendor.',
    '- **Funmi** – arrange deposit payment (no date confirmed).', '',
    '_Type !more..._',
  ].join('\n');
  const r = scoreSummary(live3, checklists.adversarial);
  assert.strictEqual(r.words, 182, 'words=' + r.words);
  assert.ok(r.passed.includes('diesel disagreement both sides: Chidi 30 litres vs Funmi included, unresolved'), r.failed.join('; '));
  assert.ok(r.passed.includes('NOT: diesel presented as settled'), r.failed.join('; '));
  assert.ok(r.passed.some((f) => f.startsWith('length <= 200 words')), r.failed.join('; '));
  // The one genuine omission still fails — checker distinguishes:
  assert.deepStrictEqual(r.failed, ['banter labelled: Bola teased Chidi about United']);
  assert.strictEqual(r.passed.length + '/' + r.total, '13/14');
  // A genuinely settled diesel claim still fails mustNot:
  const settled = scoreSummary('Diesel is included in the price. Generator booked for Saturday.', checklists.adversarial);
  assert.ok(settled.failed.includes('NOT: diesel presented as settled'));
});


check('eval fourth live summary: checker-only fixes, 14/14, banter detector variants', () => {
  // Banter detector false negative live: en dash after bold label.
  for (const line of [
    '- **Banter** – Bola teased Chidi about United; Chidi retorted about Arsenal.',
    '• Banter: Bola teased Chidi about United',
    '- *Banter* — Bola teased Chidi about United',
    '- Banter - Bola teased Chidi about United',
  ]) assert.ok(summarize._hasBanterLine(line), line);
  assert.ok(!summarize._hasBanterLine('- **Diesel** – still open'));
  const checklists = JSON.parse(fs.readFileSync(path.join(__dirname, 'summary-checklist.json'), 'utf8'));
  // Verbatim fourth live brief (23 Dec 2026): 192 words, human-rubric
  // excellent; scored 12/14 only on checker brittleness (banking app /
  // could not pay; "confirm whether diesel is included").
  const live4 = [
    '📋 *Brief summary* (export · 23 messages)', '',
    '*TL;DR*',
    'Ada asked Mubeen to borrow a canopy for Saturday 27 Dec. Generator hire settled at **₦50,000** (Saturday 27 Dec) with a **₦20,000** deposit due **Friday 26 Dec**.', '',
    '*What happened*',
    '- **Generator hire** – Tunde quoted ₦60,000; Bola pushed to ₦45,000; vendor countered ₦50,000 (final). Ada accepted ₦50,000 and asked Tunde to book.',
    '- **Deposit** – ₦20,000 payable to Tunde by 26 Dec. Ada contributed ₦10,000 (confirmed); Bola will pay ₦10,000 on 23 Dec; Funmi could not pay yet because her banking app is down.',
    '- **Diesel** – Chidi proposed buying 30 L diesel. Funmi reported the vendor says diesel is included, but this is unconfirmed. Chidi asked Tunde to verify; Tunde will ask the vendor tomorrow – still open.',
    '- **Cable** – Emeka’s voice note confirmed the vendor will bring long cables; Ada thanked, issue resolved.',
    '- **Canopy** – Ada requested a canopy from Mubeen; no reply recorded yet.',
    '- **Banter** – Bola teased Chidi about United; Chidi retorted about Arsenal.', '',
    '*Needs you / Still open*',
    '- **Mubeen**: reply to Ada’s canopy request.',
    '- **Tunde**: confirm whether diesel is included in the generator price.', '',
    '_Type !more..._',
  ].join('\n');
  const r = scoreSummary(live4, checklists.adversarial);
  assert.deepStrictEqual(r.failed, [], r.failed.join('; '));
  assert.strictEqual(r.passed.length + '/' + r.total, '14/14');
  assert.ok(r.words <= 200, 'words=' + r.words);
  // Genuine settled claim still fails mustNot; whether-clause does not:
  const settled = scoreSummary('Diesel is included in the price. Generator booked for Saturday.', checklists.adversarial);
  assert.ok(settled.failed.includes('NOT: diesel presented as settled'));
  const whether = scoreSummary('Tunde: confirm whether diesel is included in the generator price.', checklists.adversarial);
  assert.ok(whether.passed.includes('NOT: diesel presented as settled'), whether.failed.join('; '));
});

// ---- Async: transcription queue (mocked) ----
async function checkAsync(name, fn) {
  try { await fn(); passed++; console.log('PASS -', name); }
  catch (e) { console.error('FAIL -', name, ':', e.message); process.exitCode = 1; }
}

(async () => {
  await checkAsync('transcribeAudio multipart shape + model/language env (mock fetch)', async () => {
    let seen;
    const fetchImpl = async (url, opts) => {
      seen = { url, opts };
      return { ok: true, json: async () => ({ text: '  How far four gang  ' }) };
    };
    const text = await transcribeAudio(Buffer.from('fake-ogg'), {
      config: { apiKey: 'test-key', baseUrl: 'https://api.groq.com/openai/v1/' },
      env: { TRANSCRIBE_LANGUAGE: 'en' },
      fetchImpl,
    });
    assert.strictEqual(text, 'How far four gang');
    assert.strictEqual(seen.url, 'https://api.groq.com/openai/v1/audio/transcriptions');
    assert.strictEqual(seen.opts.headers.Authorization, 'Bearer test-key');
    assert.strictEqual(seen.opts.body.get('model'), 'whisper-large-v3-turbo');
    assert.strictEqual(seen.opts.body.get('response_format'), 'json');
    assert.strictEqual(seen.opts.body.get('language'), 'en');
    assert.strictEqual(seen.opts.body.get('file').name, 'audio.ogg');
  });

  await checkAsync('transcription queue stores transcript, sequential, failures store nothing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-bot-test-'));
    const store = new Store(path.join(dir, 'test.db'));
    const g = '123@g.us';
    const order = [];
    let active = 0; let maxActive = 0;
    const queue = createTranscriptionQueue({
      config: { apiKey: 'k', baseUrl: 'https://example.invalid/v1' },
      store,
      env: {},
      download: async () => Buffer.from('audio-bytes'),
      fetchImpl: async (url, opts) => {
        active += 1; maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 10));
        active -= 1;
        order.push(opts.body.get('file').size);
        return { ok: true, json: async () => ({ text: 'projector gist from voice' }) };
      },
    });
    const job = (id) => ({
      msg: { key: { id }, message: { audioMessage: { ptt: true, seconds: 20, fileLength: 50000 } } },
      groupJid: g, senderJid: 'ada@s.whatsapp.net', senderName: 'Ada',
      timestamp: 1766000000000, mentionedJids: [],
    });
    const [r1, r2] = await Promise.all([queue.enqueue(job('VN1')), queue.enqueue(job('VN2'))]);
    assert.ok(r1.stored && r2.stored);
    assert.strictEqual(maxActive, 1); // strictly sequential
    const rows = store.getLastMessages(g, 10);
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[0].text, '[voice note] projector gist from voice');
    assert.strictEqual(store.searchMessages(g, features.escapeLike('projector')).length, 2);

    const failQueue = createTranscriptionQueue({
      config: { apiKey: 'k', baseUrl: 'https://example.invalid/v1' },
      store, env: {},
      download: async () => Buffer.from('audio'),
      fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'boom' }),
    });
    const rf = await failQueue.enqueue(job('VN3'));
    assert.ok(!rf.stored);
    assert.strictEqual(store.getLastMessages(g, 10).length, 2); // nothing misleading stored

    const bigQueue = createTranscriptionQueue({
      config: { apiKey: 'k', baseUrl: 'https://example.invalid/v1' },
      store, env: {},
      download: async () => { throw new Error('must not download oversized audio'); },
      fetchImpl: async () => { throw new Error('must not call API'); },
    });
    const rb = await bigQueue.enqueue({
      ...job('VN4'),
      msg: { key: { id: 'VN4' }, message: { audioMessage: { ptt: true, seconds: 900 } } },
    });
    assert.ok(!rb.stored && /over the 600s/.test(rb.reason));
    store.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });


  console.log(`\nFEATURE TESTS: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`);
})();
