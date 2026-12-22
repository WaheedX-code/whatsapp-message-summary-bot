// Group commands: !summary, !summary <n>, !digest, !help.
// All handlers get one context object so the wiring in index.js stays small.

const { summarizeMessages, MAX_MESSAGES_PER_SUMMARY } = require('./summarize');

const DAY_MS = 24 * 60 * 60 * 1000;

const HELP_TEXT =
  `🤖 *Summary Bot — help*\n\n` +
  `*!summary* — catch up on everything since the last summary (or the last 24h if this is the first one)\n` +
  `*!summary <n>* — summarize the last n messages, e.g. \`!summary 200\`\n` +
  `*!digest* — same as !summary, for the daily digest\n` +
  `*!help* — show this message\n\n` +
  `The bot reads messages sent after it joined the group, plus any recent history shared with it when it was added. Summaries are comprehensive: TL;DR, what happened in order, each main topic in detail (who said what, disagreements, outcome), decisions, action items, numbers/money/dates/links, unanswered questions, mentions of you, and anything still unclear.`;

function parseCommand(text) {
  const t = (text || '').trim();
  if (!t.startsWith('!')) return null;
  const parts = t.slice(1).split(/\s+/);
  return { cmd: parts[0].toLowerCase(), arg: parts.slice(1).join(' ') };
}

// Build and send a summary for a group. `limit` = last N messages;
// without it, catch up since the last summary (or last 24h the first time).
async function runSummary(ctx, { limit, title } = {}) {
  const { sock, store, config, groupJid, senderJid, senderName, msg } = ctx;

  let messages;
  let label;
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
    await sock.sendMessage(
      groupJid,
      { text: 'Nothing new to summarize yet — I only see messages sent after I joined the group, plus any history shared when I was added.' },
      msg ? { quoted: msg } : undefined
    );
    return;
  }

  await sock.sendMessage(
    groupJid,
    { text: `⏳ Summarizing ${messages.length} messages, one moment…` },
    msg ? { quoted: msg } : undefined
  );

  const sinceTs = messages[0].timestamp;
  const mentions = store.getMentionMessages(groupJid, sinceTs, senderJid, senderName);
  const contributors = store.getTopContributors(groupJid, sinceTs);

  try {
    let summary = await summarizeMessages(messages, {
      config,
      requesterName: senderName,
      mentions,
      contributors,
      label,
    });
    if (title) summary = summary.replace('📋 *Catch-up summary*', `☀️ *${title}*`);
    if (!summary) {
      await sock.sendMessage(groupJid, { text: 'I could not build a summary from those messages.' });
      return;
    }
    // Tag the requester so "@Name" in "Mentions of you" actually notifies them.
    await sock.sendMessage(
      groupJid,
      { text: summary, mentions: [senderJid] },
      msg ? { quoted: msg } : undefined
    );
    // Only move the "last summarized" marker forward once the summary went out.
    store.markSummarized(groupJid, messages[messages.length - 1].timestamp);
  } catch (err) {
    console.error('Summary failed:', err.message);
    await sock.sendMessage(
      groupJid,
      { text: 'Sorry, the summary failed — the AI service may be down or the API key may be wrong. Try again in a bit.' },
      msg ? { quoted: msg } : undefined
    );
  }
}

async function handleCommand(ctx) {
  const { sock, groupJid, msg } = ctx;
  const parsed = parseCommand(ctx.text);
  if (!parsed) return false;

  switch (parsed.cmd) {
    case 'summary': {
      const n = parseInt(parsed.arg, 10);
      if (parsed.arg && (Number.isNaN(n) || n <= 0)) {
        await sock.sendMessage(groupJid, { text: 'Usage: `!summary` or `!summary <number>`, e.g. `!summary 200`.' }, { quoted: msg });
        return true;
      }
      await runSummary(ctx, { limit: Number.isNaN(n) ? undefined : Math.min(n, MAX_MESSAGES_PER_SUMMARY) });
      return true;
    }
    case 'digest':
      await runSummary(ctx, { title: 'Daily digest' });
      return true;
    case 'help':
      await sock.sendMessage(groupJid, { text: HELP_TEXT }, { quoted: msg });
      return true;
    default:
      return false; // unknown !command — stay quiet
  }
}

module.exports = { parseCommand, handleCommand, runSummary };
