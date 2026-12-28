import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import BetterSqlite3, { type Database } from 'better-sqlite3';
import { migrate } from './migrations.ts';

/**
 * Opens the site database.
 *
 * `journal_mode=WAL` with `synchronous=FULL` is the combination the plan asks for: WAL lets the
 * booth read while the gate writes, and FULL fsyncs every commit, so an acknowledged event survives
 * a power cut. That is the whole point of the site box — it must not lose a ticket it has printed.
 * `foreign_keys=ON` keeps the outbox tied to real events, and a busy timeout stops a second process
 * (a CLI tool) failing instantly while the server holds a write lock.
 */
export function openDatabase(path: string): Database {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new BetterSqlite3(path);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

export type { Database };
