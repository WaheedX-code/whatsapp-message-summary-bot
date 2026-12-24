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
const TOKEN_BUDGETS = {
  chunk: 4000, brief: 4000, full: 6000, forme: 3000, vibe: 2500,
  verifyBrief: 4000, verifyFull: 6000, shortenBrief: 4000,
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatTime(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  // Date included: a bare "09:34" is ambiguous when a summary spans days.
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${hh}:${mm}`;
}

function formatMessageLine(m) {
  const name = m.sender_name || (m.sender_jid || '').split('@')[0] || 'Unknown';
  // Keep long messages largely intact — they usually carry the detail.
  const raw = String(m.text || '');
  const text = raw.length > 1200 ? raw.slice(0, 1200) + '… [truncated]' : raw;
  // Media marker: a caption alone reads like typed text; the reader of
  // the notes must know an image/voice note was shared, and by whom.
  // Voice transcripts already carry a [voice note] prefix in text.
  const media = m.media_type && m.media_type !== 'text' && !text.startsWith('[voice note]')
    ? `[${m.media_type}] ` : '';
  // Reply context: without this, "yes, agreed" loses who asked what.
  let reply = '';
  if (m.quoted_text) {
    const q = String(m.quoted_text).length > 200
      ? String(m.quoted_text).slice(0, 200) + '…' : String(m.quoted_text);
    reply = m.quoted_sender_name
      ? ` (replying to ${m.quoted_sender_name}: "${q}")`
      : ` (replying to: "${q}")`;
  }
  return `[${formatTime(m.timestamp)}] ${name}${reply}: ${media}${text}`;
}

// Lines for one chunk, with the tail of the previous chunk repeated as
// labelled context so a thread crossing the boundary keeps its start.
// Context lines must not be re-counted as new events.
function buildChunkLines(chunk, previousChunk) {
  const lines = [];
  if (previousChunk && previousChunk.length) {
    lines.push('CONTEXT ONLY (end of previous section, for thread continuity — do not report these again as new):');
    for (const m of previousChunk.slice(-3)) lines.push(formatMessageLine(m));
    lines.push('NEW MESSAGES IN THIS SECTION:');
  }
  for (const m of chunk) lines.push(formatMessageLine(m));
  return lines;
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
  'the unresolved section instead of leaving the reader to guess.\n' +
  '- Reply context in the input looks like: Name (replying to Other: ' +
  '"quoted text"): message. Use it to state who was answering whom and ' +
  'what question or proposal the reply settles. A bare "yes/agreed/ok" ' +
  'must be reported as agreement with the quoted thing, by name.\n' +
  '- Understand Nigerian Pidgin and informal Nigerian English on its ' +
  'own terms (abeg = please, no wahala = no problem, make we = let us, ' +
  'dey = is/are, fit = can/may, o/oo = emphasis, gist = news/chat). ' +
  'Report the meaning and tone faithfully; do not sanitise it into ' +
  'formal claims, do not treat teasing as a literal accusation, and ' +
  'keep a short Pidgin quote when the wording carries the joke or ' +
  'the seriousness. If a Pidgin phrase is genuinely ambiguous, say so.\n' +
  '- Track value changes, not just values. When a price/amount/figure ' +
  'is negotiated or corrected, report the progression (first quoted, ' +
  'countered, final agreed) and label superseded figures as no longer ' +
  'current. The reader must never be left thinking an old price is ' +
  'the price. State money direction: who pays whom, who has paid, ' +
  'who still owes, and the deadline.\n' +
  '- Give the reason behind a decision or rejection when stated ' +
  '("school field ruled out because repairs lock the gate"), not only ' +
  'the outcome. A decision without its reason reads like a guess.\n' +
  '- Rank by importance, not by volume: what needs the requester, ' +
  'decisions, actions, deadlines and money first; unresolved ' +
  'disagreements next; background topics after; banter last and ' +
  'briefest. Ten joke messages never outrank one decision.\n' +
  '- MONEY SEMANTICS — never infer them. A total is not per-person ' +
  'and a per-person amount is not a total: write "each" / "per ' +
  'person" ONLY when the messages explicitly say each/per person/' +
  'everyone pays that amount. Deposit, contribution, balance and ' +
  'full price are different things; never rename one as another. ' +
  'For every money item state, in one place: total or per-person ' +
  'exactly as stated, who pays whom, amount, deadline, and paid/' +
  'owed status per named person. Sanity-check the arithmetic: if ' +
  'named parts already equal or exceed a stated total, do not ' +
  'present another person as owing that same total — report the ' +
  'figures as stated and flag the conflict as unclear.\n' +
  '- When a figure was negotiated or corrected, give the compact ' +
  'progression in one phrase (first figure → counter-figure → ' +
  'final figure + reason), with superseded figures labelled as ' +
  'superseded. Omitting the progression hides how the final ' +
  'figure was reached.\n' +
  '- A disagreement needs BOTH positions with their quantities/' +
  'reasons and who holds each, plus what would settle it and who ' +
  'is checking. One side alone is a flattened summary. Pattern: ' +
  '"Chidi proposed buying 30 litres of diesel themselves and insisted ' +
  'on vendor confirmation; Funmi countered that the vendor said diesel ' +
  'was included; Tunde is checking" — never flatten that to "Chidi ' +
  'asked if diesel is covered". A proposal with a quantity is a ' +
  'position, not a question. A claimed inclusion is not a confirmed ' +
  'one: write "vendor said included, unconfirmed" — never "diesel is ' +
  'included" — unless the messages confirm it.\n' +
  '- Banter present in the messages gets exactly one labelled ' +
  'banter line in a brief, at most 12 words, naming who teased whom ' +
  'about what (pattern: "Banter: Bola teased Chidi about United ' +
  'losing; Chidi replied Arsenal will cry") — never reported as ' +
  'fact, never omitted entirely, never expanded, and never vague ' +
  '("United/Arsenal jokes" says nothing).\n' +
  '- Keep source markers: a point that came from a [voice note] ' +
  'transcript is attributed as "Name [voice note]: ..." so the ' +
  'reader knows it was spoken, not typed.';

const CHUNK_SYSTEM =
  'You extract detailed, factual notes from a WhatsApp group chat for a ' +
  'later summary. You are not writing the final summary and you must not ' +
  'compress away detail — losing a name, number, or outcome here means ' +
  'the final summary cannot recover it.\n\n' +
  SPECIFICITY_RULES;

function chunkPrompt(lines) {
  return (
    'Extract detailed notes from this section of a WhatsApp group chat. ' +
    'Organise by THREAD/TOPIC, not as a flat message list: a reader of ' +
    'your notes must see each conversation thread whole — who started ' +
    'it, what each person wanted, how positions moved, and where it ' +
    'landed. Be thorough: losing a name, number, reason or outcome ' +
    'here means the final summary cannot recover it.\n\n' +
    'Use exactly these headings. Under a heading with nothing in it, ' +
    'write "None stated in this section."\n\n' +
    'Threads / topics:\n' +
    '- Topic name: who raised it and why (their intent); each named ' +
    'person\'s position/stance and reason; replies that settle a ' +
    'question (who answered whom, with what answer); any value change ' +
    'in order (first figure → counter → final, superseded labelled); ' +
    'how the thread ended: decided (with reason), dropped, still open ' +
    '(waiting on whom), or moved elsewhere. Keep one thread together ' +
    'even if other topics interleaved with it.\n\n' +
    'Decisions:\n' +
    '- What was decided, who decided/agreed, the reason given, and any ' +
    'date/time it takes effect. A suggestion nobody agreed to is not a ' +
    'decision — put it under Threads or Unresolved instead.\n\n' +
    'Actions:\n' +
    '- Name — exact task they agreed or were asked to do, for whom, ' +
    'deadline if stated, and whether they accepted or have not replied.\n\n' +
    'Questions with no answer yet:\n' +
    '- Name asked Person: "exact question" — context in a few words. ' +
    'Include questions to someone absent/silent; mark "no reply in ' +
    'this section". A question answered later in the section belongs ' +
    'in its thread with the answer, not here.\n\n' +
    'Who mentioned whom:\n' +
    '- Sender → Person mentioned/asked/replied to: what was said to or ' +
    'about them, and whether they replied in this section and what they ' +
    'said. Include every directed question, request, assignment, and ' +
    'mention by name, not only @-mentions.\n\n' +
    'Numbers, money, dates and links:\n' +
    '- Every amount, price, quantity, date, deadline and link, with who ' +
    'mentioned it, what it was for, money direction (who pays/paid/' +
    'owes whom), and current status: final/current or superseded by ' +
    'a later figure (name the replacement). Record money semantics ' +
    'exactly: total vs each/per-person (each only if explicitly ' +
    'stated), deposit vs contribution vs balance, recipient, ' +
    'deadline, paid/owed per person, and whether named parts add ' +
    'up to the stated total. Record the full negotiation ' +
    'progression with who proposed each figure. Mark points sourced ' +
    'from a [voice note] transcript as voice-note sourced.\n\n' +
    'Social / banter:\n' +
    '- Jokes, greetings, celebrations, teasing — one line each, who ' +
    'teased whom about what, clearly separate from serious content. ' +
    'Pidgin banter keeps its flavour in a short quote.\n\n' +
    'Unresolved / unclear:\n' +
    '- Anything left hanging, contradictory, or impossible to tell from ' +
    'these messages alone: who is waiting on whom, what exactly is ' +
    'unknown. Name the ambiguity instead of smoothing it over.\n\n' +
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

// Brief mode: one phone screen. Length follows SUBSTANCE DENSITY,
// not just count: 100 banter messages must produce a shorter brief
// than 100 messages full of decisions, money and questions — and a
// dense 100 may use the top of the range so nuance survives. Hard
// caps remain: summarising must not mean reading another long message.
function densityScore(messages) {
  const msgs = messages || [];
  if (!msgs.length) return 0;
  let signals = 0;
  const speakers = new Set();
  for (const m of msgs) {
    const t = String(m.text || '');
    speakers.add(m.sender_jid || m.sender_name || '');
    if (/\?/.test(t)) signals += 1;                                   // questions
    if (/₦|NGN|naira|\b\d{1,3}(,\d{3})+\b|\b\d+k\b/i.test(t)) signals += 1.5; // money/figures
    if (/\b(decided|agreed|deadline|before|deposit|pay|paid|owe|book|confirm|please|need|must|tomorrow)\b/i.test(t)) signals += 1;
    if (t.length > 180) signals += 0.5;                               // substantive length
    if (m.quoted_text) signals += 0.5;                                // threaded replies
  }
  // Signals per message, lightly boosted by speaker spread.
  return signals / msgs.length + Math.min(speakers.size, 8) * 0.02;
}

function briefWordRange(count, density = 0.5) {
  const base = count < 50 ? [120, 200]
    : count < 200 ? [180, 280]
    : count < 1000 ? [280, 450]
    : [450, 600];
  const d = Number.isFinite(Number(density)) ? Number(density) : 0.5;
  // Low substance (mostly banter/greetings): shrink toward 70%.
  // High substance (decisions/money/questions dense): allow +15%,
  // still capped so a brief never becomes the long message it replaces.
  const scale = d < 0.25 ? 0.7 : d < 0.45 ? 0.9 : d < 1.1 ? 1.0 : 1.15;
  const round10 = (n) => Math.round(n / 10) * 10;
  const low = Math.max(80, round10(base[0] * scale));
  const high = Math.min(count < 50 ? 200 : count < 200 ? 320 : 650, Math.max(120, low + 40, round10(base[1] * scale)));
  return [low, high];
}

function briefLengthGuidance(count, density = 0.5) {
  const [low, high] = briefWordRange(count, density);
  const d = Number.isFinite(Number(density)) ? Number(density) : 0.5;
  const substance = d < 0.25
    ? ' Most of these messages are light (banter/greetings) — come in at or under the low end; do not pad.'
    : d >= 1.1
      ? ' These messages are dense with decisions/money/questions — use the full range so outcomes and reasons survive.'
      : '';
  if (count < 50) return `HARD LIMIT: ${low}-${high} words total, never above ${high}. One short phone screen. Count roughly as you write; cut repetition before cutting facts.${substance}`;
  if (count < 200) return `HARD LIMIT: ${low}-${high} words total, never above ${high}. One phone screen. Count roughly as you write; cut repetition before cutting facts.${substance}`;
  if (count < 1000) return `HARD LIMIT: ${low}-${high} words total.${substance}`;
  return `HARD LIMIT: ${high} words total, even for thousands of messages.${substance}`;
}

const BRIEF_SYSTEM =
  'You write BRIEF catch-up summaries of WhatsApp group chats: one phone ' +
  'screen that still stands on its own — who said what, who mentioned ' +
  'whom, what was decided, what is still open. Short, but never vague: ' +
  'cut whole minor topics before you cut the who/what/outcome from a ' +
  'topic you keep.\n\n' + SPECIFICITY_RULES;

function briefPrompt({ chunkSummaries, mentions, label, count, truncated, requesterName, density = 0.5 }) {
  const mentionLines = mentions.length > 0 ? mentions.map(formatMessageLine).join('\n') : 'None.';
  const [low, high] = briefWordRange(count, density);
  const who = requesterName || 'the requester';
  const maxBullets = count < 50 ? 6 : count < 200 ? 7 : 9;
  return (
    `Write ONE brief catch-up summary of a WhatsApp group chat (${label}, ${count} messages) from the detailed notes below. ` +
    `The person who asked is ${who}.

${briefLengthGuidance(count, density)}

` +
    `Detailed notes:
${chunkSummaries.join('\n---\n')}

` +
    `Messages that mention the requester:
${mentionLines}

` +
    `ANTI-REPETITION RULE (this is where briefs fail): each fact, figure and outcome appears ONCE in detail. ` +
    `The TL;DR may name the headline outcome, but no section restates another section. There are deliberately ` +
    `only three sections — do not add Decisions/actions, Mentions of you or Still open sections, because on a ` +
    `small chat they only repeat What happened.

` +
    `Use EXACTLY these three sections, in this order, WhatsApp formatting only (*bold* headings, • bullets). ` +
    `No timeline, no contributor list, no numbers section — inline a number/date only when it is decision-critical. ` +
    `Banter gets exactly one labelled bullet inside What happened, never a section of its own.

` +
    `📋 *Brief summary* (${label} · ${count} messages${truncated ? ' · most recent ' + MAX_MESSAGES_PER_SUMMARY : ''})

` +
    `*TL;DR*
MAX 2 lines, about 45 words. First line answers "what needs ${who}?" using ONLY items explicitly ` +
    `directed to ${who}: a mention, question or assignment addressed to them by name. A group open item owned by ` +
    `someone else is NOT ${who}'s task — never write "you need to follow up on X" unless X was assigned to ${who}. ` +
    `If nothing was directed to them, write "Nothing needs you from these messages." ` +
    `Second line: the single biggest outcome, naming who, what, and the final figure/date. No deposit breakdowns, no topic list here.

` +
    `*What happened*
• Max ${maxBullets} bullets, most important first (decisions/money/deadlines before background). This section carries ALL the detail ONCE, ` +
    `including next actions inline with owner + deadline — there is no separate actions section to repeat them in. ` +
    `Each bullet: Topic — who raised it, key position(s) by name with reasons, outcome (decided because…/dropped/still open waiting on whom). ` +
    `Negotiated figures: compact progression in one phrase (first → counter → final + reason, superseded labelled). ` +
    `Disagreements: BOTH positions with quantities/reasons, who holds each, what settles it, who is checking — ` +
    `pattern: "Chidi proposed buying 30 litres of diesel themselves and insisted on vendor confirmation; Funmi countered the vendor said diesel was included; Tunde is checking." ` +
    `Money in ONE compact bullet: "Deposit ₦<total> total to <recipient> by <deadline> — <Name> paid ₦<x> confirmed; <Name> owes ₦<y>, pays <date>; <Name> unpaid (<reason>)." ` +
    `Write "each/per person" only if the notes explicitly say so; deposit/contribution/balance are not interchangeable. ` +
    `A point from a voice note keeps its marker: "Name [voice note]: ...".
` +
    `• Banter: one labelled bullet only, at most 12 words, if banter exists — who teased whom about what ` +
    `(pattern: "Banter: Bola teased Chidi about United losing; Chidi replied Arsenal will cry"). ` +
    `Never vague ("United/Arsenal jokes"), never as fact. Omit this bullet if there was no banter.

` +
    `*Needs you / Still open*
• One short line per item, and ONLY items that need ${who} or are genuinely unresolved. ` +
    `Requester items first, written "You: <Name> → ${who}: <exact ask>, reply still needed" (or the assigned task + deadline). ` +
    `Then group open items, written "Open: <topic> — waiting on <Name> to <action>". ` +
    `Do not restate figures, dates or outcomes already given in What happened; refer to the topic by name only. ` +
    `If an item's pending status is already clear from What happened and it needs nobody new, omit it here. ` +
    `If nothing needs ${who} and nothing is unresolved, write "None stated in these messages." on one line.

` +
    `Before finishing, count your words: you must be within ${low}-${high}, never above ${high}. If over, cut repeated facts first, then minor topics — never cut who/what/outcome, final figures, or who-asked-whom.
` +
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
    `First line answers "what needs ${requesterName || 'you'}?" — exact asks/actions waiting on them, or "Nothing needs you from these messages." ` +
    `Then 4-6 concrete lines ranked by importance: decisions, money, deadlines, unresolved disagreements — each naming who, what, and final figure/date. ` +
    `No vague lines — a reader who only reads this section should still know the real outcomes and what is still open.\n\n` +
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
    `• Every amount, price, date, deadline and link, with who mentioned it, what it was for, money direction (who pays/paid/owes whom), and status: final/current, or superseded by which later figure.\n\n` +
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
  const chunks = chunkMessages(messages);
  for (let i = 0; i < chunks.length; i++) {
    const notes = await callLLM(
      config, CHUNK_SYSTEM,
      chunkPrompt(buildChunkLines(chunks[i], i > 0 ? chunks[i - 1] : null)),
      TOKEN_BUDGETS.chunk
    );
    if (notes) chunkSummaries.push(notes);
  }
  return chunkSummaries;
}

// ---- Self-check pass ----
// A draft summary is checked against the chunk notes before anyone
// sees it: missing decisions/actions/numbers/names, invented facts,
// vague filler, dangling pronouns, unanswered who-asked-whom. This is
// the pass that stops "summary is worse than scrolling": gaps are
// fixed from the notes, not left for the reader to discover.
// Cost/latency: one extra LLM call. For briefs it runs only when the
// notes actually contain decisions/actions/numbers/questions (or the
// draft fails the deterministic lint) — a banter-only brief does not
// pay for verification. Full summaries always self-check (they are
// the comprehensive record). SUMMARY_SELF_CHECK=0 disables.
const VAGUE_FILLER = [
  /various topics were discussed/i,
  /members shared (their )?(opinions|thoughts)/i,
  /there was a discussion about/i,
  /some people (agreed|said|felt)/i,
  /several (topics|issues) (were|came up)/i,
  /the group discussed/i,
];
function lintSummary(text) {
  const issues = [];
  const t = String(text || '');
  for (const re of VAGUE_FILLER) if (re.test(t)) issues.push(`vague filler: ${re.source}`);
  if (/(he|she|they) (said|agreed|will|would|asked)/i.test(t) &&
      !/[A-Z][a-z]+ (said|agreed|will|would|asked)/.test(t)) {
    issues.push('possible dangling pronoun attribution');
  }
  return issues;
}
function wordCount(text) {
  return String(text || '').split(/\s+/).filter(Boolean).length;
}
// Deterministic brief lint: length ceiling + repeated figures.
// Live failures (23 Dec 2026): 260 then 313 words for 23 messages —
// the second run's self-check revision made the draft LONGER, because
// five brief sections each restated the same facts. Prompt rules alone
// do not hold, so length is code-enforced after draft and revision
// (enforceBriefLength below): an over-ceiling brief is shortened, and
// a revision longer than an over-ceiling draft is rejected.
function briefLint(text, count, density = 0.5) {
  const issues = lintSummary(text);
  const t = String(text || '');
  if (Number.isFinite(Number(count)) && Number(count) > 0) {
    const [low, high] = briefWordRange(Number(count), density);
    const words = wordCount(t);
    if (words > high) {
      issues.push(`brief too long: ${words} words, ceiling ${high} (range ${low}-${high}) — shorten to range, cut repetition first`);
    }
  }
  // Same money figure stated 3+ times = section repetition.
  const amounts = {};
  const re = /(?:₦|NGN\s*)?(\d{1,3}(?:,\d{3})+|\d{4,}|\d+(?:\.\d+)?k)\b/gi;
  let m;
  while ((m = re.exec(t)) !== null) {
    let v = m[1].toLowerCase().replace(/,/g, '');
    if (v.endsWith('k')) v = String(Math.round(parseFloat(v) * 1000));
    if (Number(v) >= 1000) amounts[v] = (amounts[v] || 0) + 1;
  }
  for (const [v, n] of Object.entries(amounts)) {
    if (n > 2) issues.push(`figure ${v} repeated ${n} times — each fact at most twice (TL;DR + one section)`);
  }
  return issues;
}
// Third live failure (23 Dec 2026): length enforcement worked
// (213 -> 211 -> 182 words) but the shorten pass dropped the banter
// line entirely, even though the shorten prompt listed it as
// must-keep. Prompt wording alone does not hold, so banter presence
// is checked deterministically after shortening and repaired once.
function notesIndicateBanter(chunkSummaries) {
  const notes = (chunkSummaries || []).join('\n');
  // Chunk notes always carry a "Social / banter:" heading; only its
  // content counts, and "None stated" means there was no banter.
  const section = notes.match(/Social \/ banter:\s*\n([\s\S]*?)(?:\n[A-Z][^\n]{0,60}:\s*\n|$)/);
  if (section) {
    const body = section[1].trim();
    return body.length > 0 && !/^none stated/i.test(body);
  }
  return /\b(banter|teased|teasing)\b/i.test(notes);
}
function hasBanterLine(text) {
  // Bold/dash variants seen live: "- **Banter** – Bola teased..." (en dash),
  // "• Banter: ...", "*Banter* — ...". The en dash was the false negative
  // that logged hasBanter=false on a summary containing the banter line.
  return /(^|\n)\s*[-•*]?\s*\*{0,2}\s*banter\s*\*{0,2}\s*[:\u2010-\u2015-]/i.test(String(text || ''));
}
function banterMissing(text, chunkSummaries) {
  return notesIndicateBanter(chunkSummaries) && !hasBanterLine(text);
}
function notesAreSubstantive(chunkSummaries) {
  const notes = (chunkSummaries || []).join('\n');
  return /(₦|NGN|naira|\b\d{1,3}(,\d{3})+\b|deadline|decided|agreed|action|asked|owe|paid|deposit)/i.test(notes);
}
function shouldSelfCheck({ mode, chunkSummaries, draft, count, density, env = process.env }) {
  const v = String((env && env.SUMMARY_SELF_CHECK) || '').trim();
  if (/^(0|false|no|off)$/i.test(v)) return false;
  if (!draft) return false;
  if (mode === 'full') return true;
  return notesAreSubstantive(chunkSummaries) || briefLint(draft, count, density).length > 0;
}
function verifyPrompt({ draft, chunkSummaries, mode, requesterName, count, density }) {
  return (
    `You are verifying a draft ${mode} WhatsApp summary against the detailed notes it was written from. ` +
    `The requester is ${requesterName || 'the requester'}.\n\n` +
    `Check ONLY for these failures:\n` +
    `1. Missing: a decision, action, deadline, final money figure, or directed question to the requester that is in the notes but absent from the draft.\n` +
    `2. Invented: any name, number, date, decision or outcome in the draft that is not in the notes.\n` +
    `3. Stale figure presented as current when the notes show it was superseded/negotiated to a final value.\n` +
    `4. Vague filler or dangling pronouns (he/she/they/it with no named person) instead of who did what.\n` +
    `5. A question/mention with no who-asked-whom or no reply status where the notes give one.\n` +
    `6. Banter/Pidgin teasing reported as a serious fact or decision, or a serious point dismissed as banter.\n` +
    `7. TL;DR does not say what needs the requester (or that nothing does), OR it assigns the requester a task that was never directed to them. Needs-you items come ONLY from mentions/questions/assignments explicitly addressed to the requester by name; a group open item owned by someone else (e.g. Tunde checking diesel) must never become "you need to follow up".\n` +
    `8. Money semantics invented: a total written as "each/per person" (or the reverse) without the notes saying so; deposit/contribution/balance renamed; recipient, deadline or paid/owed status wrong; named parts that do not add up to the stated total presented as if they do.\n` +
    `9. Repetition (brief): the same fact/figure/outcome in more than two places, TL;DR longer than 2 lines/about 45 words, Needs you / Still open restating figures/dates/outcomes already in What happened, or extra brief sections beyond TL;DR, What happened, Needs you / Still open.\n` +
    `10. Negotiated figure with no compact progression (first → counter → final + reason), or a disagreement giving only one side / dropping a quantity one side named. Pattern: "Chidi proposed buying 30 litres of diesel themselves and insisted on vendor confirmation; Funmi countered the vendor said diesel was included; Tunde is checking" — flattening a proposal+quantity into "asked if covered" is a failure.\n` +
    `11. Banter present in the notes but omitted entirely from a brief, vague ("United/Arsenal jokes" with no who-teased-whom), longer than one labelled line of about 12 words, or reported as fact; a voice-note point that lost its [voice note] source marker.\n` +
    (mode === 'brief' && Number(count) > 0
      ? `12. Length: this draft is ${wordCount(draft)} words; the ceiling is ${briefWordRange(Number(count), density)[1]} words (range ${briefWordRange(Number(count), density).join('-')}). If over the ceiling, the corrected summary MUST be within range — cut repeated facts first, then minor topics, keeping decisions, final figures, who-asked-whom and still-open items.\n`
      : '') +
    `\n` +
    `If the draft has NONE of these failures, reply with exactly: OK\n` +
    `If it has any, reply with the FULL corrected summary only — same format, same sections, same length limit — ` +
    `fixing every failure from the notes, inventing nothing. No explanation, no preamble.\n\n` +
    `Detailed notes:\n${(chunkSummaries || []).join('\n---\n')}\n\nDraft summary:\n${draft}`
  );
}
function parseSelfCheckResult(result, draft) {
  const t = String(result || '').trim();
  if (!t || /^OK\.?$/i.test(t)) return { text: draft, revised: false };
  // Accept a revision only if it still looks like the summary (has a
  // bold section heading); otherwise keep the draft rather than
  // replacing it with verifier chatter.
  if (/\*[^*]{2,60}\*/.test(t) && t.length > 80) return { text: t, revised: true };
  return { text: draft, revised: false };
}
// ---- Code-enforced brief length ----
// Second live failure (23 Dec 2026): the self-check revision grew a
// brief to 313 words for 23 messages. A prompt ceiling is a request,
// not a guarantee, so word count is checked in code after the draft
// AND after any revision. An over-ceiling brief gets a dedicated
// shorten call; a revision that is longer than an over-ceiling draft
// is rejected, never shipped.
function isSummaryLike(text) {
  const t = String(text || '').trim();
  return t.length > 80 && /\*[^*]{2,60}\*/.test(t);
}
// Pure choice between a draft and a candidate revision/shortening.
// Returns { text, accepted, reason, draftWords, revisedWords }.
function chooseShorterValid(draft, revised, ceiling) {
  const draftWords = wordCount(draft);
  const revisedWords = wordCount(revised);
  const reject = (reason) => ({ text: draft, accepted: false, reason, draftWords, revisedWords });
  if (!isSummaryLike(revised)) return reject('revision is not summary-like');
  if (draftWords > ceiling) {
    // Over ceiling: only a strictly shorter revision may replace it.
    if (revisedWords >= draftWords) return reject('revision longer than over-ceiling draft');
    return {
      text: revised, accepted: true,
      reason: revisedWords <= ceiling ? 'revision within ceiling' : 'revision shorter, still over ceiling',
      draftWords, revisedWords,
    };
  }
  // Draft already within ceiling: a revision may be longer only up
  // to the ceiling (accuracy fixes), never beyond it.
  if (revisedWords > ceiling) return reject('revision over ceiling');
  return { text: revised, accepted: true, reason: 'revision within ceiling', draftWords, revisedWords };
}
function shortenPrompt({ draft, chunkSummaries, requesterName, count, density, ceiling }) {
  const [low] = briefWordRange(Number(count), density);
  const target = Math.max(low, ceiling - 20);
  return (
    'Shorten this brief WhatsApp summary. It is ' + wordCount(draft) + ' words; ' +
    'the HARD ceiling is ' + ceiling + ' words and your target is about ' + target + ' words. ' +
    'Reply with the shortened summary only — no explanation, no preamble.\n\n' +
    'Keep EXACTLY the three brief sections: *TL;DR* (max 2 lines), *What happened*, ' +
    '*Needs you / Still open*, plus the 📋 header line and the final _Type !more..._ line.\n' +
    'Cut in this order: repeated facts/figures first, then restated outcomes, then minor topics. ' +
    'Never cut: what needs ' + (requesterName || 'the requester') + ' (only items explicitly directed to them), ' +
    'decisions with reasons, final figures with negotiation progression, money total/recipient/deadline/' +
    'paid-owed status, both sides of a disagreement with quantities, who-asked-whom with reply status, ' +
    'still-open items and who is waiting on whom, and [voice note] source markers. ' +
    'MUST-KEEP, never cut to save words: the one labelled banter line (who teased whom about what, max 12 words) ' +
    'whenever the notes show banter — if the draft lost it, restore it from the notes; both sides of a ' +
    'disagreement with quantities; the negotiation progression; money total/recipient/deadline/paid-owed ' +
    'status; and the requester ask. Cut repetition and minor topics instead. ' +
    'Invent nothing; use the notes for must-keep facts.\n\n' +
    'Detailed notes (must-keep facts):\n' + (chunkSummaries || []).join('\n---\n') +
    '\n\nOverlong brief to shorten:\n' + draft
  );
}
async function enforceBriefLength(config, { text, chunkSummaries, requesterName, count, density }) {
  const ceiling = briefWordRange(Number(count), density)[1];
  let current = text;
  console.log('Brief word counts: draft=' + wordCount(current) + ' ceiling=' + ceiling);
  for (let attempt = 0; attempt < 2 && wordCount(current) > ceiling; attempt++) {
    let candidate;
    try {
      candidate = await callLLM(
        config,
        'You shorten WhatsApp brief summaries to a hard word ceiling without losing who/what/outcome. You reply with the shortened summary only.',
        shortenPrompt({ draft: current, chunkSummaries, requesterName, count, density, ceiling }),
        TOKEN_BUDGETS.shortenBrief
      );
    } catch (err) {
      console.error('Brief shorten call failed, keeping current text:', err.message);
      break;
    }
    const choice = chooseShorterValid(current, candidate, ceiling);
    console.log(
      'Brief shorten attempt ' + (attempt + 1) + ': draft=' + choice.draftWords +
      ' revised=' + choice.revisedWords + ' accepted=' + choice.accepted + ' (' + choice.reason + ')'
    );
    if (choice.accepted) current = choice.text;
    // Rejected (longer/invalid): loop retries the shorten once with
    // the same overlong text; accepted-but-still-over also retries.
  }
  console.log('Brief word counts: final=' + wordCount(current) + ' ceiling=' + ceiling);
  return current;
}

function repairBanterPrompt({ draft, chunkSummaries, ceiling }) {
  return (
    'This brief WhatsApp summary lost its banter line. The notes show banter, ' +
    'but the summary has no labelled banter bullet. Reply with the FULL corrected ' +
    'summary only — no explanation, no preamble.\n\n' +
    'Add exactly one bullet inside *What happened*, at most 12 words, in the form ' +
    '"• Banter: <Name> teased <Name> about <topic>; <Name> replied <short reply>" — ' +
    'using only who teased whom from the notes, inventing nothing. Keep every other ' +
    'fact, figure, section and line as it is. The summary is ' + wordCount(draft) +
    ' words and must stay at or under ' + ceiling + ' words: if adding the banter ' +
    'line would exceed the ceiling, compress repeated or minor wording elsewhere — ' +
    'never drop decisions, final figures, money status, disagreement sides, the ' +
    'negotiation progression, or the requester ask.\n\n' +
    'Detailed notes:\n' + (chunkSummaries || []).join('\n---\n') +
    '\n\nSummary to repair:\n' + draft
  );
}
// One repair call, only when banter is deterministically missing.
// Accepted only if the result is summary-like, has the banter line,
// and stays within the ceiling; otherwise the original is kept and
// the omission is logged, never silently shipped as success.
async function repairMissingBanter(config, { text, chunkSummaries, count, density }) {
  if (!banterMissing(text, chunkSummaries)) return text;
  const ceiling = briefWordRange(Number(count), density)[1];
  console.log(
    'Brief banter line missing after shorten/self-check: words=' + wordCount(text) +
    ' ceiling=' + ceiling + ' — attempting one repair call'
  );
  try {
    const candidate = await callLLM(
      config,
      'You repair WhatsApp brief summaries by restoring a missing banter line from source notes. You reply with the corrected summary only.',
      repairBanterPrompt({ draft: text, chunkSummaries, ceiling }),
      TOKEN_BUDGETS.verifyBrief
    );
    const ok = isSummaryLike(candidate) && hasBanterLine(candidate) && wordCount(candidate) <= ceiling;
    console.log(
      'Brief banter repair: candidateWords=' + wordCount(candidate) +
      ' hasBanter=' + hasBanterLine(candidate) + ' accepted=' + ok
    );
    return ok ? candidate : text;
  } catch (err) {
    console.error('Brief banter repair failed, keeping current text:', err.message);
    return text;
  }
}

async function selfCheck(config, { draft, chunkSummaries, mode, requesterName, count, density }) {
  if (!shouldSelfCheck({ mode, chunkSummaries, draft, count, density })) return draft;
  try {
    const budget = mode === 'full' ? TOKEN_BUDGETS.verifyFull : TOKEN_BUDGETS.verifyBrief;
    const result = await callLLM(
      config,
      'You verify WhatsApp summaries against source notes. You reply OK or a corrected summary, nothing else.',
      verifyPrompt({ draft, chunkSummaries, mode, requesterName, count, density }),
      budget
    );
    const parsed = parseSelfCheckResult(result, draft);
    if (mode === 'brief' && parsed.revised) {
      // A revision may fix accuracy, but it may not grow an
      // over-ceiling brief or push a within-ceiling brief over it.
      const ceiling = briefWordRange(Number(count), density)[1];
      const choice = chooseShorterValid(draft, parsed.text, ceiling);
      console.log(
        `Summary self-check brief: draft=${choice.draftWords} revised=${choice.revisedWords} ` +
        `ceiling=${ceiling} accepted=${choice.accepted} (${choice.reason}) final=${wordCount(choice.text)}`
      );
      return choice.text;
    }
    if (parsed.revised) console.log(`Summary self-check revised the ${mode} draft.`);
    return parsed.text;
  } catch (err) {
    // Verification must never kill a summary that already exists.
    console.error('Summary self-check failed, keeping draft:', err.message);
    return draft;
  }
}

// Returns { text, brief, full, mode }. Chunk notes are extracted once;
// brief and full are separate final calls from the same notes.
// cacheFull=true generates both (extra LLM call, off by default via
// SUMMARY_CACHE_FULL in commands) so !more can serve full from cache.
async function summarizeDetailed(messages, { config, requesterName, mentions, contributors, label, mode = 'brief', cacheFull = false }) {
  if (messages.length === 0) return null;
  const truncated = messages.length >= MAX_MESSAGES_PER_SUMMARY;
  const chunkSummaries = await extractChunkNotes(messages, config);
  const base = { chunkSummaries, mentions, contributors, label, count: messages.length, truncated, requesterName, density: densityScore(messages) };
  let brief = null; let full = null;
  if (mode === 'brief' || cacheFull) {
    brief = await callLLM(config, BRIEF_SYSTEM, briefPrompt(base), TOKEN_BUDGETS.brief);
    // Shorten BEFORE the self-check when over ceiling, so verification
    // judges the text that will actually ship; then enforce again in
    // case a self-check revision grew it. Code-enforced ceiling runs
    // even if SUMMARY_SELF_CHECK=0: length is a delivery guarantee,
    // and it only calls the LLM when the brief is actually over.
    // Latency: at most one extra call versus the old order, and only
    // on over-ceiling briefs; the banter repair below adds one call
    // only when banter is deterministically missing.
    brief = await enforceBriefLength(config, { text: brief, chunkSummaries, requesterName, count: messages.length, density: base.density });
    brief = await selfCheck(config, { draft: brief, chunkSummaries, mode: 'brief', requesterName, count: messages.length, density: base.density });
    brief = await enforceBriefLength(config, { text: brief, chunkSummaries, requesterName, count: messages.length, density: base.density });
    // Third live failure: the shorten pass dropped the banter line.
    // Deterministic check after all length work; repair once.
    brief = await repairMissingBanter(config, { text: brief, chunkSummaries, count: messages.length, density: base.density });
  }
  if (mode === 'full' || cacheFull) {
    full = await callLLM(config, FINAL_SYSTEM, finalPrompt(base), TOKEN_BUDGETS.full);
    full = await selfCheck(config, { draft: full, chunkSummaries, mode: 'full', requesterName, count: messages.length, density: base.density });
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
  callLLM,
  briefWordRange, densityScore,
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
  _buildChunkLines: buildChunkLines,
  _verifyPrompt: verifyPrompt,
  _lintSummary: lintSummary,
  _briefLint: briefLint,
  _wordCount: wordCount,
  _shouldSelfCheck: shouldSelfCheck,
  _parseSelfCheckResult: parseSelfCheckResult,
  _chooseShorterValid: chooseShorterValid,
  _shortenPrompt: shortenPrompt,
  _enforceBriefLength: enforceBriefLength,
  _notesIndicateBanter: notesIndicateBanter,
  _hasBanterLine: hasBanterLine,
  _banterMissing: banterMissing,
  _repairBanterPrompt: repairBanterPrompt,
  _notesAreSubstantive: notesAreSubstantive,
  _specificityRules: SPECIFICITY_RULES,
  _buildLlmBody: buildLlmBody,
  _tokenBudgets: TOKEN_BUDGETS,
};
