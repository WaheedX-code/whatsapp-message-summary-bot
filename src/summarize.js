// Summarization: chunk the messages, summarize each chunk with the LLM,
// then combine the chunk summaries into one Slack-style catch-up summary.
// This map-reduce keeps any single LLM call small, so thousands of messages
// are handled without blowing up the context window or the bill.

const MAX_CHUNK_CHARS = 8000; // roughly 2k tokens of chat text per chunk
const MAX_MESSAGES_PER_SUMMARY = 2000;

function formatTime(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatMessageLine(m) {
  const name = m.sender_name || m.sender_jid.split('@')[0];
  // One message per line; keep very long messages from eating the chunk.
  const text = m.text.length > 500 ? m.text.slice(0, 500) + '…' : m.text;
  return `[${formatTime(m.timestamp)}] ${name}: ${text}`;
}

// Split messages into chunks by character count, never splitting one message.
function chunkMessages(messages) {
  const chunks = [];
  let current = [];
  let currentChars = 0;
  for (const m of messages) {
    const line = formatMessageLine(m);
    if (current.length > 0 && currentChars + line.length > MAX_CHUNK_CHARS) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(m);
    currentChars += line.length + 1;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function callLLM(config, systemPrompt, userPrompt) {
  const url = config.baseUrl.replace(/\/$/, '') + '/chat/completions';
  // Retry on rate limits (429) with backoff — the Groq free tier caps how
  // fast calls can go, and a summary of thousands of messages makes many.
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });
    if (res.ok) {
      const data = await res.json();
      const content = data.choices && data.choices[0] && data.choices[0].message
        ? data.choices[0].message.content
        : '';
      return (content || '').trim();
    }
    if (res.status === 429 && attempt < 3) {
      const waitMs = Math.min(1000 * 2 ** attempt * 5, 60000);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    const body = await res.text().catch(() => '');
    throw new Error(`LLM request failed (${res.status}): ${body.slice(0, 200)}`);
  }
}

const CHUNK_SYSTEM =
  'You summarize WhatsApp group chats. Be concise and factual — only report ' +
  'what the messages actually say. Never invent decisions, actions or names.';

function chunkPrompt(lines) {
  return (
    'Summarize this chunk of a WhatsApp group chat. Return compact bullet ' +
    'points under these headings, skipping any heading with nothing in it:\n' +
    '- Topics: what was discussed\n' +
    '- Decisions: any decisions made, and by whom if stated\n' +
    '- Actions: action items as "Name — what to do"\n' +
    '- Questions: questions asked that got no answer\n\n' +
    'Messages:\n' +
    lines.join('\n')
  );
}

const FINAL_SYSTEM =
  'You write Slack-style catch-up summaries of WhatsApp group chats. Only ' +
  'report what the messages actually say — never invent decisions, actions ' +
  'or names. Keep it tight and readable on a phone.';

function finalPrompt({ chunkSummaries, mentions, contributors, label, count, truncated }) {
  const mentionLines = mentions.length > 0
    ? mentions.map(formatMessageLine).join('\n')
    : 'None.';
  const contributorLines = contributors.length > 0
    ? contributors
        .map((c) => `• ${c.sender_name || c.sender_jid.split('@')[0]} (${c.count} messages)`)
        .join('\n')
    : 'None.';

  return (
    `Combine the chunk summaries below into ONE catch-up summary of a WhatsApp group chat (${label}, ${count} messages).\n\n` +
    `Chunk summaries:\n${chunkSummaries.join('\n---\n')}\n\n` +
    `Messages that mention the person who asked for this summary:\n${mentionLines}\n\n` +
    `Most active contributors in this period:\n${contributorLines}\n\n` +
    `Write the summary in exactly this format. Skip any section that has nothing in it.\n\n` +
    `📋 *Catch-up summary* (${label} · ${count} messages${truncated ? ' · showing the most recent ' + MAX_MESSAGES_PER_SUMMARY : ''})\n` +
    `*TL;DR*\n` +
    `2-3 lines: the most important things that happened.\n\n` +
    `*Main topics*\n` +
    `• ...\n\n` +
    `*Decisions made*\n` +
    `• ...\n\n` +
    `*Action items*\n` +
    `• Name — what to do\n\n` +
    `*Unanswered questions*\n` +
    `• ...\n\n` +
    `*Mentions of you*\n` +
    `• ...\n\n` +
    `*Key contributors*\n` +
    `• Name (N messages), ...`
  );
}

// messages: rows from the store, oldest first.
// Returns the finished summary text.
async function summarizeMessages(messages, { config, requesterName, mentions, contributors, label }) {
  if (messages.length === 0) return null;
  const truncated = messages.length >= MAX_MESSAGES_PER_SUMMARY;

  // Map: summarize each chunk on its own.
  const chunks = chunkMessages(messages);
  const chunkSummaries = [];
  for (const chunk of chunks) {
    const lines = chunk.map(formatMessageLine);
    const summary = await callLLM(config, CHUNK_SYSTEM, chunkPrompt(lines));
    if (summary) chunkSummaries.push(summary);
  }

  // Reduce: combine the chunk summaries into one.
  return callLLM(config, FINAL_SYSTEM, finalPrompt({
    chunkSummaries,
    mentions,
    contributors,
    label,
    count: messages.length,
    truncated,
  }));
}

module.exports = { summarizeMessages, MAX_MESSAGES_PER_SUMMARY };
