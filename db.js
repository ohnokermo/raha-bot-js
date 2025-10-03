// db.js
import Database from "better-sqlite3";

/**
 * MAIN DB  (live working set)
 * BACKUP DB (append-only archive; we never delete from it)
 */
const MAIN_PATH = "raha.sqlite3";
const BACKUP_PATH = "raha_backup.sqlite3";

const main = new Database(MAIN_PATH);
const backup = new Database(BACKUP_PATH);

// Pragmas for durability/perf
for (const db of [main, backup]) {
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
}

// Same schema in both DBs
const SCHEMA = `
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  description TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_entries_guild_created
  ON entries (guild_id, created_at DESC);
`;

main.exec(SCHEMA);
backup.exec(SCHEMA);

// ---------- writes ----------
export function addEntry({ guildId, userId, amountCents, description }) {
  const trimmed = String(description ?? "").trim();

  // Write to MAIN (gets its own autoincrement id)
  const insertMain = main.prepare(
    `INSERT INTO entries (guild_id, user_id, amount_cents, description)
     VALUES (?, ?, ?, ?)`
  );
  const mainId = insertMain.run(guildId, userId, amountCents, trimmed).lastInsertRowid;

  // Write to BACKUP (append-only)
  const insertBackup = backup.prepare(
    `INSERT INTO entries (guild_id, user_id, amount_cents, description, created_at)
     VALUES (?, ?, ?, ?, datetime('now'))`
  );
  insertBackup.run(guildId, userId, amountCents, trimmed);

  return mainId;
}

/** Delete ONLY from MAIN. Backup stays intact. */
export function deleteEntry(id) {
  return main.prepare(`DELETE FROM entries WHERE id = ?`).run(id);
}

/** Clear ONLY the MAIN table (backup remains untouched). */
export function resetMain() {
  // 1) clear inside a transaction
  const tx = main.transaction(() => {
    main.prepare(`DELETE FROM entries`).run();
  });
  tx();
  // 2) VACUUM must be OUTSIDE any transaction
  main.exec(`VACUUM`);
}

// ---------- reads from MAIN ----------
export function getBalanceCents(guildId) {
  const row = main
    .prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS total FROM entries WHERE guild_id = ?`)
    .get(guildId);
  return row?.total || 0;
}

export function getRecent(guildId, limit = 10) {
  return main
    .prepare(
      `SELECT id, user_id, amount_cents, description, created_at
       FROM entries
       WHERE guild_id = ?
       ORDER BY datetime(created_at) DESC, id DESC
       LIMIT ?`
    )
    .all(guildId, limit);
}

export function getAll(guildId) {
  return main
    .prepare(
      `SELECT id, user_id, amount_cents, description, created_at
       FROM entries
       WHERE guild_id = ?
       ORDER BY datetime(created_at) ASC, id ASC`
    )
    .all(guildId);
}

/** Get the last entry (by created_at/ID) from MAIN for a guild. */
export function getLastEntry(guildId) {
  return main
    .prepare(
      `SELECT id, user_id, amount_cents, description, created_at
       FROM entries
       WHERE guild_id = ?
       ORDER BY datetime(created_at) DESC, id DESC
       LIMIT 1`
    )
    .get(guildId);
}

// ---------- backup utilities ----------
export function getAllFromBackup(guildId) {
  return backup
    .prepare(
      `SELECT rowid AS backup_row, guild_id, user_id, amount_cents, description, created_at
       FROM entries
       WHERE guild_id = ?
       ORDER BY datetime(created_at) ASC, backup_row ASC`
    )
    .all(guildId);
}

/** Restore MAIN from BACKUP for one guild (IDs are reassigned). */
export function restoreMainFromBackup(guildId) {
  const rows = getAllFromBackup(guildId);
  const tx = main.transaction(() => {
    main.prepare(`DELETE FROM entries WHERE guild_id = ?`).run(guildId);
    const ins = main.prepare(
      `INSERT INTO entries (guild_id, user_id, amount_cents, description, created_at)
       VALUES (?, ?, ?, ?, ?)`
    );
    for (const r of rows) {
      ins.run(r.guild_id, r.user_id, r.amount_cents, r.description, r.created_at);
    }
  });
  tx();
}
