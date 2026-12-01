# WhatsApp Group Summary Bot

A bot that sits in a WhatsApp group and, when asked, summarizes everything you
missed — Slack catch-up style. It stores every group message and turns them
into a short summary: TL;DR, main topics, decisions, action items, unanswered
questions, mentions of you, and key contributors.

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
   (your name fills in the "Mentions of you" section).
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
| `!summary` | Catch up on everything since the last summary (or the last 24h the first time) |
| `!summary 200` | Summarize the last 200 messages |
| `!digest` | Same as `!summary`, for the daily digest |
| `!help` | Show the commands |

Example — someone types `!summary` after a busy day:

```
📋 *Catch-up summary* (since last summary · 342 messages)
*TL;DR*
The group agreed to move the outreach to Saturday. Chidi is bringing the
sound system, and the venue fee is still unpaid — Ada is chasing it.

*Main topics*
• Outreach date and venue
• Transport for the food items

*Decisions made*
• Outreach moved from Friday to Saturday

*Action items*
• Ada — confirm the venue fee is paid
• Chidi — bring the sound system on Saturday

*Unanswered questions*
• Who is driving the food items to the venue?

*Mentions of you*
• Ada asked if you can bring the extra chairs

*Key contributors*
• Ada (96 messages), Chidi (74 messages), Emeka (51 messages)
```

### Daily digest (optional)

Set `DIGEST_TIME=08:00` in `.env` and the bot posts one summary per group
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
a command, or once a day if you turn the digest on. It never spams, never
messages people directly, and never joins groups you did not add it to.

## How it works (for tweaking)

- `src/index.js` — connects to WhatsApp, stores incoming group messages,
  runs the digest schedule.
- `src/store.js` — SQLite storage using Node's built-in SQLite
  (`messages` table + per-group "last summarized" marker). No native
  dependency, so `npm install` never needs a compiler.
- `src/summarize.js` — chunks the messages, summarizes each chunk with the
  LLM, then combines them into the final Slack-style summary.
- `src/commands.js` — `!summary`, `!summary <n>`, `!digest`, `!help`.

To change the summary format, edit the prompt in `src/summarize.js`. To
change the model or chunk size, edit `.env` (`OPENAI_MODEL`) or
`MAX_CHUNK_CHARS` in `src/summarize.js`.
