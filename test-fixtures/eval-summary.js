// Summary quality scoring harness (no LLM, no network).
//
// Usage:
//   node test-fixtures/eval-summary.js <sample|adversarial> <summary.txt> [--max-words N]
//
// Scores a REAL generated summary against the ground-truth checklist in
// summary-checklist.json: every must item needs one matching pattern,
// every mustNot pattern must be absent. This is how live quality is
// judged honestly — the sandbox has no Groq key, so generate the
// summary where the key lives (server/PC export script), then score it.
//
// A checklist may carry maxWords (the adversarial checklist is a
// BRIEF, ceiling 200): an overlong summary FAILS explicitly, so a
// 313-word 12/13 cannot look like success. --max-words overrides it;
// --max-words 0 disables the length check (e.g. scoring a full).
//
// Rubric for a human read alongside the score:
//   1. TL;DR first line says what needs the requester (or nothing does),
//      and only items actually directed to the requester.
//   2. Every bullet names who + what + outcome; no vague filler.
//   3. Final figures are final; superseded figures are labelled.
//   4. Decisions carry their reason; disagreements name both sides
//      with quantities (proposal vs counter-claim).
//   5. Questions say who asked whom and whether a reply is still owed.
//   6. Banter/Pidgin teasing is one labelled line naming who teased
//      whom; meaning preserved, never reported as fact.
//   7. Brief fits its word ceiling with no fact restated across
//      sections; reading it beats scrolling.
const fs = require('fs');
const path = require('path');

// Normalise surface forms so the checklist judges CONTENT, not
// formatting: ₦10k / 10k / ₦10,000 / 10000 are the same figure, and
// "bank-app" / "bank app" are the same words, and "30 L" / "30 litres"
// are the same quantity. (Live evals 23 Dec 2026 failed real content
// on "₦10k", then hyphenated "bank-app", then "30 L diesel".)
// mustNot patterns run on the same normalised text, so stale-final
// and vague-filler checks stay strict in every surface form.
function normalizeForEval(text) {
  return String(text || '')
    .replace(/[\u00a0\u202f]/g, ' ')
    .replace(/[-\u2010-\u2015]/g, ' ')
    .replace(/₦/g, '')
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:l|litres?|liters?)\b/gi, '$1 litres')
    .replace(/\b(\d+(?:\.\d+)?)k\b/gi, (m, n) => String(Math.round(parseFloat(n) * 1000)))
    .replace(/(\d),(\d{3})\b/g, '$1$2');
}

function wordCount(text) {
  return String(text || '').split(/\s+/).filter(Boolean).length;
}

function scoreSummary(text, checklist, opts = {}) {
  const t = normalizeForEval(text);
  const passed = [];
  const failed = [];
  for (const item of checklist.must || []) {
    const ok = (item.any || []).some((p) => new RegExp(p, 'i').test(t));
    (ok ? passed : failed).push(item.label);
  }
  for (const item of checklist.mustNot || []) {
    const bad = new RegExp(item.pattern, 'i').test(t);
    (bad ? failed : passed).push('NOT: ' + item.label);
  }
  const maxWords = opts.maxWords !== undefined ? opts.maxWords : checklist.maxWords;
  const words = wordCount(text);
  if (Number(maxWords) > 0) {
    (words <= Number(maxWords) ? passed : failed)
      .push(`length <= ${Number(maxWords)} words (actual ${words})`);
  }
  const total = passed.length + failed.length;
  return { passed, failed, score: total ? passed.length / total : 0, total, words };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const [key, file] = args;
  let maxWords;
  const mw = args.indexOf('--max-words');
  if (mw !== -1) maxWords = Number(args[mw + 1]);
  const checklists = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'summary-checklist.json'), 'utf8'));
  if (!key || !file || !checklists[key]) {
    console.error('Usage: node test-fixtures/eval-summary.js <sample|adversarial> <summary.txt> [--max-words N]');
    process.exit(2);
  }
  const text = fs.readFileSync(file, 'utf8');
  const r = scoreSummary(text, checklists[key], { maxWords });
  console.log(`Checklist: ${key} · summary words: ${r.words}`);
  for (const p of r.passed) console.log('  PASS', p);
  for (const f of r.failed) console.log('  FAIL', f);
  console.log(`Score: ${r.passed.length}/${r.total} (${Math.round(r.score * 100)}%)`);
  process.exit(r.failed.length ? 1 : 0);
}

module.exports = { scoreSummary, normalizeForEval, wordCount };
