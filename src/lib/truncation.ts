import type { TruncationReason } from "./bindings";

/**
 * What to tell someone whose result set came back short.
 *
 * The banner used to say the same thing either way — "add a LIMIT clause" —
 * which is wrong advice when the cap was not the row limit. Someone already
 * running `LIMIT 10000` reads that and raises the limit, which cannot work
 * when the constraint was space, and a larger limit asks for more of it
 * (#413).
 */
export function truncationMessage(
  rowsShown: number,
  reason: TruncationReason | null | undefined,
): string {
  const shown = rowsShown.toLocaleString();
  switch (reason) {
    case "row_limit":
      // The control is the toolbar's LIMIT box, not Settings, and "fetch
      // fewer rows" was no help to someone who wanted more (#853).
      return `Results truncated to ${shown} rows by the row limit. `
        + `Raise the LIMIT in the toolbar, or page with ‹ ›.`;
    case "store_full":
      // The result store reached its budget. Not something a larger LIMIT
      // can buy.
      return `Results stopped at ${shown} rows — the space SQLPilot keeps results in is full. `
        + `A larger LIMIT will not help; close other result tabs, or narrow the query with a WHERE clause.`;
    case null:
    case undefined:
      // A result from a backend that predates truncation_reason, or one
      // built by hand. Say what is known and claim nothing about why.
      return `Results truncated to ${shown} rows.`;
    default:
      // A reason added in Rust fails to compile here until it has its own
      // message; one that arrives anyway still gets the plain one.
      reason satisfies never;
      return `Results truncated to ${shown} rows.`;
  }
}

/** Asks the toolbar's LIMIT box to take focus, from the truncation banner (#853). */
export const FOCUS_ROW_LIMIT_EVENT = "sqlpilot:focus-row-limit";
