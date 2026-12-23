const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

// Simple SQLite storage for group messages and per-group summary state.
// Uses Node's built-in SQLite (Node 22.5+) — no native module to compile,
// so `npm install` just works on any machine.
class Store {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        group_jid TEXT NOT NULL,
        sender_jid TEXT NOT NULL,
        sender_name TEXT,
        timestamp INTEGER NOT NULL,
        text TEXT NOT NULL,
        mentioned_jids TEXT DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS idx_messages_group_ts
        ON messages(group_jid, timestamp);
      CREATE TABLE IF NOT EXISTS group_state (
        group_jid TEXT PRIMARY KEY,
        last_summary_ts INTEGER DEFAULT 0,
        last_summary_at INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS summary_cache (
        group_jid TEXT PRIMARY KEY,
        brief TEXT,
        full TEXT,
        mode TEXT,
        label TEXT,
        message_count INTEGER DEFAULT 0,
        requester_name TEXT,
        requester_jid TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS open_loops (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_jid TEXT NOT NULL,
        kind TEXT NOT NULL,
        owner_name TEXT DEFAULT '',
        text TEXT NOT NULL,
        status TEXT DEFAULT 'open',
        created_at INTEGER NOT NULL,
        closed_at INTEGER,
        closed_by TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_open_loops_dedupe
        ON open_loops(group_jid, kind, lower(text));
      CREATE INDEX IF NOT EXISTS idx_open_loops_group_status
        ON open_loops(group_jid, status, created_at);
    `);

    // Migration-safe columns for reply/quote context + media type.
    // Older databases (pre-quality-pass) gain them in place; existing
    // rows keep defaults and summaries simply have less context for them.
    const cols = this.db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
    for (const [col, ddl] of [
      ['quoted_sender_name', "ALTER TABLE messages ADD COLUMN quoted_sender_name TEXT DEFAULT ''"],
      ['quoted_text', "ALTER TABLE messages ADD COLUMN quoted_text TEXT DEFAULT ''"],
      ['media_type', "ALTER TABLE messages ADD COLUMN media_type TEXT DEFAULT 'text'"],
    ]) {
      if (!cols.includes(col)) this.db.exec(ddl);
    }

    this.insertMsg = this.db.prepare(`
      INSERT OR IGNORE INTO messages
        (id, group_jid, sender_jid, sender_name, timestamp, text, mentioned_jids,
         quoted_sender_name, quoted_text, media_type)
      VALUES (@id, @groupJid, @senderJid, @senderName, @timestamp, @text, @mentionedJids,
         @quotedSenderName, @quotedText, @mediaType)
    `);
    this.getState = this.db.prepare(
      'SELECT last_summary_ts FROM group_state WHERE group_jid = ?'
    );
    this.setState = this.db.prepare(`
      INSERT INTO group_state (group_jid, last_summary_ts, last_summary_at)
      VALUES (?, ?, ?)
      ON CONFLICT(group_jid) DO UPDATE SET
        last_summary_ts = excluded.last_summary_ts,
        last_summary_at = excluded.last_summary_at
    `);
  }

  // Save one incoming message. Returns false if it was already stored.
  addMessage({ id, groupJid, senderJid, senderName, timestamp, text, mentionedJids,
               quotedSenderName, quotedText, mediaType }) {
    const info = this.insertMsg.run({
      id,
      groupJid,
      senderJid,
      senderName: senderName || '',
      timestamp,
      text,
      mentionedJids: JSON.stringify(mentionedJids || []),
      quotedSenderName: quotedSenderName || '',
      quotedText: quotedText || '',
      mediaType: mediaType || 'text',
    });
    return info.changes > 0;
  }

  // Display name last seen for a sender in a group (for quoted-reply
  // attribution when WhatsApp only gives us the quoted participant JID).
  getSenderName(groupJid, senderJid) {
    if (!senderJid) return '';
    const row = this.db.prepare(`
      SELECT sender_name FROM messages
      WHERE group_jid = ? AND sender_jid = ? AND sender_name != ''
      ORDER BY timestamp DESC LIMIT 1
    `).get(groupJid, senderJid);
    return row ? row.sender_name : '';
  }

  hasMessage(id) {
    return !!this.db.prepare('SELECT 1 FROM messages WHERE id = ?').get(id);
  }

  // All messages in a group after a timestamp (oldest first). Capped so one
  // summary never pulls an unbounded history into memory.
  getMessagesSince(groupJid, sinceTs, limit = 2000) {
    return this.db
      .prepare(`
        SELECT * FROM messages
        WHERE group_jid = ? AND timestamp > ?
        ORDER BY timestamp ASC
        LIMIT ?
      `)
      .all(groupJid, sinceTs, limit);
  }

  // The most recent n messages in a group (oldest first).
  getLastMessages(groupJid, n) {
    const rows = this.db
      .prepare(`
        SELECT * FROM messages
        WHERE group_jid = ?
        ORDER BY timestamp DESC
        LIMIT ?
      `)
      .all(groupJid, n);
    return rows.reverse();
  }

  // Messages in a group that mention a person (by JID tag or by name in text).
  getMentionMessages(groupJid, sinceTs, jid, name) {
    return this.db
      .prepare(`
        SELECT * FROM messages
        WHERE group_jid = ? AND timestamp > ?
          AND (instr(mentioned_jids, ?) > 0 OR instr(lower(text), lower(?)) > 0)
        ORDER BY timestamp ASC
      `)
      .all(groupJid, sinceTs, jid, name || '\u0000');
  }

  // Who talked the most in a group since a timestamp.
  getTopContributors(groupJid, sinceTs, limit = 5) {
    return this.db
      .prepare(`
        SELECT sender_name, sender_jid, COUNT(*) AS count
        FROM messages
        WHERE group_jid = ? AND timestamp > ?
        GROUP BY sender_jid
        ORDER BY count DESC
        LIMIT ?
      `)
      .all(groupJid, sinceTs, limit);
  }

  // Groups that have messages newer than their last summary.
  getGroupsWithNewMessages() {
    return this.db
      .prepare(`
        SELECT DISTINCT m.group_jid AS groupJid
        FROM messages m
        LEFT JOIN group_state g ON g.group_jid = m.group_jid
        WHERE m.timestamp > COALESCE(g.last_summary_ts, 0)
      `)
      .all()
      .map((r) => r.groupJid);
  }

  getLastSummaryTs(groupJid) {
    const row = this.getState.get(groupJid);
    return row ? row.last_summary_ts : 0;
  }

  markSummarized(groupJid, upToTs) {
    this.setState.run(groupJid, upToTs, Date.now());
  }

  // ---- Summary cache (one latest summary per group) ----
  saveSummaryCache(groupJid, { brief, full, mode, label, messageCount, requesterName, requesterJid }) {
    // Keep a previously cached full text if this run only made a brief
    // for the same message window; a new brief replaces brief+meta.
    const prev = this.getSummaryCache(groupJid);
    this.db.prepare(`
      INSERT INTO summary_cache (group_jid, brief, full, mode, label, message_count, requester_name, requester_jid, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(group_jid) DO UPDATE SET
        brief = excluded.brief, full = excluded.full, mode = excluded.mode,
        label = excluded.label, message_count = excluded.message_count,
        requester_name = excluded.requester_name,
        requester_jid = excluded.requester_jid, created_at = excluded.created_at
    `).run(groupJid, brief || (prev && prev.brief) || null,
      full || (mode === 'brief' && prev && prev.label === label ? prev.full : null),
      mode, label, messageCount || 0, requesterName || '', requesterJid || '', Date.now());
  }

  getSummaryCache(groupJid) {
    return this.db.prepare('SELECT * FROM summary_cache WHERE group_jid = ?').get(groupJid) || null;
  }

  // ---- Open loops ----
  addOpenLoops(groupJid, loops) {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO open_loops (group_jid, kind, owner_name, text, created_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    let added = 0;
    for (const l of loops) {
      const info = stmt.run(groupJid, l.kind, l.ownerName || '', l.text, Date.now());
      added += info.changes;
    }
    return added;
  }

  listOpenLoops(groupJid, limit = 30) {
    return this.db.prepare(`
      SELECT * FROM open_loops WHERE group_jid = ? AND status = 'open'
      ORDER BY created_at ASC LIMIT ?
    `).all(groupJid, limit);
  }

  closeOpenLoop(groupJid, id, closedBy) {
    const info = this.db.prepare(`
      UPDATE open_loops SET status = 'done', closed_at = ?, closed_by = ?
      WHERE group_jid = ? AND id = ? AND status = 'open'
    `).run(Date.now(), closedBy || '', groupJid, id);
    return info.changes > 0;
  }

  // ---- Recall search (keyword already LIKE-escaped by caller) ----
  searchMessages(groupJid, escapedKeyword, limit = 20) {
    const rows = this.db.prepare(`
      SELECT * FROM messages
      WHERE group_jid = ? AND lower(text) LIKE '%' || lower(?) || '%' ESCAPE '\\'
      ORDER BY timestamp DESC LIMIT ?
    `).all(groupJid, escapedKeyword, limit);
    return rows.reverse();
  }

  getLastSenderMessageTs(groupJid, senderJid) {
    const row = this.db.prepare(`
      SELECT MAX(timestamp) AS ts FROM messages WHERE group_jid = ? AND sender_jid = ?
    `).get(groupJid, senderJid);
    return row && row.ts ? row.ts : 0;
  }
}

module.exports = Store;
