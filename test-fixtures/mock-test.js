// Mock-LLM end-to-end test for the sample export.
// This verifies parsing, chunking, prompt content, and file output.
// It does NOT prove live LLM quality — that needs a real Groq key,
// which is not available in this sandbox (no .env, Secure Vault
// credential not available to sandbox). Run the real command in
// README/sample instructions where the key already lives.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const prompts = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const data = JSON.parse(body);
    prompts.push(data);
    const system = data.messages[0].content;
    const isChunk = system.includes('extract detailed notes');
    const content = isChunk
      ? 'Timeline:\n- [19 Dec 20:02] Ada — proposed Ikeja hall 45000 for 27 Dec\nTopics in detail:\n- Hall: Ada proposed, Bola objected on price, Chidi said school field locked\nDecisions:\n- Hall accepted, Ada to negotiate\nActions:\n- Ada — call owner\nQuestions with no answer yet:\n- Ada asked Mubeen about projector\nNumbers, money, dates and links:\n- 45000, 27 December\nSocial / banter:\n- Football jokes\nUnresolved / unclear:\n- Fuel payer'
      : '📋 *Catch-up summary* (export · 85 messages)\n\n*TL;DR*\n• Mock final summary for pipeline test only.\n\n*What happened, in order*\n• Mock timeline.\n\n*Main topics in detail*\n*Hall*\n• Mock topic detail.\n\n*Decisions made*\n• Mock decision.\n\n*Action items*\n• Ada — mock task.\n\n*Numbers, money, dates and links*\n• 45000 — hall.\n\n*Unanswered questions*\n• Ada asked Mubeen about projector.\n\n*Mentions of you*\n• Ada mentioned Mubeen.\n\n*Social / banter*\n• Football jokes.\n\n*Still unclear / unresolved*\n• Fuel payer.\n\n*Key contributors*\n• Ada (mock)';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  const env = {
    ...process.env,
    OPENAI_API_KEY: 'mock-test-key-not-real',
    OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    OPENAI_MODEL: 'openai/gpt-oss-120b',
  };
  const child = spawn('node', ['scripts/summarize-export.js', 'test-fixtures/sample-four-export.txt', 'Mubeen'], {
    cwd: path.join(__dirname, '..'), env,
  });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('close', (code) => {
    server.close();
    console.log(out);
    if (err) console.error(err);
    console.log('exit code:', code);
    console.log('LLM calls:', prompts.length, '(expected 2: 1 chunk + 1 final for 85 messages)');
    const allPrompts = prompts.map((p) => p.messages.map((m) => m.content).join('\n')).join('\n---\n');
    const checks = [
      ['chunk bans vague filler', allPrompts.includes('various topics were discussed')],
      ['preserve exact numbers', allPrompts.includes('Preserve exact names, numbers')],
      ['dated timestamps in messages', /\[19 Dec 20:02\] Ada:/.test(allPrompts)],
      ['hall 45000 in prompt', allPrompts.includes('45000')],
      ['projector question in prompt', allPrompts.toLowerCase().includes('projector')],
      ['final length guidance 600-1,000 for 85 msgs', allPrompts.includes('600-1,000')],
      ['final still-unclear section', allPrompts.includes('Still unclear / unresolved')],
      ['final None stated rule', allPrompts.includes('None stated in these messages')],
      ['max_tokens set', prompts.every((p) => p.max_tokens >= 3500)],
      ['temperature 0.2', prompts.every((p) => p.temperature === 0.2)],
      ['stand-alone rule', allPrompts.includes('must stand on its own')],
      ['who mentioned whom section', allPrompts.includes('Who mentioned whom')],
      ['attribution rule', allPrompts.includes('Attribute every claim to a named person')],
      ['no dangling references', allPrompts.includes('Leave no dangling references')],
    ];
    let failed = 0;
    for (const [name, ok] of checks) { console.log(ok ? 'PASS' : 'FAIL', '-', name); if (!ok) failed++; }
    const summaryPath = path.join(__dirname, 'sample-four-export-summary.txt');
    console.log('summary file exists:', fs.existsSync(summaryPath));
    if (failed || code !== 0) process.exit(1);
    console.log('MOCK TEST PASSED (pipeline + prompt only, not live LLM quality)');
  });
});
