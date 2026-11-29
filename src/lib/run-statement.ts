import { useConnectionStore } from "../stores/connectionStore";
import { useHistoryStore } from "../stores/historyStore";
import type { QueryResult } from "../types";
import type { GridEditOutcome } from "./bindings";
import { resultRowCount } from "./stored-result";
import { runReadingRows } from "./stored-rows";
import { api, CommandError } from "./tauri-api";

/**
 * Where a statement came from.
 *
 * Only editor queries were ever recorded, so which statements appeared in
 * history was an accident of which call sites had been refactored rather than
 * a decision (#586). Everything is recorded now and tagged, which is what lets
 * the panel show the user's own work by default without hiding the rest.
 */
export type StatementOrigin =
  | "editor"
  | "grid"
  | "designer"
  | "routine"
  | "admin"
  /** Schema-tree menus: DROP, TRUNCATE, RENAME and the rest (#293). */
  | "schema"
  | "import"
  | "restore"
  /** Reads the app makes on the user's behalf, never shown by default. */
  | "internal";

/** Origins the panel shows unless asked for more. */
export const USER_ORIGINS: StatementOrigin[] = [
  "editor",
  "grid",
  "designer",
  "routine",
  "admin",
  "schema",
];

export interface RunStatementOptions {
  connectionId: string;
  sql: string;
  database?: string;
  origin: StatementOrigin;
  /**
   * The most rows to read per result. Leave it out for statements the app
   * reads for its own use; set it where a person sees the rows, so a large
   * result cannot fill the window (the routine viewer).
   */
  limit?: number;
}

/**
 * Run a statement and record it, whatever part of the app is asking.
 *
 * Deliberately not the production gate as well: a caller running a hundred
 * statements from a dump confirms once for the operation, not once per
 * statement, so that decision belongs to the caller. `confirmDestructive`
 * stays a separate call.
 */
export async function runStatement(
  options: RunStatementOptions,
): Promise<QueryResult[]> {
  const { connectionId, sql, database, origin, limit } = options;
  const startTime = Date.now();
  const connection = useConnectionStore
    .getState()
    .activeConnections.find((c) => c.id === connectionId);

  try {
    // Through the result store like every other run, read back whole and
    // released before this returns (`stored-rows.ts`), on whichever backend
    // owns the connection.
    const results = await runReadingRows(connectionId, sql, database, limit);
    // Recording is a side effect of running the statement. If it throws, the
    // statement still ran, and reporting it as a failure would tell the caller
    // to roll back something that already succeeded.
    try {
      record({ results, sql, connection, database, origin, startTime });
    } catch (e) {
      console.warn("Could not record query history", e);
    }
    return results;
  } catch (e) {
    // Without a connection the statement never reached a server, so there is
    // no query to remember — the same rule the editor path follows (#328).
    if (connection) {
      const structured = e instanceof CommandError ? e : undefined;
      void useHistoryStore.getState().addEntry({
        id: crypto.randomUUID(),
        sql,
        connectionName: connection.name,
        database: database ?? connection.database ?? null,
        executedAt: new Date().toISOString(),
        executionTimeMs: Date.now() - startTime,
        rowCount: 0,
        status: "error",
        error: structured?.message ?? String(e),
        errorCode: structured?.code ?? null,
        errorSqlState: structured?.sqlState ?? null,
        origin,
      });
    }
    // Recording is a side effect. The caller still has to see the failure.
    throw e;
  }
}

export interface RunGridEditsOptions {
  connectionId: string;
  /** The editor tab whose result is being edited. */
  session: string;
  database?: string;
  statements: string[];
}

/**
 * Save grid edits on the editor tab's session and record them, as
 * `runStatement` does for everything else (#735).
 *
 * Resolves to null when the session could not say whether a transaction is
 * open. Nothing was applied or recorded then, and the caller falls back to
 * `runStatement` on the shared pool.
 */
export async function runGridEdits(options: RunGridEditsOptions): Promise<GridEditOutcome | null> {
  const { connectionId, session, database, statements } = options;
  const startTime = Date.now();
  const connection = useConnectionStore
    .getState()
    .activeConnections.find((c) => c.id === connectionId);

  try {
    const outcome = await api.applyGridEdits(connectionId, session, database, statements);
    if (outcome) {
      try {
        recordRows({
          rows: statements.map((sql) => ({ sql, rowCount: 0 })),
          connection,
          database,
          origin: "grid",
          startTime,
        });
      } catch (e) {
        console.warn("Could not record query history", e);
      }
    }
    return outcome;
  } catch (e) {
    if (connection) {
      const structured = e instanceof CommandError ? e : undefined;
      void useHistoryStore.getState().addEntry({
        id: crypto.randomUUID(),
        sql: statements.join(";\n"),
        connectionName: connection.name,
        database: database ?? connection.database ?? null,
        executedAt: new Date().toISOString(),
        executionTimeMs: Date.now() - startTime,
        rowCount: 0,
        status: "error",
        error: structured?.message ?? String(e),
        errorCode: structured?.code ?? null,
        errorSqlState: structured?.sqlState ?? null,
        origin: "grid",
      });
    }
    throw e;
  }
}

function record(
  { results, sql, connection, database, origin, startTime }: {
    results: QueryResult[];
    sql: string;
    connection?: { name: string; database?: string | null };
    database?: string;
    origin: StatementOrigin;
    startTime: number;
  },
) {
  // One entry per statement, matching the editor path (#329). A statement that
  // produced no result set still ran, so an empty result list records the
  // statement as sent rather than nothing at all.
  const rows = results.length > 0
    // `rows` is absent on a result that reported only a count, and empty on
    // one the result store keeps, so the count comes from `resultRowCount`.
    ? results.map((r) => ({ sql: r.sql || sql, rowCount: resultRowCount(r) }))
    : [{ sql, rowCount: 0 }];
  recordRows({ rows, connection, database, origin, startTime });
}

function recordRows(
  { rows, connection, database, origin, startTime }: {
    rows: { sql: string; rowCount: number }[];
    connection?: { name: string; database?: string | null };
    database?: string;
    origin: StatementOrigin;
    startTime: number;
  },
) {
  const recordedAt = new Date().toISOString();
  const elapsed = Date.now() - startTime;
  const history = useHistoryStore.getState();

  for (const row of rows) {
    void history.addEntry({
      id: crypto.randomUUID(),
      sql: row.sql,
      connectionName: connection?.name ?? "Unknown connection",
      database: database ?? connection?.database ?? null,
      executedAt: recordedAt,
      executionTimeMs: elapsed,
      rowCount: row.rowCount,
      status: "success",
      error: null,
      errorCode: null,
      errorSqlState: null,
      origin,
    });
  }
}
