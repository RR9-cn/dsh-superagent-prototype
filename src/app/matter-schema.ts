import type { DatabaseSync } from 'node:sqlite'

export const matterProtocol = 2
// The storage layout changes independently of the panel and Mate projection.
const storageVersion = 6
const application = 0x4d415431

export function checkMatterDatabase(db: DatabaseSync, path: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table'").get()) return
  if (db.prepare('pragma application_id').get()?.application_id !== application ||
      ![5,storageVersion].includes(Number(db.prepare('pragma user_version').get()?.user_version)))
    throw new Error(`请选择新的空目录，事项库标识或版本不匹配 ${path}`)
}

export function createMatterDatabase(db: DatabaseSync) {
  const columns=db.prepare("PRAGMA table_info(matter_dispatch)").all()
  if(columns.length) for(const name of ['parent_dispatch','receipt','execution_version'])
    if(!columns.some(c=>c.name===name)) db.exec(`ALTER TABLE matter_dispatch ADD COLUMN ${name} TEXT`)
  db.exec(`
    PRAGMA application_id=${application};
    PRAGMA user_version=${storageVersion};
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
    CREATE TABLE IF NOT EXISTS matter_event (
      id TEXT PRIMARY KEY, matter TEXT NOT NULL REFERENCES matter(id), value TEXT NOT NULL,
      due INTEGER NOT NULL, lease TEXT, until_ms INTEGER, handled TEXT
    );
    CREATE TRIGGER IF NOT EXISTS wake_paused AFTER UPDATE OF value ON matter
      WHEN old.value->>'$.paused'=1 AND coalesce(new.value->>'$.paused',0)=0 BEGIN
        UPDATE matter_event SET due=0 WHERE matter=new.id AND handled IS NULL AND due=9007199254740989;
      END;
    CREATE INDEX IF NOT EXISTS due_events ON matter_event(handled,due,matter);
    CREATE TABLE IF NOT EXISTS matter_decision (
      id TEXT PRIMARY KEY, matter TEXT NOT NULL REFERENCES matter(id), snapshot TEXT NOT NULL,
      kind TEXT NOT NULL, value TEXT NOT NULL, at TEXT NOT NULL,
      UNIQUE(matter,snapshot), UNIQUE(matter,id)
    );
    CREATE TABLE IF NOT EXISTS ticket (
      id TEXT PRIMARY KEY, value TEXT NOT NULL,
      matter TEXT GENERATED ALWAYS AS (value->>'$.matterId') NOT NULL REFERENCES matter(id),
      decision TEXT GENERATED ALWAYS AS (value->>'$.decisionId') NOT NULL UNIQUE,
      FOREIGN KEY(matter,decision) REFERENCES matter_decision(matter,id), UNIQUE(matter,id), CHECK(id=value->>'$.id')
    );
    CREATE INDEX IF NOT EXISTS ticket_owner ON ticket(matter);
    DROP TRIGGER IF EXISTS fixed_owner;
    CREATE TRIGGER IF NOT EXISTS fixed_owner BEFORE UPDATE ON ticket
      WHEN new.matter<>old.matter OR new.decision<>old.decision
        OR ((new.value->'$.brief' IS NOT old.value->'$.brief' OR new.value->'$.mandate' IS NOT old.value->'$.mandate')
          AND NOT EXISTS(SELECT 1 FROM matter_decision d WHERE d.kind='revise' AND d.value->>'$.ticket'=new.id
            AND d.value->'$.revision.mandate'=new.value->'$.mandate' AND d.value->'$.revision.brief'=new.value->'$.brief')) BEGIN SELECT RAISE(ABORT,'ticket identity changed'); END;
    CREATE TABLE IF NOT EXISTS matter_action (
      id TEXT PRIMARY KEY, matter TEXT NOT NULL, ticket TEXT NOT NULL, assignment TEXT NOT NULL,
      state TEXT NOT NULL, at TEXT NOT NULL, FOREIGN KEY(matter,ticket) REFERENCES ticket(matter,id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS assignment_owner ON matter_action(matter,ticket,assignment);
    CREATE TABLE IF NOT EXISTS matter_dispatch (
      id TEXT PRIMARY KEY, matter TEXT NOT NULL, ticket TEXT NOT NULL, assignment TEXT NOT NULL,
      state TEXT NOT NULL, at TEXT NOT NULL, turn TEXT, decision TEXT NOT NULL,
      kind TEXT NOT NULL, batch TEXT NOT NULL, target TEXT NOT NULL, reason TEXT, reselected INTEGER DEFAULT 0, parent_dispatch TEXT, receipt TEXT, execution_version TEXT,
      FOREIGN KEY(matter,decision) REFERENCES matter_decision(matter,id),
      UNIQUE(decision,assignment,kind,batch), FOREIGN KEY(matter,ticket) REFERENCES ticket(matter,id),
      FOREIGN KEY(matter,ticket,assignment) REFERENCES matter_action(matter,ticket,assignment)
    );
    CREATE TRIGGER IF NOT EXISTS immutable_assignment BEFORE UPDATE ON ticket
      WHEN EXISTS(SELECT 1 FROM json_each(old.value,'$.assignments') a
        WHERE a.value->'$.target' IS NOT NULL AND NOT EXISTS(
          SELECT 1 FROM json_each(new.value,'$.assignments') b
          WHERE b.value->>'$.id'=a.value->>'$.id' AND b.value->'$.target'=a.value->'$.target'))
      BEGIN SELECT RAISE(ABORT,'assignment target changed'); END;
    DROP INDEX IF EXISTS inflight;
    CREATE UNIQUE INDEX IF NOT EXISTS inflight_append ON matter_dispatch(parent_dispatch) WHERE parent_dispatch IS NOT NULL AND state IN ('pending','unknown');
    DROP TRIGGER IF EXISTS release_inputs;
    CREATE UNIQUE INDEX inflight ON matter_dispatch(ticket) WHERE parent_dispatch IS NULL AND state IN ('pending','unknown','running');
    CREATE TRIGGER IF NOT EXISTS release_inputs AFTER UPDATE OF state ON matter_dispatch
      WHEN new.parent_dispatch IS NULL AND old.state IN ('pending','unknown','running') AND new.state NOT IN ('pending','unknown','running')
      BEGIN
        UPDATE matter_event SET due=0 WHERE matter=new.matter AND handled IS NULL AND due=9007199254740990;
      END;
    DROP TRIGGER IF EXISTS dispatch_permission;
    CREATE TRIGGER IF NOT EXISTS dispatch_permission BEFORE INSERT ON matter_dispatch
      WHEN NOT EXISTS(SELECT 1 FROM matter_decision d WHERE d.id=new.decision AND d.matter=new.matter
        AND d.kind=new.kind AND d.value->>'$.ticket'=new.ticket AND coalesce(d.value->>'$.hold','')=''
        AND d.kind IN ('open','revise','supply','resume','answer','retry','note'))
      BEGIN SELECT RAISE(ABORT,'dispatch requires matching approval'); END;
    DROP TRIGGER IF EXISTS open_permission;
    CREATE TRIGGER IF NOT EXISTS open_permission BEFORE INSERT ON ticket
      WHEN NOT EXISTS(SELECT 1 FROM matter_decision d WHERE d.id=new.decision AND d.matter=new.matter AND d.kind='open'
        AND coalesce(d.value->>'$.hold','')='' AND d.value->>'$.ticket'=new.id
        AND length(new.value->>'$.brief.goal')>0 AND json_array_length(new.value,'$.brief.doneWhen')>0
        AND new.value->>'$.mandate.grant.source'=new.value->>'$.origin.triggerId'
        AND length(new.value->>'$.mandate.grant.workspace')>0
        AND (new.value->'$.mandate.authorization' IS NULL OR (
          new.value->>'$.mandate.grant.workspace'=new.value->>'$.mandate.authorization.workspace'
          AND new.value->>'$.mandate.authorization.actions[0]'='dispatch'
          AND json_array_length(new.value,'$.mandate.authorization.actions')=1)))
      BEGIN SELECT RAISE(ABORT,'ticket requires approved open decision'); END;
    CREATE TABLE IF NOT EXISTS matter_evidence (
      matter TEXT NOT NULL REFERENCES matter(id), source TEXT NOT NULL, version TEXT NOT NULL,
      reason TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(matter,source,version)
    );
    CREATE INDEX IF NOT EXISTS dispatch_subscription ON matter_dispatch(
      receipt->>'$.subscription.scope',receipt->>'$.subscription.thread',target->>'$.workspace',turn
    ) WHERE parent_dispatch IS NULL;
    CREATE TRIGGER IF NOT EXISTS retire_subscription AFTER UPDATE OF value ON matter
      WHEN new.value->'$.closed' IS NOT NULL OR new.value->>'$.dismissed'=1 BEGIN
        UPDATE matter_dispatch SET receipt=json_set(receipt,'$.subscription.retired',1)
          WHERE matter=new.id AND receipt->'$.subscription' IS NOT NULL;
      END;
    CREATE TABLE IF NOT EXISTS codex_observation (
      input TEXT PRIMARY KEY, workspace TEXT NOT NULL, role TEXT, trusted INTEGER, digest TEXT, value TEXT
    );
    CREATE TABLE IF NOT EXISTS result_decision (
      ticket TEXT, assignment TEXT, version TEXT, decision TEXT, reason TEXT, outcome TEXT, at TEXT,
      PRIMARY KEY(ticket,assignment,version)
    );
    CREATE TABLE IF NOT EXISTS codex_result (
      operation TEXT PRIMARY KEY, matter TEXT NOT NULL,ticket TEXT NOT NULL,assignment TEXT NOT NULL,
      thread TEXT NOT NULL,turn TEXT NOT NULL,digest TEXT NOT NULL, UNIQUE(thread,turn)
    );
    CREATE TABLE IF NOT EXISTS codex_result_check(thread TEXT,turn TEXT,PRIMARY KEY(thread,turn));
    CREATE TRIGGER IF NOT EXISTS check_result_insert AFTER INSERT ON codex_result BEGIN
      INSERT OR IGNORE INTO codex_result_check VALUES(new.thread,new.turn);
    END;
    CREATE TRIGGER IF NOT EXISTS check_result_revision AFTER UPDATE OF digest ON codex_result BEGIN
      INSERT OR IGNORE INTO codex_result_check VALUES(new.thread,new.turn);
    END;
    CREATE TABLE IF NOT EXISTS external_result (
      ticket TEXT,assignment TEXT,thread TEXT,turn TEXT,version TEXT,proof TEXT,decision TEXT,
      PRIMARY KEY(thread,turn,version)
    );
    CREATE TABLE IF NOT EXISTS matter_turn (
      matter TEXT NOT NULL, ticket TEXT NOT NULL, turn TEXT NOT NULL, version TEXT NOT NULL,
      at INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY(ticket,turn,version),
      FOREIGN KEY(matter,ticket) REFERENCES ticket(matter,id)
    );
  `)
}
