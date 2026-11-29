import type { QueryResult } from "../types";
import type { SqlValue } from "./bindings";
import { dataSourceFor } from "./datasource";
import { fromWire } from "./store-row-source";
import { storedIdsOf } from "./stored-result";
import { api, CommandError } from "./tauri-api";

/**
 * Run SQL into the backend's result store and read the rows straight back,
 * for the callers that want values rather than a grid: the admin tabs, row
 * counts, import, the routine viewer and the rest of `runStatement`
 * (docs/design/RESULT_STORE.md, "What reads results whole").
 *
 * Every query result in the app lives in the one store; these callers only
 * read theirs out at once and free it. What comes back is the `QueryResult`
 * shape `execute_query` returned, with `rows` filled and no `stored`
 * reference, because the stored rows are gone by the time the caller sees it.
 */

/** `RESULT_WINDOW_MAX_ROWS` in the backend: the most one window returns. */
const WINDOW_MAX_ROWS = 1000;

export interface ReadStoredOptions {
  /** For tests: rows per window. */
  pageSize?: number;
}

/**
 * Every row of a stored result, or the first `limit`, in the order the server
 * returned them. A cell the window cut short (over 64 KiB) is read whole, so
 * the values are those `execute_query` returned.
 */
export async function readStoredRows(
  result: QueryResult,
  limit?: number,
  options: ReadStoredOptions = {},
): Promise<SqlValue[][]> {
  const ref = result.stored;
  if (!ref || ref.row_count === 0) return result.rows ?? [];
  const pageSize = Math.max(1, Math.min(options.pageSize ?? WINDOW_MAX_ROWS, WINDOW_MAX_ROWS));
  const wanted = limit === undefined ? ref.row_count : Math.max(0, Math.min(limit, ref.row_count));
  const rows: SqlValue[][] = [];
  while (rows.length < wanted) {
    const window = await api.resultWindow(ref.result_id, rows.length, Math.min(pageSize, wanted - rows.length));
    if (window.rows.length === 0) break;
    for (let i = 0; i < window.rows.length; i++) {
      const rowId = window.row_ids[i];
      rows.push(
        await Promise.all(
          window.rows[i].map((cell, column) =>
            cell.full_len === null || cell.full_len === undefined
              ? fromWire(cell.value)
              : api.resultCell(ref.result_id, rowId, column).then(fromWire)
          ),
        ),
      );
    }
  }
  return rows;
}

/** Free stored results; a failure to free is logged, never thrown over the caller's outcome. */
async function release(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  try {
    await api.resultRelease(ids);
  } catch (e) {
    console.warn("Could not release stored results", e);
  }
}

/**
 * Run `sql` on the connection's backend (MySQL or a SQLite file) through the
 * result store, read each result's rows back, up to `limit` per result when
 * one is given, and release them. The stored results are released whatever
 * happens: on success, on a failure (its `completedHandles`), and when a
 * read throws. A failing run rejects with the backend's error unchanged.
 */
export async function runReadingRows(
  connectionId: string,
  sql: string,
  database?: string,
  limit?: number,
  options: ReadStoredOptions = {},
): Promise<QueryResult[]> {
  let stored: QueryResult[];
  try {
    stored = await dataSourceFor(connectionId).runStored(connectionId, sql, database, limit);
  } catch (e) {
    if (e instanceof CommandError && e.completedHandles) {
      await release(e.completedHandles.filter((h) => h.row_count > 0).map((h) => h.result_id));
    }
    throw e;
  }
  try {
    const out: QueryResult[] = [];
    for (const result of stored) {
      const rows = await readStoredRows(result, limit, options);
      const whole: QueryResult = { ...result, rows };
      delete whole.stored;
      out.push(whole);
    }
    return out;
  } finally {
    await release(storedIdsOf(stored));
  }
}
