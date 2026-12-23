// Summarization: extract detailed notes from chunks of messages, then
// combine those notes into ONE comprehensive catch-up summary.
//
// Why this is not "concise": the old version told the chunk stage to be
// concise and the final stage to keep it tight, so detail was compressed
// twice and the result was vague ("topics were discussed", "opinions were
// shared") with no who, what, or outcome. This version does the opposite:
// the chunk stage preserves specifics, and the final stage is required to
// name who said what, what was decided or not decided, and what is still
// unclear. Completeness comes before brevity; length scales with the
// number of messages instead of being squeezed to fit a short template.

// ~6k tokens of chat text per chunk. The old 8k chars (~2k tokens) split
// conversations into fragments, so threads that crossed a chunk boundary
// lost their beginning or their conclusion.
const MAX_CHUNK_CHARS = 24000;
const MAX_MESSAGES_PER_SUMMARY = 2000;

// Token budgets. Groq's openai/gpt-oss-120b is a reasoning model: hidden
// reasoning tokens count against max_tokens, so a budget sized only for
// the visible answer (brief was 1200) can be burned entirely on reasoning
// and return EMPTY content with finish_reason "length" — the live bug
// behind "I could not build a summary from those messages". Budgets are
// therefore sized for reasoning + answer; the prompt's word caps, not
// max_tokens, control visible length.
const TOKEN_BUDGETS = { chunk: 4000, brief: 4000, full: 6000, forme: 3000, vibe: 2500 };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatTime(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  // Date included: a bare "09:34" is ambiguous when a summary spans days.
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${hh}:${mm}`;
}

function formatMessageLine(m) {
  const name = m.sender_name || m.sender_jid.split('@')[0];
  // Keep long messages largely intact — they usually carry the detail.
  const text = m.text.length > 1200 ? m.text.slice(0, 1200) + '…' : m.text;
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

// Pure request-body builder (exported for tests). gpt-oss models get
// reasoning_effort "low" (Groq-supported) so reasoning does not eat the
// whole budget before any visible answer is produced; other models are
// sent exactly as before.
function buildLlmBody(config, systemPrompt, userPrompt, maxTokens) {
  const body = {
    model: config.model,
    temperature: 0.2,
    max_tokens: maxTokens,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  };
  if (String(config.model || '').includes('gpt-oss')) body.reasoning_effort = 'low';
  return body;
}

async function callLLMOnce(config, systemPrompt, userPrompt, maxTokens) {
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
      body: JSON.stringify(buildLlmBody(config, systemPrompt, userPrompt, maxTokens)),
    });
    if (res.ok) {
      const data = await res.json();
      const choice = data.choices && data.choices[0] ? data.choices[0] : {};
      const content = choice.message ? choice.message.content : '';
      return {
        text: (content || '').trim(),
        finishReason: choice.finish_reason || 'unknown',
        usage: data.usage || null,
      };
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

async function callLLM(config, systemPrompt, userPrompt, maxTokens = 4096) {
  let result = await callLLMOnce(config, systemPrompt, userPrompt, maxTokens);
  if (result.text) return result.text;
  // Empty content on a 200 is almost always reasoning burn hitting the
  // token cap (finish_reason "length"). Log the evidence (no secrets),
  // retry once with double the budget, then fail loudly so commands show
  // an honest AI-service failure instead of "could not build a summary".
  const retryTokens = Math.min(maxTokens * 2, 8000);
  console.error(
    `LLM empty content: finish_reason=${result.finishReason} max_tokens=${maxTokens} ` +
    `model=${config.model} usage=${JSON.stringify(result.usage || {})} — retrying with max_tokens=${retryTokens}`
  );
  result = await callLLMOnce(config, systemPrompt, userPrompt, retryTokens);
  if (result.text) return result.text;
  console.error(
    `LLM empty content again: finish_reason=${result.finishReason} max_tokens=${retryTokens} ` +
    `model=${config.model} usage=${JSON.stringify(result.usage || {})}`
  );
  throw new Error(`LLM returned empty content (finish_reason=${result.finishReason}, max_tokens=${retryTokens})`);
}

// Shared anti-vagueness rules. These are the core of the fix: a summary
// that could describe any group chat on any day has failed.
const SPECIFICITY_RULES =
  'Rules you must follow:\n' +
  '- Every bullet must contain a specific who and what. Never write vague ' +
  'filler such as "various topics were discussed", "members shared their ' +
  'opinions", "there was a discussion about X", or "some people agreed" ' +
  'without saying who, what they actually said, and how it ended.\n' +
  '- Preserve exact names, numbers, amounts of money, dates, times, ' +
  'deadlines, places, and links exactly as written. Do not round, ' +
  'paraphrase away, or drop them.\n' +
  '- Only report what the messages actually say. Never invent a decision, ' +
  'an action, a name, a reason, or an outcome. If something was not ' +
  'stated, write "Not stated" — do not guess and do not silently omit it.\n' +
  '- Distinguish a joke/banter from a serious statement. Label banter as ' +
  'banter instead of reporting it as a fact or a decision.\n' +
  '- If people disagreed, say who took which position and whether it was ' +
  'resolved. If a topic was dropped with no conclusion, say so plainly.\n' +
  '- A short exact quote is allowed when the wording itself matters ' +
  '(a decision, a price, a deadline, a direct question to someone).\n' +
  '- The summary must stand on its own. The person who called for it ' +
  'must understand everything without going back to the chat to check ' +
  'what was said, who said it, or who mentioned whom. Before finishing, ' +
  'test every section against that: if a reader would need the original ' +
  'messages to fill a gap, expand that section until they would not.\n' +
  '- Attribute every claim to a named person. Start factual bullets ' +
  'with the name(s) responsible ("Ada proposed...", "Bola objected...", ' +
  '"Chidi confirmed..."), never with an unattributed statement.\n' +
  '- Track who mentioned, asked, replied to, or was talking about whom. ' +
  'Write directed messages as "Ada → Mubeen: ..." and say whether the ' +
  'person replied, and if so what they said. A mention with no reply ' +
  'must be marked as still waiting for a reply.\n' +
  '- Leave no dangling references. Replace ambiguous pronouns ' +
  '(he/she/they/it/that one/the earlier plan) with the actual name or ' +
  'thing, and explain what any nickname, abbreviation, inside joke, or ' +
  'reference to an earlier event means, using only what the messages ' +
  'themselves explain. If the messages do not explain it, say so in ' +
  'the unresolved section instead of leaving the reader to guess.';

const CHUNK_SYSTEM =
  'You extract detailed, factual notes from a WhatsApp group chat for a ' +
  'later summary. You are not writing the final summary and you must not ' +
  'compress away detail — losing a name, number, or outcome here means ' +
  'the final summary cannot recover it.\n\n' +
  SPECIFICITY_RULES;

function chunkPrompt(lines) {
  return (
    'Extract detailed notes from this section of a WhatsApp group chat, ' +
    'in chronological order. Be thorough: it is better to include a ' +
    'detail that later turns out minor than to drop one that mattered.\n\n' +
    'Use exactly these headings. Under a heading with nothing in it, ' +
    'write "None stated in this section."\n\n' +
    'Timeline:\n' +
    '- [date time] Name — what happened / what they said, in order. ' +
    'Group rapid back-and-forth on one topic into one entry that still ' +
    'names each person\'s position.\n\n' +
    'Topics in detail:\n' +
    '- Topic name: who raised it and why; the key points each person ' +
    'made; any disagreement and who held which view; how it ended ' +
    '(decision, dropped, still open, or moved elsewhere).\n\n' +
    'Decisions:\n' +
    '- What was decided, who decided/agreed, and any date/time it takes ' +
    'effect. A suggestion nobody agreed to is not a decision — put it ' +
    'under Topics or Unresolved instead.\n\n' +
    'Actions:\n' +
    '- Name — exact task they agreed or were asked to do, deadline if stated.\n\n' +
    'Questions with no answer yet:\n' +
    '- Name asked: "exact question" — who it was directed at, if anyone.\n\n' +
    'Who mentioned whom:\n' +
    '- Sender → Person mentioned/asked/replied to: what was said to or ' +
    'about them, and whether they replied in this section and what they ' +
    'said. Include every directed question, request, assignment, and ' +
    'mention by name, not only @-mentions.\n\n' +
    'Numbers, money, dates and links:\n' +
    '- Every amount, price, quantity, date, deadline, account/detail, ' +
    'and link mentioned, with who mentioned it and what it was for.\n\n' +
    'Social / banter:\n' +
    '- Jokes, greetings, celebrations, teasing — one line each, clearly ' +
    'separate from serious content.\n\n' +
    'Unresolved / unclear:\n' +
    '- Anything left hanging, contradictory, or impossible to tell from ' +
    'these messages alone. Name the ambiguity instead of smoothing it over.\n\n' +
    'Messages:\n' +
    lines.join('\n')
  );
}

const FINAL_SYSTEM =
  'You write comprehensive catch-up summaries of WhatsApp group chats for ' +
  'someone who was not there. After reading your summary they must be ' +
  'able to say what happened, who said what, what was decided, what they ' +
  'personally need to do, and what is still open — without reading the ' +
  'original messages. Completeness and clarity come before brevity.\n\n' +
  SPECIFICITY_RULES;

function lengthGuidance(count) {
  if (count < 50) return 'Aim for roughly 300-500 words. Do not pad a short conversation.';
  if (count < 200) return 'Aim for roughly 600-1,000 words.';
  if (count < 1000) return 'Aim for roughly 1,000-1,800 words. A summary of this many messages that fits in a few lines is too vague — expand each topic properly.';
  return 'Aim for roughly 1,800-2,500 words if the content needs it. Do not compress thousands of messages into a short list of topic names.';
}

// Brief mode: one phone screen. Length follows substance, not count —
// 100 messages that are mostly banter must produce a shorter brief than
// 100 messages full of decisions. Hard caps below are the whole point:
// summarising must not mean reading another long message.
function briefLengthGuidance(count) {
  if (count < 50) return 'HARD LIMIT: 120-200 words total. One short phone screen.';
  if (count < 200) return 'HARD LIMIT: 180-280 words total. One phone screen — if most messages were banter/greetings, come in under this.';
  if (count < 1000) return 'HARD LIMIT: 280-450 words total.';
  return 'HARD LIMIT: 600 words total, even for thousands of messages.';
}

const BRIEF_SYSTEM =
  'You write BRIEF catch-up summaries of WhatsApp group chats: one phone ' +
  'screen that still stands on its own — who said what, who mentioned ' +
  'whom, what was decided, what is still open. Short, but never vague: ' +
  'cut whole minor topics before you cut the who/what/outcome from a ' +
  'topic you keep.\n\n' + SPECIFICITY_RULES;

function briefPrompt({ chunkSummaries, mentions, label, count, truncated, requesterName }) {
  const mentionLines = mentions.length > 0 ? mentions.map(formatMessageLine).join('\n') : 'None.';
  return (
    `Write ONE brief catch-up summary of a WhatsApp group chat (${label}, ${count} messages) from the detailed notes below. ` +
    `The person who asked is ${requesterName || 'the requester'}.\n\n${briefLengthGuidance(count)}\n\n` +
    `Detailed notes:\n${chunkSummaries.join('\n---\n')}\n\n` +
    `Messages that mention the requester:\n${mentionLines}\n\n` +
    `Use EXACTLY these sections, in this order, WhatsApp formatting only (*bold* headings, • bullets). ` +
    `No timeline, no banter section, no contributor list, no numbers section — inline a number/date only when it is decision-critical. ` +
    `If a section has nothing, write "None stated in these messages." on one line.\n\n` +
    `📋 *Brief summary* (${label} · ${count} messages${truncated ? ' · most recent ' + MAX_MESSAGES_PER_SUMMARY : ''})\n\n` +
    `*TL;DR*\n3-4 concrete lines, each naming who and what/outcome.\n\n` +
    `*Key topics*\n• Max 5 bullets. Each: Topic — who raised it, key position(s) by name, outcome (decided/dropped/still open).\n\n` +
    `*Decisions/actions*\n• Decision, or "Name — exact task, deadline if stated".\n\n` +
    `*Mentions of you*\n• Who mentioned/asked/assigned ${requesterName || 'you'}, exact ask, reply still needed or not.\n\n` +
    `*Still open*\n• Unanswered questions and unresolved items, who is waiting on whom.\n\n` +
    `End with exactly this line: _Type !more for detail, !summary full for the comprehensive version._`
  );
}

function formePrompt({ chunkSummaries, mentions, label, count, requesterName }) {
  const mentionLines = mentions.length > 0 ? mentions.map(formatMessageLine).join('\n') : 'None.';
  return (
    `Write a PERSONAL catch-up for ${requesterName || 'the requester'} from a WhatsApp group chat (${label}, ${count} messages since they last spoke). ` +
    `HARD LIMIT: 220 words. WhatsApp formatting only.\n\nDetailed notes:\n${chunkSummaries.join('\n---\n')}\n\n` +
    `Messages mentioning the requester:\n${mentionLines}\n\n` +
    `Format exactly:\n📋 *For you* (${label})\n\n*TL;DR*\nMax 3 lines: what the group mainly did, who + outcome.\n\n` +
    `*Who needs you*\n• Sender → ${requesterName || 'you'}: exact ask/question/assignment, context in a few words, "reply still needed" or what settled it. ` +
    `If nobody mentioned them, write "None stated in these messages — nobody mentioned you." and stop after TL;DR plus this line.\n\n` +
    `*Your actions*\n• Only tasks assigned to ${requesterName || 'you'}, deadline if stated, else "None stated in these messages."`
  );
}

const VIBE_SYSTEM =
  'You write short, fun vibe highlights from a WhatsApp friends group. ' +
  'Banter is labelled banter, never reported as fact or decision. ' +
  'Attribute every quote to its named sender. Never invent a quote.';

function vibePrompt(messages, label) {
  const lines = messages.map(formatMessageLine).join('\n').slice(-24000);
  return (
    `Vibe highlights from this WhatsApp group chat (${label}). HARD LIMIT: 180 words. WhatsApp formatting only.\n\n` +
    `Format exactly:\n🎉 *Vibe check* (${label})\n\n*Vibe in one line*\nOne line.\n\n` +
    `*Quote of the day*\n• Name: "exact short quote" — one line of context.\n\n` +
    `*Funniest exchange*\n• Who said what to whom, in 2-3 lines, labelled banter.\n\n` +
    `*Member spotlight*\n• Name — what they did/said that stood out, factual.\n\n` +
    `If there was no banter, say so plainly instead of inventing fun.\n\nMessages:\n${lines}`
  );
}

function finalPrompt({ chunkSummaries, mentions, contributors, label, count, truncated, requesterName }) {
  const mentionLines = mentions.length > 0
    ? mentions.map(formatMessageLine).join('\n')
    : 'None.';
  const contributorLines = contributors.length > 0
    ? contributors
        .map((c) => `• ${c.sender_name || c.sender_jid.split('@')[0]} (${c.count} messages)`)
        .join('\n')
    : 'None.';

  return (
    `Write ONE comprehensive catch-up summary of a WhatsApp group chat (${label}, ${count} messages) from the detailed notes below. ` +
    `The person who asked for this summary is ${requesterName || 'the requester'}.\n\n` +
    `${lengthGuidance(count)}\n\n` +
    `Detailed notes, in chronological order:\n${chunkSummaries.join('\n---\n')}\n\n` +
    `Messages that mention the person who asked for this summary:\n${mentionLines}\n\n` +
    `Most active contributors in this period:\n${contributorLines}\n\n` +
    `Write the summary in exactly this format, in this order. Do NOT skip a section: ` +
    `if a section genuinely has nothing, write "None stated in these messages." under it, ` +
    `so the reader knows it was checked rather than forgotten. ` +
    `Use WhatsApp formatting only (*bold* for headings, • for bullets). No markdown tables, no # headings.\n\n` +
    `📋 *Catch-up summary* (${label} · ${count} messages${truncated ? ' · showing the most recent ' + MAX_MESSAGES_PER_SUMMARY : ''})\n\n` +
    `*TL;DR*\n` +
    `5-7 concrete lines: the most important things that happened, each naming who and what. ` +
    `No vague lines — a reader who only reads this section should still know the real outcomes.\n\n` +
    `*What happened, in order*\n` +
    `• [date time] — the sequence of events, so the reader can follow how one thing led to the next.\n\n` +
    `*Main topics in detail*\n` +
    `For each topic, a bold sub-heading with the topic name, then bullets covering: who raised it and why, ` +
    `the key points each named person made, any disagreement (who vs who, over what), and the outcome — ` +
    `decided, dropped, or still open. Never reduce a topic to its name alone.\n\n` +
    `*Decisions made*\n` +
    `• What was decided — who decided/agreed, and when it takes effect if stated.\n\n` +
    `*Action items*\n` +
    `• Name — exact task, deadline if stated. Mark anything assigned to ${requesterName || 'the requester'} clearly.\n\n` +
    `*Numbers, money, dates and links*\n` +
    `• Every amount, price, date, deadline and link mentioned, with who mentioned it and what it was for.\n\n` +
    `*Unanswered questions*\n` +
    `• Name asked: "exact question" — who it was directed at, if anyone.\n\n` +
    `*Who mentioned whom*\n` +
    `• Sender → Person mentioned/asked/replied to: what was said to or about them, in enough detail that ` +
    `the reader does not need the original chat, and whether that person replied and what they said, ` +
    `or "no reply yet" if they did not. Cover every directed question, request, assignment and mention by name.\n\n` +
    `*Mentions of you*\n` +
    `• Each time someone mentioned, asked, or assigned something to ${requesterName || 'you'}: who it was, ` +
    `exactly what they said or asked, the context it was in, and whether it still needs a reply from you. ` +
    `If nobody mentioned ${requesterName || 'you'}, write "None stated in these messages." ` +
    `Do not make the caller search the chat to find where they were mentioned.\n\n` +
    `*Social / banter*\n` +
    `• Jokes, greetings and teasing in one or two lines total, kept separate from serious content.\n\n` +
    `*Still unclear / unresolved*\n` +
    `• Anything left hanging, contradictory, or not explained in the messages. Name the ambiguity plainly ` +
    `instead of guessing — this section is what stops the summary feeling ambiguous.\n\n` +
    `*Key contributors*\n` +
    `• Name (N messages), ...`
  );
}

async function extractChunkNotes(messages, config) {
  const chunkSummaries = [];
  for (const chunk of chunkMessages(messages)) {
    const notes = await callLLM(config, CHUNK_SYSTEM, chunkPrompt(chunk.map(formatMessageLine)), TOKEN_BUDGETS.chunk);
    if (notes) chunkSummaries.push(notes);
  }
  return chunkSummaries;
}

// Returns { text, brief, full, mode }. Chunk notes are extracted once;
// brief and full are separate final calls from the same notes.
// cacheFull=true generates both (extra LLM call, off by default via
// SUMMARY_CACHE_FULL in commands) so !more can serve full from cache.
async function summarizeDetailed(messages, { config, requesterName, mentions, contributors, label, mode = 'brief', cacheFull = false }) {
  if (messages.length === 0) return null;
  const truncated = messages.length >= MAX_MESSAGES_PER_SUMMARY;
  const chunkSummaries = await extractChunkNotes(messages, config);
  const base = { chunkSummaries, mentions, contributors, label, count: messages.length, truncated, requesterName };
  let brief = null; let full = null;
  if (mode === 'brief' || cacheFull) {
    brief = await callLLM(config, BRIEF_SYSTEM, briefPrompt(base), TOKEN_BUDGETS.brief);
  }
  if (mode === 'full' || cacheFull) {
    full = await callLLM(config, FINAL_SYSTEM, finalPrompt(base), TOKEN_BUDGETS.full);
  }
  return { text: mode === 'full' ? full : brief, brief, full, mode };
}

// messages: rows from the store, oldest first. Returns summary text.
// Default mode is brief (live bot); export script passes mode:'full'.
async function summarizeMessages(messages, opts) {
  const r = await summarizeDetailed(messages, opts);
  return r ? r.text : null;
}

async function summarizeForme(messages, { config, requesterName, mentions, label }) {
  if (messages.length === 0) return null;
  const chunkSummaries = await extractChunkNotes(messages, config);
  return callLLM(config, BRIEF_SYSTEM, formePrompt({
    chunkSummaries, mentions, label, count: messages.length, requesterName,
  }), TOKEN_BUDGETS.forme);
}

async function summarizeVibe(messages, { config, label }) {
  if (messages.length === 0) return null;
  return callLLM(config, VIBE_SYSTEM, vibePrompt(messages, label), TOKEN_BUDGETS.vibe);
}

module.exports = {
  summarizeMessages,
  summarizeDetailed,
  summarizeForme,
  summarizeVibe,
  MAX_MESSAGES_PER_SUMMARY,
  // Exported for tests / prompt inspection; not used by the bot at runtime.
  _chunkPrompt: chunkPrompt,
  _finalPrompt: finalPrompt,
  _briefPrompt: briefPrompt,
  _formePrompt: formePrompt,
  _vibePrompt: vibePrompt,
  _briefLengthGuidance: briefLengthGuidance,
  _formatMessageLine: formatMessageLine,
  _chunkMessages: chunkMessages,
  _buildLlmBody: buildLlmBody,
  _tokenBudgets: TOKEN_BUDGETS,
};
