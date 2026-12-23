// Summary quality scoring harness (no LLM, no network).
//
// Usage:
//   node test-fixtures/eval-summary.js <sample|adversarial> <summary.txt>
//
// Scores a REAL generated summary against the ground-truth checklist in
// summary-checklist.json: every must item needs one matching pattern,
// every mustNot pattern must be absent. This is how live quality is
// judged honestly — the sandbox has no Groq key, so generate the
// summary where the key lives (server/PC export script), then score it.
//
// Rubric for a human read alongside the score:
//   1. TL;DR first line says what needs the requester (or nothing does).
//   2. Every bullet names who + what + outcome; no vague filler.
//   3. Final figures are final; superseded figures are labelled.
//   4. Decisions carry their reason; disagreements name both sides.
//   5. Questions say who asked whom and whether a reply is still owed.
//   6. Banter/Pidgin teasing is labelled banter, meaning preserved.
//   7. Reading it beats scrolling: nothing important sends you back
//      to the original chat to check who/what/how much/when.
const fs = require('fs');
const path = require('path');

// Normalise surface forms so the checklist judges CONTENT, not
// formatting: ₦10k / 10k / ₦10,000 / 10000 are the same figure.
// (Live eval 23 Dec 2026 failed real content on "₦10k" alone.)
// mustNot patterns run on the same normalised text, so stale-final
// and vague-filler checks stay strict in every surface form.
function normalizeForEval(text) {
  return String(text || '')
    .replace(/[  ]/g, ' ')
    .replace(/₦/g, '')
    .replace(/\b(\d+(?:\.\d+)?)k\b/gi, (m, n) => String(Math.round(parseFloat(n) * 1000)))
    .replace(/(\d),(\d{3})\b/g, '$1$2');
}

function scoreSummary(text, checklist) {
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
  const total = passed.length + failed.length;
  return { passed, failed, score: total ? passed.length / total : 0, total };
}

if (require.main === module) {
  const [key, file] = process.argv.slice(2);
  const checklists = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'summary-checklist.json'), 'utf8'));
  if (!key || !file || !checklists[key]) {
    console.error('Usage: node test-fixtures/eval-summary.js <sample|adversarial> <summary.txt>');
    process.exit(2);
  }
  const text = fs.readFileSync(file, 'utf8');
  const words = text.split(/\s+/).filter(Boolean).length;
  const r = scoreSummary(text, checklists[key]);
  console.log(`Checklist: ${key} · summary words: ${words}`);
  for (const p of r.passed) console.log('  PASS', p);
  for (const f of r.failed) console.log('  FAIL', f);
  console.log(`Score: ${r.passed.length}/${r.total} (${Math.round(r.score * 100)}%)`);
  process.exit(r.failed.length ? 1 : 0);
}

module.exports = { scoreSummary, normalizeForEval };
