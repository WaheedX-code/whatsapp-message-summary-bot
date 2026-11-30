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
    `);

    this.insertMsg = this.db.prepare(`
      INSERT OR IGNORE INTO messages
        (id, group_jid, sender_jid, sender_name, timestamp, text, mentioned_jids)
      VALUES (@id, @groupJid, @senderJid, @senderName, @timestamp, @text, @mentionedJids)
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
  addMessage({ id, groupJid, senderJid, senderName, timestamp, text, mentionedJids }) {
    const info = this.insertMsg.run({
      id,
      groupJid,
      senderJid,
      senderName: senderName || '',
      timestamp,
      text,
      mentionedJids: JSON.stringify(mentionedJids || []),
    });
    return info.changes > 0;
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
}

module.exports = Store;
