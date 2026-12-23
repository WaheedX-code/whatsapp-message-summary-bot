// Feature-pack unit tests. Pure functions + temp SQLite only.
// No network, no real keys, no WhatsApp connection.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const features = require('../src/features');
const summarize = require('../src/summarize');
const { parseSummaryArg, parseCommand } = require('../src/commands');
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
  for (const s of ['*TL;DR*', '*Key topics*', '*Decisions/actions*', '*Mentions of you*', '*Still open*', '!more', '180-280']) assert.ok(p.includes(s), s);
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
    { chunk: 4000, brief: 4000, full: 6000, forme: 3000, vibe: 2500 });
});

console.log(`\nFEATURE TESTS: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`);
