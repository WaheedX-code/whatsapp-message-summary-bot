// Summarize a WhatsApp chat export (_chat.txt) with the same Slack-style
// catch-up format as the live bot.
//
// Why this exists: the bot can only see messages sent AFTER it joins a group.
// WhatsApp's Group Message History sharing only sends the new member the last
// 25–100 messages (from the last 14 days), and only when someone chooses to
// share them while adding the bot — so it can never cover thousands of old
// messages. A chat export is the reliable way to catch up on those.
//
// How to export: open the group on your phone > group name > Export chat
// (without media, to keep the file small) > send the .txt file to your PC.
//
// Usage:
//   node scripts/summarize-export.js <export.txt> [your-name] [--check] [--brief]
//   --check  only parses the file and reports counts, no AI call.
//   --brief  one-screen brief summary. Default is the comprehensive
//            full summary, since an export is usually a big catch-up.
//   your-name (optional) fills in the "Mentions of you" section.
//
// Reads the Groq/OpenAI key from .env, same as the bot (OPENAI_API_KEY,
// OPENAI_BASE_URL, OPENAI_MODEL). Writes the summary next to the export
// as "<name>-summary.txt" and prints it too.

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const { summarizeMessages } = require('../src/summarize');

const MEDIA_OMITTED = /^(<Media omitted>|image omitted|video omitted|audio omitted|sticker omitted|GIF omitted)$/i;

// WhatsApp export lines look like one of:
//   12/03/2026, 14:32 - Ada: Hello there        (Android, 24-hour)
//   03/12/2026, 2:32 pm - Ada: Hello there      (Android, 12-hour)
//   [12/03/2026, 14:32:05] Ada: Hello there     (iOS)
// Dates are read day-first (DD/MM/YYYY), as on a Nigerian phone. If your
// phone is set to a US locale (MM/DD/YYYY), day and month may swap for
// ambiguous dates — the message ORDER is still the file order, so the
// summary is unaffected.
const ANDROID_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4}), (\d{1,2}):(\d{2})(?::(\d{2}))?\s*([APap][Mm])? - (.*)$/;
const IOS_RE = /^\[(\d{1,2})\/(\d{1,2})\/(\d{2,4}), (\d{1,2}):(\d{2})(?::(\d{2}))?\s*([APap][Mm])?\] (.*)$/;

function toTimestamp(d, m, y, hh, mm, ss, ampm) {
  let year = Number(y);
  if (year < 100) year += 2000;
  let hour = Number(hh);
  if (ampm) {
    const pm = ampm.toLowerCase() === 'pm';
    if (pm && hour < 12) hour += 12;
    if (!pm && hour === 12) hour = 0;
  }
  const t = new Date(year, Number(m) - 1, Number(d), hour, Number(mm), Number(ss || 0)).getTime();
  return Number.isNaN(t) ? null : t;
}

// Parse one export file into message rows in the shape src/summarize.js uses.
function parseExport(text) {
  const messages = [];
  let skipped = 0;
  let lastTs = Date.now();
  let current = null;

  const push = () => {
    if (!current) return;
    if (MEDIA_OMITTED.test(current.text.trim())) { skipped += 1; return; }
    messages.push(current);
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^\uFEFF/, '');
    if (!line.trim()) continue;
    const m = line.match(ANDROID_RE) || line.match(IOS_RE);
    if (m) {
      push();
      const [, d, mo, y, hh, mm, ss, ampm, rest] = m;
      // System lines ("Messages and calls are end-to-end encrypted…",
      // "Ada added Emeka") have no "Name: " prefix — skip them.
      const sep = rest.indexOf(': ');
      if (sep <= 0) { current = null; skipped += 1; continue; }
      const ts = toTimestamp(d, mo, y, hh, mm, ss, ampm);
      lastTs = ts === null ? lastTs + 1000 : ts;
      const senderName = rest.slice(0, sep).trim();
      current = {
        sender_name: senderName,
        sender_jid: senderName.replace(/[^A-Za-z0-9]/g, '') + '@export',
        timestamp: lastTs,
        text: rest.slice(sep + 2),
        mentioned_jids: '[]',
      };
    } else if (current) {
      // Continuation line of a multi-line message.
      current.text += '\n' + line;
    } else {
      skipped += 1;
    }
  }
  push();
  return { messages, skipped };
}

function main() {
  const args = process.argv.slice(2).filter((a) => a !== '--check' && a !== '--brief');
  const checkOnly = process.argv.includes('--check');
  const mode = process.argv.includes('--brief') ? 'brief' : 'full';
  const file = args[0];
  const yourName = args[1] || '';
  if (!file) {
    console.error('Usage: node scripts/summarize-export.js <export.txt> [your-name] [--check] [--brief]');
    process.exit(1);
  }
  const filePath = path.resolve(file);
  if (!fs.existsSync(filePath)) {
    console.error('File not found: ' + filePath);
    process.exit(1);
  }
  const { messages, skipped } = parseExport(fs.readFileSync(filePath, 'utf8'));
  const from = messages.length ? new Date(messages[0].timestamp) : null;
  const to = messages.length ? new Date(messages[messages.length - 1].timestamp) : null;
  console.log(`Parsed ${messages.length} messages` +
    (from ? ` (${from.toLocaleDateString()} – ${to.toLocaleDateString()})` : '') +
    (skipped ? `, skipped ${skipped} system/media lines.` : '.'));
  if (messages.length === 0) {
    console.error('No chat messages found — is this a WhatsApp chat export (.txt)?');
    process.exit(1);
  }
  if (checkOnly) return;

  const config = {
    apiKey: process.env.OPENAI_API_KEY || '',
    baseUrl: process.env.OPENAI_BASE_URL || 'https://api.groq.com/openai/v1',
    model: process.env.OPENAI_MODEL || 'openai/gpt-oss-120b',
  };
  if (!config.apiKey) {
    console.error('Missing OPENAI_API_KEY in .env — copy .env.example to .env and paste your Groq key (free at https://console.groq.com/keys).');
    process.exit(1);
  }

  const mentions = yourName
    ? messages.filter((m) => m.text.toLowerCase().includes(yourName.toLowerCase()))
    : [];
  const counts = new Map();
  for (const m of messages) counts.set(m.sender_name, (counts.get(m.sender_name) || 0) + 1);
  const contributors = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([sender_name, count]) => ({ sender_name, count }));

  console.log(`Summarizing ${messages.length} messages (${mode}) with ${config.model}…`);
  summarizeMessages(messages, {
    config,
    requesterName: yourName,
    mentions,
    contributors,
    label: `export · ${messages.length} messages`,
    mode,
  }).then((summary) => {
    if (!summary) {
      console.error('Could not build a summary from those messages.');
      process.exit(1);
    }
    const outPath = filePath.replace(/\.txt$/i, '') + '-summary.txt';
    fs.writeFileSync(outPath, summary + '\n');
    console.log('\n' + summary);
    console.log('\nSaved to ' + outPath);
  }).catch((err) => {
    console.error('Summary failed: ' + err.message);
    if (/401|invalid_api_key|model_not_found|model_deactivated/i.test(err.message)) {
      console.error('Check your Groq key and that OPENAI_MODEL in .env is a model on Groq\'s free plan (e.g. openai/gpt-oss-120b).');
    }
    process.exit(1);
  });
}

if (require.main === module) main();
module.exports = { parseExport };
