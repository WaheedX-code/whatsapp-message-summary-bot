// WhatsApp group summary bot — entry point.
// Connects with Baileys (WhatsApp Web protocol), stores every group text
// message in SQLite, and answers !summary / !digest / !help in the group.

require('dotenv').config();
const pino = require('pino');
const cron = require('node-cron');
const qrcode = require('qrcode-terminal');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  DisconnectReason,
  downloadMediaMessage,
} = require('@whiskeysockets/baileys');

const Store = require('./store');
const features = require('./features');
const { createTranscriptionQueue, transcribeEnabled } = require('./transcribe');
const { handleCommand, runSummary } = require('./commands');

const config = {
  phoneNumber: (process.env.PHONE_NUMBER || '').replace(/[^0-9]/g, ''),
  llm: {
    apiKey: process.env.OPENAI_API_KEY || '',
    baseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
  },
  digestTime: (process.env.DIGEST_TIME || '').trim(),
  groupAllowlist: (process.env.GROUP_JIDS || '')
    .split(',')
    .map((j) => j.trim())
    .filter(Boolean),
  dbPath: process.env.DB_PATH || './data/messages.db',
  authDir: process.env.AUTH_DIR || './auth',
  // How to link the second number on first run: 'code' prints a pairing
  // code to type into the phone, 'qr' prints a QR code to scan instead.
  loginMethod: (process.env.LOGIN_METHOD || 'code').trim().toLowerCase(),
};

if (!config.llm.apiKey) {
  console.error('Missing OPENAI_API_KEY in .env — copy .env.example to .env and fill it in.');
  process.exit(1);
}

const store = new Store(config.dbPath);
let sock = null;

// Voice-note transcription queue (sequential, see src/transcribe.js).
// The download closure reads the current global sock so reconnects are
// picked up. Transcripts are stored like typed messages so summaries
// include what was said in voice notes, not only what was typed.
const transcriptionQueue = createTranscriptionQueue({
  config: config.llm,
  store,
  download: (msg) => downloadMediaMessage(msg, 'buffer', {}, {
    logger: pino({ level: 'silent' }),
    reuploadRequest: (m) => sock.updateMediaMessage(m),
  }),
});
let pairingRounds = 0;
const MAX_PAIRING_ROUNDS = 3;
let pairingRequestedThisSocket = false;
let pairingCodeIssued = false;
let consecutiveCloses = 0;
const MAX_CONSECUTIVE_CLOSES = 6;

// Pick the WhatsApp Web client version to report. WhatsApp rejects a stale
// version with 405 "Connection Failure" before the connection ever opens.
// The live version from web.whatsapp.com is the freshest; the version file
// in the Baileys repo lags behind it, so try the live one first. Both
// helpers swallow their own errors and return isLatest: false on failure,
// so check that flag — and never fall back to the version bundled with
// Baileys, which is older than what WhatsApp accepts.
// Last live version seen working (1 Dec 2026). Used only if both live
// sources fail.
const LAST_KNOWN_WA_VERSION = [2, 3000, 1056658690];

async function resolveWaVersion() {
  const sources = [
    [fetchLatestWaWebVersion, 'live (web.whatsapp.com)'],
    [fetchLatestBaileysVersion, 'Baileys repo'],
  ];
  for (const [fetchIt, label] of sources) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const r = await fetchIt({ timeout: 10000 });
        if (r && r.isLatest) return { version: r.version, source: label };
      } catch {
        // retry, then try the next source
      }
    }
  }
  return { version: LAST_KNOWN_WA_VERSION, source: 'last known good' };
}
async function requestPairingCode() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const code = await sock.requestPairingCode(config.phoneNumber);
      pairingCodeIssued = true;
      console.log('\n==================================================');
      console.log('  Pairing code for +' + config.phoneNumber + ': ' + code);
      console.log('  On the bot phone: WhatsApp > Settings > Linked Devices');
      console.log('  > Link a Device > Link with phone number instead,');
      console.log('  then enter the code above.');
      console.log('  Enter it now — this code stops working if the bot');
      console.log('  restarts or prints a new code.');
      console.log('==================================================\n');
      return;
    } catch (err) {
      console.error(`Pairing code request failed (attempt ${attempt}/3): ${err.message}`);
      if (attempt < 3) await new Promise((r) => setTimeout(r, 5000));
    }
  }
  console.error(
    'Could not get a pairing code. Check that PHONE_NUMBER in .env is your ' +
    'real second number (country code, no + or spaces) and that the number ' +
    'has an active WhatsApp account.'
  );
}

// Pull the readable text out of a message (plain text, or a media caption).
function extractText(msg) {
  const inner = features.getInnerMessage(msg.message);
  if (!inner) return null;
  if (inner.conversation) return inner.conversation;
  if (inner.extendedTextMessage && inner.extendedTextMessage.text) {
    return inner.extendedTextMessage.text;
  }
  const media = inner.imageMessage || inner.videoMessage || inner.documentMessage || inner.audioMessage;
  return media && media.caption ? media.caption : null;
}

function extractMentions(msg) {
  return features.extractReplyContext(msg.message).mentionedJids;
}

// Reply/quote context resolved to a display name where possible, so a
// stored reply still says who it was answering when summarised later.
function replyContextFor(msg, groupJid) {
  const rc = features.extractReplyContext(msg.message);
  return {
    quotedSenderName: rc.quotedSenderJid ? store.getSenderName(groupJid, rc.quotedSenderJid) : '',
    quotedText: rc.quotedText,
    mediaType: rc.mediaType,
    mentionedJids: rc.mentionedJids,
  };
}

function isAllowedGroup(groupJid) {
  return config.groupAllowlist.length === 0 || config.groupAllowlist.includes(groupJid);
}

async function connect() {
  console.log('Connecting to WhatsApp…');
  pairingRequestedThisSocket = false;
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  const { version, source } = await resolveWaVersion();
  console.log(`Using WhatsApp Web version ${version.join('.')} (${source})`);

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    // Ask WhatsApp for history on every connect. Baileys' default is to
    // SKIP history sync entirely (syncFullHistory: false makes its
    // shouldSyncHistoryMessage check return false), so without this the
    // history shared when the bot is added — and the history sent on
    // reconnect — is dropped before it ever reaches our handler, and the
    // bot only ever sees live messages. With this on, synced messages
    // arrive as 'append' batches, which the handler below stores.
    syncFullHistory: true,
    // printQRInTerminal is deprecated in Baileys 6.7 and prints nothing —
    // the QR is rendered from the connection.update event instead (below).
    browser: ['Summary Bot', 'Chrome', '1.0'],
    // Each QR ref (and the pairing-code window with it) lives this long
    // before Baileys moves to the next ref — 5 minutes gives him time to
    // see the code and type it into the phone.
    qrTimeout: 300000,
  });

  sock.ev.on('creds.update', saveCreds);

  // Register the connection handler BEFORE asking for a pairing code: if the
  // connection drops while the code is being requested, the close event must
  // still reach us so we can reconnect.
  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (connection === 'open') {
      consecutiveCloses = 0;
      console.log('Connected to WhatsApp as ' + (sock.user ? sock.user.id : 'bot'));
    }
    // First run: ask for the pairing code as soon as the socket is live.
    // The first QR event proves the handshake is done and the socket can
    // send — asking earlier fails with "Connection Closed", and waiting
    // for 'open' never works, because 'open' only fires after pairing.
    // In QR mode the QR string arrives here and is rendered to the
    // terminal directly (Baileys' printQRInTerminal is deprecated and
    // prints nothing), then the phone scans it.
    if (qr && !state.creds.registered && !pairingRequestedThisSocket && pairingRounds < MAX_PAIRING_ROUNDS) {
      pairingRequestedThisSocket = true;
      pairingRounds += 1;
      if (config.loginMethod === 'qr') {
        console.log('\nScan this QR code with the bot phone: WhatsApp > Settings > Linked Devices > Link a Device.\n');
        qrcode.generate(qr, { small: true });
      } else {
        requestPairingCode();
      }
    }
    if (connection === 'close') {
      const statusCode = lastDisconnect && lastDisconnect.error
        ? lastDisconnect.error.output && lastDisconnect.error.output.statusCode
        : null;
      const errMsg = lastDisconnect && lastDisconnect.error
        ? lastDisconnect.error.message
        : 'unknown reason';
      const errData = lastDisconnect && lastDisconnect.error && lastDisconnect.error.data
        ? ' ' + JSON.stringify(lastDisconnect.error.data)
        : '';
      consecutiveCloses += 1;
      // 405 means WhatsApp rejected the web client version as stale. The
      // next run re-fetches the newest live version, so this should clear
      // on its own — if it keeps happening, the live version fetch itself
      // is failing (check the "Using WhatsApp Web version" line above).
      if (statusCode === 405) {
        console.error('WhatsApp rejected the web client version (405). Retrying with a fresh version fetch…');
      }
      // Only an already-registered account can be "logged out". On a first
      // run the close just means pairing did not complete — reconnect and
      // try again instead of telling the user to delete the auth folder.
      if (statusCode === DisconnectReason.loggedOut && state.creds.registered) {
        console.error('Logged out. Delete the auth folder and link the number again.');
        process.exit(1);
      }
      if (!state.creds.registered && pairingRounds >= MAX_PAIRING_ROUNDS) {
        console.error(
          'Could not link the number. Check that PHONE_NUMBER in .env is ' +
          'your real second number (country code, no + or spaces) and that ' +
          'the number has an active WhatsApp account, then delete the auth ' +
          'folder and run npm start again.'
        );
        process.exit(1);
      }
      if (!state.creds.registered && pairingCodeIssued) {
        // A pairing code was printed but never entered before the socket
        // closed — the code window expired. Start a fresh round for a new
        // code; this was not a network failure, so it does not count
        // toward the consecutive-closes cap.
        pairingCodeIssued = false;
        consecutiveCloses = 0;
        if (pairingRounds >= MAX_PAIRING_ROUNDS) {
          console.error(
            'The pairing code expired before it was entered. Run npm start ' +
            'again when you are ready to enter the code — a fresh code ' +
            'will be printed.'
          );
          process.exit(1);
        }
        console.log('Pairing code expired before it was entered — getting a fresh code…');
        setTimeout(connect, 5000);
        return;
      }
      // If the connection never opens at all, looping forever hides the
      // cause — stop after a few tries and say what to check.
      if (!state.creds.registered && consecutiveCloses >= MAX_CONSECUTIVE_CLOSES) {
        console.error(
          'Could not reach WhatsApp after several tries. This is usually ' +
          'the network, not the bot. Check: (1) open https://web.whatsapp.com ' +
          'in this PC\'s browser — if it does not load, the network is ' +
          'blocking WhatsApp Web; (2) turn off any VPN and check Windows ' +
          'Firewall is not blocking Node.js; (3) try a different network, ' +
          'e.g. your phone hotspot. Then delete the auth folder and run ' +
          'npm start again.'
        );
        process.exit(1);
      }
      console.log(`Connection closed (${statusCode || 'no code'}: ${errMsg}${errData}), reconnecting… [${consecutiveCloses}/${MAX_CONSECUTIVE_CLOSES}]`);
      setTimeout(connect, 5000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    // Live messages arrive as 'notify'. Messages shared with the bot when
    // it was added to the group (WhatsApp's "send message history") arrive
    // as a history batch ('append') — store those too, or the bot only
    // ever sees messages sent after it joined.
    if (type !== 'notify' && type !== 'append') return;
    let stored = 0;
    for (const msg of messages) {
      try {
        // Only live messages can trigger commands: an old !summary sitting
        // in shared history must not fire a fresh summary.
        if (await handleIncoming(msg, { allowCommands: type === 'notify' })) stored += 1;
      } catch (err) {
        console.error('Failed to handle a message:', err.message);
      }
    }
    // Log history batches so a silent drop is visible in `pm2 logs`
    // instead of only showing up as an empty summary.
    if (type === 'append' && messages.length > 0) {
      console.log(`History batch received: ${messages.length} messages, ${stored} new stored.`);
    }
  });

  // First run: link the second number with a pairing code (no QR needed).
  // The code itself is requested when the first QR event fires (see above):
  // that proves the socket is live. Asking before that fails with
  // "Connection Closed", and waiting for 'open' never works, because
  // 'open' only fires after pairing.
  if (!state.creds.registered && !config.phoneNumber) {
    console.error('First run: set PHONE_NUMBER in .env to the bot number (country code, no + or spaces).');
    process.exit(1);
  }
}

async function handleIncoming(msg, { allowCommands = true } = {}) {
  if (!msg.message || msg.key.fromMe) return false; // skip the bot's own messages
  const groupJid = msg.key.remoteJid;
  if (!groupJid || !groupJid.endsWith('@g.us')) return false; // groups only
  if (!isAllowedGroup(groupJid)) return false;

  const senderJid = msg.key.participant || msg.key.remoteJid;
  const senderName = msg.pushName || senderJid.split('@')[0];
  const timestamp = msg.messageTimestamp
    ? Number(msg.messageTimestamp) * 1000
    : Date.now();
  const inner = features.getInnerMessage(msg.message);

  // Reactions carry no summary content.
  if (inner && inner.reactionMessage) return false;

  // Voice notes / audio: transcribe (queued, non-blocking) and store
  // the transcript as a normal message. Live messages only by default —
  // transcribing a whole shared-history batch would burn the free-tier
  // rate limit; TRANSCRIBE_HISTORY=1 opts in. Already-stored ids are
  // never re-transcribed.
  if (features.isTranscribableAudio(inner)) {
    const caption = extractText(msg);
    const historyOptIn = /^(1|true|yes|on)$/i.test((process.env.TRANSCRIBE_HISTORY || '').trim());
    if (transcribeEnabled() && (allowCommands || historyOptIn)) {
      if (store.hasMessage(msg.key.id)) return false;
      transcriptionQueue.enqueue({
        msg, groupJid, senderJid, senderName, timestamp,
        ...replyContextFor(msg, groupJid),
      });
      return false; // stored asynchronously when transcription lands
    }
    if (!caption) return false; // transcription off and no caption to store
    // Transcription off but a caption exists: fall through and store it.
  }

  const text = extractText(msg);
  if (!text) return false; // no readable text (sticker, image without caption, …)

  // Returns whether the message was newly stored (false when ignored or
  // already stored) so the caller can log history batches.
  const stored = store.addMessage({
    id: msg.key.id,
    groupJid,
    senderJid,
    senderName,
    timestamp,
    text,
    ...replyContextFor(msg, groupJid),
  });

  // Commands are answered in the group they were sent in (live only —
  // see the messages.upsert handler above).
  if (allowCommands && text.trim().startsWith('!')) {
    await handleCommand({
      sock,
      store,
      config: config.llm,
      groupJid,
      senderJid,
      senderName,
      text,
      msg,
    });
  }

  return stored;
}

// Optional daily digest: one summary per group with new messages, at DIGEST_TIME.
function scheduleDigest() {
  if (!config.digestTime) {
    console.log('Daily digest is off (DIGEST_TIME not set).');
    return;
  }
  const match = config.digestTime.match(/^(\d{2}):(\d{2})$/);
  if (!match) {
    console.error('DIGEST_TIME must look like 08:00 — daily digest disabled.');
    return;
  }
  const [, hh, mm] = match;
  cron.schedule(`${mm} ${hh} * * *`, async () => {
    console.log('Running daily digest…');
    for (const groupJid of store.getGroupsWithNewMessages()) {
      if (!isAllowedGroup(groupJid)) continue;
      try {
        await runSummary({
          sock,
          store,
          config: config.llm,
          groupJid,
          senderJid: '',
          senderName: 'the group',
          text: '',
          msg: null,
        }, { title: 'Daily digest' });
      } catch (err) {
        console.error('Digest failed for ' + groupJid + ':', err.message);
      }
    }
  });
  console.log('Daily digest scheduled for ' + config.digestTime + ' every day.');
}

scheduleDigest();
connect().catch((err) => {
  console.error('Failed to start:', err.message);
  process.exit(1);
});
