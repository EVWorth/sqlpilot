// Shared setup for the mock backend's tests: install it as the page would,
// and call commands the way the generated bindings do.

import { invoke } from "@tauri-apps/api/core";
import { clearMocks } from "@tauri-apps/api/mocks";
import { vi } from "vitest";
import type { ResultHandle_Serialize, WireValue } from "../../../lib/bindings";
import { installMockBackend } from "..";

/** Install the mock for a URL's query string, e.g. `?mock=connected&fail=connect`. */
export function install(search = "?mock"): void {
  clearMocks();
  window.history.replaceState(null, "", `/${search}`);
  vi.spyOn(console, "info").mockImplementation(() => {});
  installMockBackend();
}

/** A command, answered by the installed mock. */
export function call<T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  return invoke<T>(cmd, args);
}

/** The rejection a command fails with. Fails the test if it succeeds. */
export async function rejection(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
  try {
    await invoke(cmd, args);
  } catch (e) {
    return e;
  }
  throw new Error(`${cmd} succeeded; expected it to fail`);
}

/** A handle with every row of its result, read back from the store. */
export type WholeResult = ResultHandle_Serialize & { rows: WireValue[][] };

/**
 * Run SQL through `run_query` (or `sqlite_run_query`) and read every result
 * back through `result_rows`, for tests that check what a statement
 * returned. Under fake timers, as `settle` runs them.
 */
export async function runWhole(
  args: Record<string, unknown>,
  cmd: "run_query" | "sqlite_run_query" = "run_query",
): Promise<WholeResult[]> {
  const handles = await settle(call<ResultHandle_Serialize[]>(cmd, args));
  return Promise.all(handles.map(async (handle) => {
    const rows: WireValue[][] = [];
    for (let first = 1; first <= handle.row_count; first += 1000) {
      const last = Math.min(handle.row_count, first + 999);
      const rowIds = Array.from({ length: last - first + 1 }, (_, i) => first + i);
      rows.push(...await call<WireValue[][]>("result_rows", { resultId: handle.result_id, rowIds }));
    }
    return { ...handle, rows };
  }));
}

/** Await a command under fake timers, running the clock until it settles. */
export async function settle<T>(pending: Promise<T>, ms = 15_000): Promise<T> {
  // Attached now, so a rejection is not reported as unhandled while the
  // clock runs.
  const outcome = pending.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await vi.advanceTimersByTimeAsync(ms);
  const r = await outcome;
  if (!r.ok) throw r.error;
  return r.value;
}
