# WhatsApp Group Summary Bot

A bot that sits in a WhatsApp group and, when asked, summarizes everything you
missed. Brief by default — one phone screen that still says who said what and
who mentioned whom — with a comprehensive full version on demand, plus group
memory (`!recall`), open-loop tracking, money/deadline extraction, personal
catch-up (`!forme`), vibe highlights, voice summaries and polls.

It handles thousands of messages by summarizing them in chunks and then
combining those into one summary, instead of sending the whole history to the
AI in one go.

## Prerequisites

- **Node.js 22.5 or newer** — check with `node --version`. Download it from
  https://nodejs.org if you need it. (22.5+ is needed because the bot uses
  Node's built-in SQLite, so there is no native module to compile.)
- **A second WhatsApp number** for the bot. Not your main number — see the
  ban-risk note at the bottom.
- **An AI API key** for the summaries. Groq's free tier is the default —
  free, no card needed (get a key at https://console.groq.com). OpenAI
  (`gpt-4o-mini`, pennies per summary) works too — see `.env.example`.

## Install and first run

```bash
cd whatsapp-summary-bot
npm install
cp .env.example .env
```

Open `.env` and fill in:

- `PHONE_NUMBER` — the bot's second number, country code, no `+` or spaces
  (e.g. `2348012345678`).
- `OPENAI_API_KEY` — your key. Never put it anywhere else, and never share
  the `.env` file.
- Leave the rest as-is unless you want the daily digest or a group allowlist.

Then start it:

```bash
npm start
```

On the first run the bot prints a **pairing code**, something like `ABCD-1234`.
Link the number:

1. On the bot's phone, open WhatsApp.
2. Settings → Linked Devices → Link a Device.
3. Tap **"Link with phone number instead"** and enter the code.

The bot stays logged in after that — you only do this once.

> **Enter the code as soon as it appears.** Each code only works while the
> bot run that printed it is alive — if the bot restarts or prints a new
> code, the old one stops working and WhatsApp says "Couldn't link device".

### If the pairing code doesn't work

- **Use the QR code instead.** Set `LOGIN_METHOD=qr` in `.env`, delete the
  `auth` folder, and run `npm start` again. The bot prints a QR code in the
  terminal — scan it with the bot phone's WhatsApp (Settings → Linked
  Devices → Link a Device). The QR refreshes itself, so there is no code
  to mistype or expire.
- **If WhatsApp asks for a 6-digit PIN after the code**, that is the
  two-step verification PIN for that number — enter it to finish linking.
- **Check linked devices.** WhatsApp allows at most 4 linked devices per
  account. On the bot phone, open Linked Devices and remove any old ones
  you no longer use, then try again.
- **Use the right WhatsApp.** The code must be entered in the WhatsApp
  logged into the bot's second number, not your main number's WhatsApp.

## Adding the bot to the group

Add the bot's number to the group the same way you would add any contact.
**Any member can add it by default.** If the group is set so only admins can
add participants, ask an admin to add the bot number for you.

The bot only sees messages sent **after** it joins the group — it cannot read
older history. It starts storing messages from the moment it joins, so give it
a day in the group before expecting a big catch-up.

**What about WhatsApp's "send message history" when adding someone?** It only
shares the last 25–100 recent messages (from the last 14 days), only if the
person adding the bot chooses to share them, and everyone in the group is
notified. The bot asks WhatsApp for history on every connect
(`syncFullHistory`), so it stores those shared messages and the history sent
on reconnect — `!summary` can cover them, and no re-add is needed to pick
them up; restarting the bot pulls them in. But it is still only the recent
slice WhatsApp shares, never thousands of older messages. For old messages,
use the chat export below instead. (Note: the history is only sent at the
moment the bot is added, so the bot must be running then. If it was added
before this fix, remove it and re-add it with history sharing on.)

## Summarizing old messages (chat export)

To catch up on the thousands of messages from before the bot joined:

1. On your phone, open the group > group name > **Export chat** (without
   media, to keep the file small) and send the `.txt` file to your PC.
2. Run: `node scripts/summarize-export.js <export.txt> [your-name]`
   (your name fills in the "Mentions of you" section). Exports default to
   the comprehensive **full** summary; add `--brief` for the one-screen version.
3. It prints the same Slack-style summary and saves it next to the export
   as `<name>-summary.txt`.
4. Add `--check` to only parse the file and report how many messages it
   found, without calling the AI.

The export script uses the same Groq key from `.env`, so there is nothing
extra to set up.

## How to use it

Anyone in the group can type these commands:

| Command | What it does |
|---|---|
| `!summary` / `!summary 100` | **Brief** catch-up, one phone screen, three sections only: TL;DR, what happened (detail once, actions inline), needs you / still open |
| `!summary full` / `!summary 200 full` | Comprehensive summary (timeline, topics in detail, who mentioned whom, numbers, banter, still unclear), sent to **your DM** by default so the group is not spammed |
| `!more` | Full detail from the last summary's cache — no new AI call. If only a brief was generated it says so and points to `!summary full` (set `SUMMARY_CACHE_FULL=1` to cache both every time, at one extra AI call per summary) |
| `!forme` | Your personal catch-up since you last spoke: who needs you, exact asks, your actions |
| `!actions` / `!mentions` / `!decisions` | That section of the last summary, from cache, no AI call |
| `!loops` / `!done <id>` / `!nudge` | Open actions/questions tracked from summaries; close one; manual gentle reminder (no scheduled nudging unless `OPEN_LOOP_NUDGE_HOURS` is set) |
| `!recall <word>` / `!who <word>` | Search stored messages: exact attributed quotes, or grouped by person. No AI call |
| `!money` | Money amounts in the last 500 messages, with cautious paid/owed totals. Extracted by pattern matching — **not accounting**, always check |
| `!deadlines` | Dates/deadlines mentioned in the last 500 messages, attributed. Extracted — confirm in the original messages |
| `!vibe [n]` | Quote of the day, funniest exchange, member spotlight (banter labelled as banter) |
| `!voice [n]` / `!voice 100 female` | Brief summary as a **Nigerian voice note** (free edge-tts, Abeo by default, Ezinne with `female`); brief text with a plain reason if voice generation fails |
| `!download <link>` | Download a **public** video up to 5 minutes (YouTube, TikTok, Instagram, X…) and send it into the group; longer videos are refused with a pointer to `!watch` |
| `!watch <link>` / `!watch female <link>` | Longer than 5 minutes: a short **narrated summary video** (vertical, Nigerian voice, captions, key points, source credited). 5 minutes or under: downloads the original instead |
| `!poll Question \| Option 1 \| Option 2` | Start a WhatsApp poll (2-12 options; text fallback if poll sending fails) |
| `!digest` | Brief daily-digest summary |
| `!help` | Show the commands |

Brief length follows substance density, not just message count: roughly
120-200 words under 50 messages, 180-280 for 50-200, 280-450 for 200-1,000,
max 600 above that — less when the chat was mostly banter, a little more
(capped) when it was dense with decisions, money and questions.
Summarising should never mean reading another long message, so the ceiling
is enforced in code, not just requested in the prompt: word count is
checked after the draft and after any self-check revision, an over-ceiling
brief gets a dedicated shorten call (logged as draft/revised/final counts),
and a revision longer than an over-ceiling draft is rejected. The brief
has only three sections (TL;DR, what happened, needs you / still open)
because separate decisions/mentions/still-open sections restated the same
facts on small chats. TL;DR needs-you items come only from mentions,
questions or assignments explicitly directed to the requester — a group
open item owned by someone else is never presented as the requester's task.

### Summary quality (the point of the bot)

The goal is a summary people trust instead of scrolling the original:
reply/quote context and media type are captured at ingest, voice notes are
transcribed into the message store, chunk notes are organised by thread
(who wanted what, positions, reasons, value changes with superseded
figures labelled), and the final summary is ranked by importance — TL;DR
first answers what needs the person who asked. Nigerian Pidgin is
understood on its own terms; banter is labelled banter. Before delivery,
a self-check pass verifies the draft against the notes (missing
decisions/actions/figures, invented facts, stale prices, vague filler,
unanswered who-asked-whom) and revises once if needed. It always runs for
full summaries; for briefs only when the notes contain
decisions/actions/numbers/questions, so banter-only briefs stay fast.
Set `SUMMARY_SELF_CHECK=0` to disable the verification pass (one less AI
call per summary); the brief word ceiling is still enforced in code, and
only calls the AI when a brief is actually over it.

Voice-note transcription uses the same Groq key (`whisper-large-v3-turbo`
by default): audio is sent to the transcription provider and the
transcript is stored locally like a typed message. Live voice notes only
by default; `TRANSCRIBE_HISTORY=1` also transcribes shared-history audio,
`TRANSCRIBE_ENABLED=0` turns it off, `TRANSCRIBE_MAX_MB` /
`TRANSCRIBE_MAX_SECONDS` cap size/duration, `TRANSCRIBE_MODEL` /
`TRANSCRIBE_LANGUAGE` override the model/language.

Judge real summary quality with the ground-truth harness: generate a
summary where the Groq key lives, then score it —

```bash
node scripts/summarize-export.js test-fixtures/adversarial-four-export.txt Mubeen --brief
node test-fixtures/eval-summary.js adversarial test-fixtures/adversarial-four-export-summary.txt
node scripts/summarize-export.js test-fixtures/sample-four-export.txt Mubeen
node test-fixtures/eval-summary.js sample test-fixtures/sample-four-export-summary.txt
```

The adversarial checklist is a brief and carries a 200-word ceiling: an
overlong summary fails explicitly, however accurate it is. Override with
`--max-words N`, or `--max-words 0` when scoring a full summary.

### Voice setup (`!voice`, free Nigerian voice by default)

`!voice` reads the brief summary aloud as a WhatsApp voice note using
**edge-tts** — free, no API key, Nigerian English voices: **Abeo**
(`en-NG-AbeoNeural`, male, default) and **Ezinne** (`en-NG-EzinneNeural`,
female, via `!voice female`). It only needs the `edge-tts` tool installed
on the machine running the bot.

WhatsApp voice notes are **OGG/Opus**, while edge-tts (and most TTS APIs)
produce MP3 — an MP3 sent as a voice note will not download/play on
mobile. So the bot converts the generated MP3 to OGG/Opus with **ffmpeg**
before sending. Install both tools on the server:

```bash
sudo apt update && sudo apt install -y ffmpeg
```

If ffmpeg is missing or conversion fails, the bot sends the MP3 as a
regular playable audio file instead of a broken voice note, and logs a
warning telling you to install ffmpeg. Set `FFMPEG_CMD` in `.env` if
ffmpeg is not on the bot's `PATH`.

On Ubuntu 24.04 (e.g. the Oracle server), Python is externally managed, so
install edge-tts with pipx:

```bash
sudo apt update && sudo apt install -y pipx
pipx install edge-tts
```

pipx puts the binary in `~/.local/bin`. If the bot (e.g. under PM2) cannot
find it on `PATH`, point `.env` at it directly:
`EDGE_TTS_CMD=$HOME/.local/bin/edge-tts` — write the real home path, e.g.
`EDGE_TTS_CMD=/home/ubuntu/.local/bin/edge-tts`.

Alternative without pipx, a venv:

```bash
python3 -m venv ~/.edge-tts-venv
~/.edge-tts-venv/bin/pip install edge-tts
# then in .env: EDGE_TTS_CMD=/home/ubuntu/.edge-tts-venv/bin/edge-tts
```

Test it on the server before trying in the group:

```bash
edge-tts --voice en-NG-AbeoNeural --text "How far, four gang" --write-media /tmp/test.mp3 && ls -l /tmp/test.mp3
```

A non-empty MP3 means voice generation works. Also confirm ffmpeg is
present (`ffmpeg -version`) so the MP3 can be converted to a real
OGG/Opus WhatsApp voice note; then restart the bot
(`pm2 restart summary-bot`) and try `!voice 50` in the group.

Env vars: `TTS_PROVIDER=edge` (default) or `api`; `EDGE_TTS_VOICE` to
change the default edge voice; `EDGE_TTS_CMD` for a non-`PATH` binary;
`FFMPEG_CMD` for a non-`PATH` ffmpeg.
The old API path still exists as backup: set `TTS_API_KEY`, `TTS_BASE_URL`,
`TTS_MODEL`, `TTS_VOICE` to any OpenAI-compatible `/audio/speech` provider
and it is tried automatically if edge-tts fails (or always, with
`TTS_PROVIDER=api`).

Honest caveat: edge-tts uses Microsoft Edge's speech service through an
unofficial route, so it can occasionally be refused or rate-limited. When
that happens (or edge-tts is not installed yet) `!voice` says why and
replies with the brief in text — it never fakes audio.

### Video setup (`!download` / `!watch`)

Commands only — tagging the bot or sharing a link does nothing by
itself. Replying to a message that contains a link with a bare
`!download` or `!watch` works too, so nobody has to copy-paste.

- **5 minutes or under** → the original video is downloaded (max 720p)
  and sent into the group, compressed for WhatsApp when needed.
- **`!download` on a longer video** → refused, with a pointer to `!watch`.
- **`!watch` on a longer video** (up to 2 hours by default) → the bot
  downloads the audio only, transcribes it (Groq Whisper, same key as
  summaries; long audio is split into parts under the 25MB limit),
  writes a 60-90 second script, narrates it with the Nigerian edge-tts
  voice (Abeo default, Ezinne with `!watch female`), and builds a
  vertical 720x1280 summary video with burned-in captions, key points,
  the title, and the original link credited. A short text summary rides
  in the caption.
- **Public links only.** No cookies, no login, no private, paywalled,
  age-restricted, live, or DRM-protected content. Local/private-network
  links are rejected. When a site blocks the fetch (Instagram and
  TikTok do this from time to time), the bot says so plainly.
- One video job at a time with a small queue; one request per person
  every 2 minutes by default. Set `OWNER_NUMBER` (or `OWNER_JID`) in
  `.env` and the owner's requests jump the waiting queue and skip the
  cooldown. Temporary files are deleted after every job.

Install on the server (Ubuntu 24.04, pipx like edge-tts):

```bash
sudo apt update && sudo apt install -y ffmpeg fonts-dejavu-core pipx
pipx install yt-dlp
```

pipx puts `yt-dlp` in `~/.local/bin`. If the bot under PM2 cannot find
it on `PATH`, set `YTDLP_CMD=/home/ubuntu/.local/bin/yt-dlp` in `.env`
(same pattern as `EDGE_TTS_CMD`). Keep yt-dlp fresh — sites change
often: `pipx upgrade yt-dlp`. Test before trying in the group:

```bash
yt-dlp --version
yt-dlp --no-playlist --skip-download --dump-single-json -- "https://www.youtube.com/watch?v=dQw4w9WgXcQ" | head -c 300
```

Env vars: `VIDEO_ENABLED=0` turns the commands off;
`VIDEO_MAX_DOWNLOAD_SECONDS` (300), `VIDEO_SUMMARY_MAX_SECONDS` (7200),
`VIDEO_COOLDOWN_SECONDS` (120), `VIDEO_MAX_QUEUE` (5),
`VIDEO_MAX_SOURCE_MB` (64), `VIDEO_MAX_MB` (15, WhatsApp send target),
`YTDLP_CMD`, `YTDLP_JS_RUNTIME`, `YTDLP_POT_PROVIDER_URL`, `FFPROBE_CMD`,
`VIDEO_FONT_FILE`, `OWNER_NUMBER`/`OWNER_JID`.

**YouTube bot check:** YouTube often answers datacenter IPs with
"Sign in to confirm you're not a bot" even for public videos. The bot
reports that honestly as a server block, never as "private". Two
no-account helpers: set `YTDLP_JS_RUNTIME=deno:/home/ubuntu/.local/bin/deno`
(deno via pipx) so yt-dlp has a JS runtime, and run the
[bgutil PO-token provider](https://github.com/Brainicism/bgutil-ytdlp-pot-provider)
HTTP server on `127.0.0.1:4416` with its plugin injected into the pipx
yt-dlp environment (`pipx inject yt-dlp bgutil-ytdlp-pot-provider`), then
set `YTDLP_POT_PROVIDER_URL=http://127.0.0.1:4416`. Upstream is explicit
that a PO token does not guarantee bypassing IP-based bot checks; if
YouTube still blocks the server, the bot says so plainly. No cookies or
Google account are used.

Privacy: for summary videos the audio goes to the transcription
provider and the transcript to the LLM provider — the same providers
summaries already use. Nothing is stored after the job finishes.

### Privacy notes

- Search/recall/money/deadlines only use messages the bot stored since it
  joined (plus history shared when it was added).
- Full summaries are DM'd only to the person who asked, only when asked.
  Set `SUMMARY_FULL_TO_DM=0` to post them in the group instead.
- Open loops are parsed from summary action/question sections and stored
  in the same local SQLite database; anyone in the group can `!done` one.

### Daily digest (optional)

Set `DIGEST_TIME=08:00` in `.env` and the bot posts one **brief** summary per group
each morning at 8am, but only for groups with new messages since the last
summary. Leave it empty and the digest stays off.

## Keeping it running 24/7

The bot only works while the program is running. Options:

- **Your PC with PM2** — `npm install -g pm2`, then `pm2 start src/index.js --name summary-bot` and `pm2 save`. It restarts itself if it crashes or the PC reboots.
- **A small VPS** (e.g. DigitalOcean, Hetzner) — same PM2 setup, but the machine stays on.
- **Railway / Render** — deploy the folder as a Node service and set the same
  environment variables from `.env` in their dashboard. On the free tiers the
  service may sleep when idle, so a VPS or PM2 is more reliable for a bot.

Pick whichever you are comfortable with — the bot itself does not care.

## Cost

- **Groq free tier** (default): free, no card needed. Get a key at
  https://console.groq.com/keys and paste it as `OPENAI_API_KEY` — the base
  URL and model are already set for Groq in `.env.example`. The model is
  `openai/gpt-oss-120b`: Groq stopped serving `llama-3.3-70b-versatile` to
  free-tier keys in Aug 2026, so the old Llama model ID will fail — don't
  switch it back. Free limits for this model are 30 requests/min,
  1,000/day, 8,000 tokens/min, 200,000 tokens/day, so the bot waits and
  retries automatically if it ever hits one.
- **OpenAI `gpt-4o-mini`**: a summary of a few hundred messages costs a few
  kobo in practice — well under a cent or two per summary. A very busy group
  (thousands of messages) costs more because each chunk is a separate call,
  but still pennies. Set `OPENAI_BASE_URL` and `OPENAI_MODEL` as shown in
  `.env.example`.

## Ban-risk note — read this

This bot uses Baileys, which connects through the **unofficial WhatsApp Web
protocol** — WhatsApp does not offer an official API for bots in groups, so
there is no official way to build this. WhatsApp can ban numbers that use
unofficial clients, and there is no warning beforehand.

That is why the bot must run on a **second number, never your main number**:
if the bot number is banned, you lose the bot, not your personal WhatsApp.
To reduce the risk, the bot stays quiet — it only replies when someone types
a command, or once a day if you turn the digest on. The only direct messages
it sends are full summaries to the person who explicitly asked for one. It
never spams and never joins groups you did not add it to.

## How it works (for tweaking)

- `src/index.js` — connects to WhatsApp, stores incoming group messages,
  runs the digest schedule.
- `src/store.js` — SQLite storage using Node's built-in SQLite (`messages`,
  per-group "last summarized" marker, `summary_cache`, `open_loops`; new
  tables are created with `IF NOT EXISTS`, so existing databases upgrade
  in place). No native dependency, so `npm install` never needs a compiler.
- `src/summarize.js` — detailed chunk notes, then a brief, full, `!forme`
  or `!vibe` final summary from the same notes.
- `src/features.js` — pure extractors: summary sections, open loops,
  money, deadlines, poll parsing, recall escaping. Unit-tested.
- `src/commands.js` — all `!` commands (see table above).
- `src/video.js` — `!download` / `!watch`: yt-dlp metadata/download,
  queue + cooldown, transcription chunking, summary-video build.
- `test-fixtures/feature-test.js` / `mock-test.js` / `video-test.js` —
  mock tests, no network or real keys:
  `node test-fixtures/feature-test.js && node test-fixtures/video-test.js`.

To change the summary format, edit the prompt in `src/summarize.js`. To
change the model or chunk size, edit `.env` (`OPENAI_MODEL`) or
`MAX_CHUNK_CHARS` in `src/summarize.js`.
