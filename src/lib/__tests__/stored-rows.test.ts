import { call, install } from "@/dev/mock/__tests__/helpers";
import { storeResult } from "@/dev/mock/handlers/results";
import type { ColumnMeta, QueryResult_Serialize, ResultHandle_Serialize, SqlValue } from "@/lib/bindings";
import { forgetConnectionKind, registerConnectionKind } from "@/lib/datasource";
import { readStoredRows, runReadingRows } from "@/lib/stored-rows";
import { api, CommandError } from "@/lib/tauri-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const col = (name: string, data_type = "VARCHAR"): ColumnMeta => ({
  name,
  data_type,
  nullable: true,
  is_primary_key: false,
});

/** A result the mock's store keeps, with these rows, as `run_query` leaves it. */
function stored(rows: SqlValue[][], columns = [col("id", "INT"), col("name")], sql = "SELECT * FROM t") {
  const result: QueryResult_Serialize = {
    query_id: "q",
    statement_index: 0,
    sql,
    columns,
    rows,
    rows_affected: rows.length,
    execution_time_ms: 1,
    warnings: [],
    rows_truncated: false,
  };
  return storeResult(result);
}

const numbered = (n: number): SqlValue[][] => Array.from({ length: n }, (_, i) => [i + 1, `row ${i + 1}`]);

/** Whether the mock's store still holds a result: a window of it succeeds. */
async function held(handle: ResultHandle_Serialize): Promise<boolean> {
  try {
    await call("result_window", { resultId: handle.result_id, offset: 0, count: 1, sort: [], filters: [] });
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  install();
});

afterEach(() => {
  vi.restoreAllMocks();
  forgetConnectionKind("lite-1");
});

describe("runReadingRows", () => {
  it("reads every row across more than one window, and releases the result", async () => {
    const handle = stored(numbered(25));
    vi.spyOn(api, "runQuery").mockResolvedValue([handle]);
    const window = vi.spyOn(api, "resultWindow");

    const [result] = await runReadingRows("conn-1", "SELECT * FROM t", "app", undefined, { pageSize: 10 });

    expect(result.rows).toEqual(numbered(25));
    expect(result.stored).toBeUndefined();
    expect(result.columns.map((c) => c.name)).toEqual(["id", "name"]);
    expect(window.mock.calls.map(([, offset, count]) => [offset, count])).toEqual([[0, 10], [10, 10], [20, 5]]);
    expect(await held(handle)).toBe(false);
  });

  it("passes the limit to the run and reads no more than it", async () => {
    const handle = stored(numbered(30));
    const run = vi.spyOn(api, "runQuery").mockResolvedValue([handle]);

    const [result] = await runReadingRows("conn-1", "CALL big()", "app", 12, { pageSize: 5 });

    expect(run).toHaveBeenCalledWith("conn-1", "CALL big()", "app", 12, undefined, undefined);
    expect(result.rows).toEqual(numbered(12));
    expect(await held(handle)).toBe(false);
  });

  it("reads every result of a script, and one with no rows without asking the store", async () => {
    const first = stored(numbered(2));
    const count: ResultHandle_Serialize = { ...stored([]), sql: "UPDATE t SET a = 1", rows_affected: 4 };
    vi.spyOn(api, "runQuery").mockResolvedValue([first, count]);
    const window = vi.spyOn(api, "resultWindow");

    const results = await runReadingRows("conn-1", "SELECT 1; UPDATE t SET a = 1");

    expect(results.map((r) => [r.sql, r.rows.length, r.rows_affected])).toEqual([
      ["SELECT * FROM t", 2, 2],
      ["UPDATE t SET a = 1", 0, 4],
    ]);
    expect(window).toHaveBeenCalledTimes(1);
  });

  it("returns binary values as arrays of bytes, a cut cell whole", async () => {
    const small = [0, 1, 254, 255];
    const big = Array.from({ length: 70 * 1024 }, (_, i) => i % 256);
    const long = "x".repeat(70 * 1024);
    const handle = stored([[small, long], [big, null]], [col("data", "BLOB"), col("note", "TEXT")]);
    vi.spyOn(api, "runQuery").mockResolvedValue([handle]);
    const cell = vi.spyOn(api, "resultCell");

    const [result] = await runReadingRows("conn-1", "SELECT data, note FROM t");

    expect(result.rows).toEqual([[small, long], [big, null]]);
    // Only the two cells over 64 KiB are read on their own.
    expect(cell.mock.calls.map(([, rowId, column]) => [rowId, column])).toEqual([[1, 1], [2, 0]]);
  });

  it("releases a failure's completed results and rethrows the error", async () => {
    const done = stored(numbered(3));
    const failure = new CommandError("Table 'app.nope' doesn't exist", {
      code: 1146,
      statementIndex: 1,
      completedHandles: [done],
    });
    vi.spyOn(api, "runQuery").mockRejectedValue(failure);
    const release = vi.spyOn(api, "resultRelease");

    await expect(runReadingRows("conn-1", "SELECT 1; SELECT * FROM nope")).rejects.toBe(failure);

    expect(release).toHaveBeenCalledWith([done.result_id]);
    expect(await held(done)).toBe(false);
  });

  it("releases every result when a read throws", async () => {
    const first = stored(numbered(2));
    const second = stored(numbered(2));
    vi.spyOn(api, "runQuery").mockResolvedValue([first, second]);
    vi.spyOn(api, "resultWindow").mockRejectedValue(new Error("store went away"));
    const release = vi.spyOn(api, "resultRelease");

    await expect(runReadingRows("conn-1", "SELECT 1; SELECT 2")).rejects.toThrow("store went away");

    expect(release).toHaveBeenCalledWith([first.result_id, second.result_id]);
    expect(await held(first)).toBe(false);
    expect(await held(second)).toBe(false);
  });

  it("keeps the outcome when releasing fails", async () => {
    vi.spyOn(api, "runQuery").mockResolvedValue([stored(numbered(1))]);
    vi.spyOn(api, "resultRelease").mockRejectedValue(new Error("no"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const [result] = await runReadingRows("conn-1", "SELECT 1");

    expect(result.rows).toEqual(numbered(1));
    expect(warn).toHaveBeenCalled();
  });

  it("runs a SQLite file's statement on SQLite", async () => {
    registerConnectionKind("lite-1", "sqlite");
    const handle = stored(numbered(2));
    const sqlite = vi.spyOn(api, "sqliteRunQuery").mockResolvedValue([handle]);
    const mysql = vi.spyOn(api, "runQuery");

    const [result] = await runReadingRows("lite-1", "SELECT * FROM t", "main", 50);

    expect(sqlite).toHaveBeenCalledWith("lite-1", "SELECT * FROM t", 50, undefined);
    expect(mysql).not.toHaveBeenCalled();
    expect(result.rows).toEqual(numbered(2));
    expect(await held(handle)).toBe(false);
  });
});

describe("readStoredRows", () => {
  it("returns the rows a result already carries when nothing is stored", async () => {
    const window = vi.spyOn(api, "resultWindow");
    const rows = await readStoredRows({
      query_id: "q",
      statement_index: 0,
      sql: "SELECT 1",
      columns: [],
      rows: [[1]],
      rows_affected: 1,
      execution_time_ms: 0,
      warnings: [],
      rows_truncated: false,
    });
    expect(rows).toEqual([[1]]);
    expect(window).not.toHaveBeenCalled();
  });
});
