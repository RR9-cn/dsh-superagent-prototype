import type { DatabaseSync } from 'node:sqlite'

export const matterProtocol = 1
const application = 0x4d415431

export function checkMatterDatabase(db: DatabaseSync, path: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table'").get()) return
  if (db.prepare('pragma application_id').get()?.application_id !== application ||
      db.prepare('pragma user_version').get()?.user_version !== matterProtocol)
    throw new Error(`请选择新的空目录，事项库标识或版本不匹配 ${path}`)
}

export function createMatterDatabase(db: DatabaseSync) {
  db.exec(`
    PRAGMA application_id=${application};
    PRAGMA user_version=${matterProtocol};
    CREATE TABLE IF NOT EXISTS matter (
      key TEXT PRIMARY KEY, value TEXT NOT NULL,
      id TEXT GENERATED ALWAYS AS (value->>'$.id') UNIQUE NOT NULL,
      CHECK(key='matter:'||id)
    );
    CREATE TABLE IF NOT EXISTS matter_change (
      matter TEXT REFERENCES matter(id), revision INTEGER, value TEXT NOT NULL,
      PRIMARY KEY(matter,revision)
    );
    CREATE TRIGGER IF NOT EXISTS matter_first AFTER INSERT ON matter BEGIN
      INSERT INTO matter_change VALUES(new.id,1,new.value);
    END;
    CREATE TRIGGER IF NOT EXISTS matter_revision AFTER UPDATE ON matter WHEN old.value<>new.value BEGIN
      INSERT INTO matter_change SELECT new.id,max(revision)+1,new.value FROM matter_change WHERE matter=new.id;
    END;
    CREATE TABLE IF NOT EXISTS ticket (
      id TEXT PRIMARY KEY, value TEXT NOT NULL,
      matter TEXT GENERATED ALWAYS AS (value->>'$.matterId') NOT NULL REFERENCES matter(id),
      decision TEXT GENERATED ALWAYS AS (value->>'$.decisionId') NOT NULL UNIQUE,
      UNIQUE(matter,id), CHECK(id=value->>'$.id')
    );
    CREATE TRIGGER IF NOT EXISTS fixed_owner BEFORE UPDATE ON ticket
      WHEN new.matter<>old.matter OR new.decision<>old.decision BEGIN SELECT RAISE(ABORT,'ticket identity changed'); END;
    CREATE TABLE IF NOT EXISTS matter_action (
      id TEXT PRIMARY KEY, matter TEXT NOT NULL, ticket TEXT NOT NULL, assignment TEXT NOT NULL,
      state TEXT NOT NULL, at TEXT NOT NULL, FOREIGN KEY(matter,ticket) REFERENCES ticket(matter,id)
    );
    CREATE TABLE IF NOT EXISTS matter_dispatch (
      id TEXT PRIMARY KEY, matter TEXT NOT NULL, ticket TEXT NOT NULL, assignment TEXT NOT NULL,
      state TEXT NOT NULL, at TEXT NOT NULL, turn TEXT, FOREIGN KEY(matter,ticket) REFERENCES ticket(matter,id)
    );
    CREATE TABLE IF NOT EXISTS matter_evidence (
      matter TEXT NOT NULL REFERENCES matter(id), source TEXT NOT NULL, version TEXT NOT NULL,
      reason TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(matter,source,version)
    );
    CREATE TABLE IF NOT EXISTS matter_turn (
      matter TEXT NOT NULL, ticket TEXT NOT NULL, turn TEXT NOT NULL, version TEXT NOT NULL,
      at INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY(ticket,turn,version),
      FOREIGN KEY(matter,ticket) REFERENCES ticket(matter,id)
    );
  `)
}
