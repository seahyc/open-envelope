import type Database from 'better-sqlite3';

type Row = Record<string, unknown>;

/** Derived tables a repair may change, with their key. Evidence (documents) is never here. */
const KEYS = {
  transactions: 'id',
  observations: 'id',
  statement_periods: 'id',
  review_queue: 'id',
  orders: 'id',
  context_links: 'id',
  spent_attributions: 'transaction_id',
} as const;
export type LoggedTable = keyof typeof KEYS;

/** Changes derived rows and keeps each row's old and new form, so a run can be undone exactly. */
export class LedgerLog {
  constructor(private db: Database.Database, readonly runId: string) {}

  update(table: LoggedTable, key: string, changes: Row, cause: string): boolean {
    const before = this.read(table, key);
    if (!before) return false;
    const changed = Object.keys(changes).filter((column) => before[column] !== changes[column]);
    if (changed.length === 0) return false;
    this.db.prepare(`UPDATE ${table} SET ${changed.map((c) => `${c} = ?`).join(', ')} WHERE ${KEYS[table]} = ?`)
      .run(...changed.map((c) => changes[c]), key);
    this.record(table, key, before, this.read(table, key), cause);
    return true;
  }

  insert(table: LoggedTable, row: Row, cause: string): void {
    const columns = Object.keys(row);
    this.db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
      .run(...columns.map((c) => row[c]));
    const key = String(row[KEYS[table]]);
    this.record(table, key, null, this.read(table, key), cause);
  }

  /** For rows other code wrote: record what they were and are. */
  noteInsert(table: LoggedTable, key: string, cause: string): void {
    this.record(table, key, null, this.read(table, key), cause);
  }

  noteUpdate(table: LoggedTable, key: string, before: Row, cause: string): void {
    this.record(table, key, before, this.read(table, key), cause);
  }

  noteRemoved(table: LoggedTable, key: string, before: Row, cause: string): void {
    this.record(table, key, before, null, cause);
  }

  remove(table: LoggedTable, key: string, cause: string): boolean {
    const before = this.read(table, key);
    if (!before) return false;
    this.db.prepare(`DELETE FROM ${table} WHERE ${KEYS[table]} = ?`).run(key);
    this.record(table, key, before, null, cause);
    return true;
  }

  private read(table: LoggedTable, key: string): Row | null {
    return (this.db.prepare(`SELECT * FROM ${table} WHERE ${KEYS[table]} = ?`).get(key) as Row | undefined) ?? null;
  }

  private record(table: LoggedTable, key: string, before: Row | null, after: Row | null, cause: string): void {
    this.db.prepare(`
      INSERT INTO ledger_repairs (run_id, tbl, row_key, before_json, after_json, cause, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(this.runId, table, key, before && JSON.stringify(before), after && JSON.stringify(after), cause, Date.now());
  }
}

/** Set by reading or checking a row, so a difference in these alone is not a change. */
const BOOKKEEPING = new Set(['updated_at', 'reconciled_at']);
type LedgerSnapshot = Map<LoggedTable, Map<string, Row>>;

function readTable(db: Database.Database, table: LoggedTable): Map<string, Row> {
  return new Map((db.prepare(`SELECT * FROM ${table}`).all() as Row[]).map((row) => [String(row[KEYS[table]]), row]));
}

/** The ledger before other code changes it, for logChanges to compare with. */
export function snapshotLedger(db: Database.Database): LedgerSnapshot {
  return new Map((Object.keys(KEYS) as LoggedTable[]).map((table) => [table, readTable(db, table)]));
}

/** Logs every row that differs from the snapshot, so work done by other code can be undone too. */
export function logChanges(db: Database.Database, log: LedgerLog, before: LedgerSnapshot, causeOf: (key: string) => string): number {
  let logged = 0;
  db.transaction(() => {
    for (const [table, old] of before) {
      const after = readTable(db, table);
      for (const key of new Set([...old.keys(), ...after.keys()])) {
        const a = old.get(key);
        const b = after.get(key);
        if (a && b && !Object.keys(b).some((column) => !BOOKKEEPING.has(column) && a[column] !== b[column])) continue;
        if (a && b) log.noteUpdate(table, key, a, causeOf(key));
        else if (a) log.noteRemoved(table, key, a, causeOf(key));
        else log.noteInsert(table, key, causeOf(key));
        logged += 1;
      }
    }
  })();
  return logged;
}

/** Puts every row of a run back as it was, newest change first. */
export function undoLedgerRun(db: Database.Database, runId: string): number {
  const rows = db.prepare('SELECT * FROM ledger_repairs WHERE run_id = ? AND undone_at IS NULL ORDER BY seq DESC').all(runId) as Array<{
    seq: number; tbl: string; row_key: string; before_json: string | null;
  }>;
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      for (const row of rows) {
        const table = row.tbl as LoggedTable;
        if (!(table in KEYS)) throw new Error(`Unknown table ${row.tbl}`);
        db.prepare(`DELETE FROM ${table} WHERE ${KEYS[table]} = ?`).run(row.row_key);
        if (row.before_json) {
          const before = JSON.parse(row.before_json) as Row;
          const columns = Object.keys(before);
          db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
            .run(...columns.map((c) => before[c]));
        }
        db.prepare('UPDATE ledger_repairs SET undone_at = ? WHERE seq = ?').run(Date.now(), row.seq);
      }
      const broken = db.pragma('foreign_key_check') as unknown[];
      if (broken.length > 0) throw new Error(`Undo would leave ${broken.length} broken references`);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  return rows.length;
}
