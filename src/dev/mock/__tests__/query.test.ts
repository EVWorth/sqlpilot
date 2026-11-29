import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionInfo, ResultHandle_Serialize } from "../../../lib/bindings";
import { call, install, rejection, settle } from "./helpers";

let conn: ConnectionInfo;

const run = (sql: string, session: string | null = null) =>
  settle(call<ResultHandle_Serialize[]>("run_query", { connectionId: conn.id, sql, database: "shop", session }));

describe("run_query scripts", () => {
  beforeEach(async () => {
    install("?mock=connected");
    vi.useFakeTimers();
    conn = await call<ConnectionInfo>("connect", { profileId: "profile-local" });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("carries the statements that ran before a failure as completedHandles", async () => {
    const error = await settle(
      rejection("run_query", {
        connectionId: conn.id,
        sql: "SELECT 1; SELECT 2; SELECT * FROM nope",
        database: "shop",
        session: null,
      }),
    );
    expect(error).toMatchObject({ code: 1146, statementIndex: 2 });
    const completed = (error as { completedHandles?: ResultHandle_Serialize[] }).completedHandles;
    expect(completed?.map((r) => r.statement_index)).toEqual([0, 1]);
  });

  it("leaves completedHandles off when the first statement fails", async () => {
    const error = await settle(
      rejection("run_query", { connectionId: conn.id, sql: "SELECT * FROM nope", database: "shop", session: null }),
    );
    expect(error).not.toHaveProperty("completedHandles");
  });

  it("reports a tab session's transaction state on the last result only", async () => {
    const opened = await run("BEGIN; UPDATE orders SET total = 1 WHERE id = 3", "tab-1");
    expect(opened[0].transaction).toBeUndefined();
    expect(opened[1].transaction).toBe("open");
    expect((await run("COMMIT", "tab-1"))[0].transaction).toBe("none");
    // No session, no transaction state.
    expect((await run("SELECT 1"))[0].transaction).toBeUndefined();
  });

  it("reports a tab session's transaction state on a failure too", async () => {
    const failed = (sql: string, session: string | null) =>
      settle(rejection("run_query", { connectionId: conn.id, sql, database: "shop", session }));

    const error = await failed("BEGIN; SELECT * FROM nope", "tab-2");
    expect(error).toMatchObject({ statementIndex: 1, transaction: "open" });

    await run("ROLLBACK", "tab-2");
    expect(await failed("SELECT * FROM nope", "tab-2")).toMatchObject({ transaction: "none" });
    // No session, no transaction state.
    expect(await failed("BEGIN; SELECT * FROM nope", null)).not.toHaveProperty("transaction");
  });
});
