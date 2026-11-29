# Backend-owned results

Status: done. Every query result the app runs is kept in the store, the
agents' MCP tools included, with no setting to turn it off and no other path
left (`execute_query`, `sqlite_execute` and `MemoryGuard` are gone). Callers
that want values rather than a grid read theirs back at once ("What reads
results whole" below); EXPLAIN reads its plan back the same way.
Tracking issue: #967.

## Why

A query result is built whole in the backend, sent whole to the webview in one
IPC message, and kept whole in the webview until its tab closes. Measured on
v1.5.1 (`cargo test -p mas-core --release --test memory_baseline`, and the same
JSON parsed in Chromium):

|                            | 100,000 narrow rows | 100 rows of 1 MB BLOB |
| -------------------------- | ------------------- | --------------------- |
| Cell data                  | 12.8 MB             | 100 MB                |
| Backend, rows held         | 83.7 MB             | 103 MB (peak 204 MB)  |
| IPC JSON                   | 14.6 MB             | 357 MB                |
| Backend peak (rows + JSON) | 106 MB              | 461 MB                |
| Webview, parsed rows       | 23.7 MB             | 400 MB                |

Export makes it worse: the webview sends the whole result back to the backend
and receives the file's text in return.

The row limit and a free-memory guard (`MemoryGuard`, since removed) bounded
how big a result could get. Neither removed a copy. This design removes them: the backend owns the result, and the webview
holds only the rows on screen.

## Shape

```
server ──rows──▶ executor ──batches──▶ result store (SQLite file)
                                            │
                     window of rows ◀───────┤  result_window(id, range, sort, filter)
                     one full cell  ◀───────┤  result_cell(id, row, column)
                     export file    ◀───────┘  result_export(id, format, path)
```

The grid asks for the rows it is showing plus a margin, and drops rows that
scroll away. There is no "load more": the whole result is in the store and the
scrollbar covers all of it.

## The store

One SQLite database file per app run, in the app's cache directory, with one
table per result. SQLite because:

- memory stays bounded by its page cache and the rest is on disk, with no
  spill logic of our own;
- sort and filter are `ORDER BY` and `WHERE`, so the grid does not need the
  rows to sort them;
- BLOBs are stored as bytes, once;
- `rusqlite` is already bundled for history and for the user's SQLite files.

A result table has one column per result column, in order, named by position
(`c0`, `c1`, …) so duplicate and empty column names need no escaping. `rowid`
is the row's position in the result as the server returned it, starting at 1.
That is the row's identity: selection, pending edits and "row 4,812" all use
it, and it does not change when the view is sorted or filtered.

Values are stored in SQLite's own types. The result's column metadata keeps
the server's type, which decides how a column is read back and compared:

| Server value                 | Stored as | Notes                                       |
| ---------------------------- | --------- | ------------------------------------------- |
| NULL                         | NULL      |                                             |
| integers up to 32 bits, BOOL | INTEGER   |                                             |
| unsigned above `i64::MAX`    | TEXT      | sorted and compared as a number             |
| FLOAT, DOUBLE                | REAL      |                                             |
| DECIMAL                      | TEXT      | kept exact; sorted and compared as a number |
| text, dates, JSON            | TEXT      |                                             |
| binary                       | BLOB      |                                             |

A cell comes back as exactly the value that went in. `BIGINT` already travels
as text, so JSON cannot round it, and is stored as text like `DECIMAL`. The
store records, per column, which kind its integer cells and its text cells
are; the rare cell that differs is noted in a side table.

## Writing

The executor hands rows to the store in batches as they arrive, inside one
transaction per result. It never holds more than a batch. What the command
returns is a handle:

```rust
pub struct ResultHandle {
    pub result_id: String,
    pub statement_index: usize,
    pub sql: String,
    pub columns: Vec<ColumnMeta>,
    pub row_count: u64,
    pub rows_affected: u64,
    pub execution_time_ms: u64,
    pub warnings: Vec<String>,
    pub truncation_reason: Option<TruncationReason>,
    pub transaction: Option<TransactionState>,
}
```

Results of the user's SQLite files (`mas-sqlite`) go through the same store.

## Reading

```rust
result_window(result_id, offset, count, sort: Vec<SortKey>, filters: Vec<ResultFilter>)
    -> ResultWindow { rows: Vec<Vec<Cell>>, row_ids: Vec<u64>, matching_rows: u64 }
result_cell(result_id, row_id, column) -> WireValue     // the full value
result_export(result_id, format, path, sort, filters, row_ids?) -> ExportSummary
result_release(result_ids)
```

- **Large cells.** A window carries at most a fixed number of bytes of each
  cell (64 KB to start). A longer value arrives as its first bytes plus its
  real length; the cell viewer, a copy or an edit fetches the whole value with
  `result_cell`.
- **Binary.** Bytes cross IPC as base64 in a tagged object, never as an array
  of numbers.
- **Sort and filter** are translated to SQL in one place in the backend. The
  operators are the ones `src/lib/grid-filter.ts` has today, and the same test
  cases run against both until the frontend version is deleted.
- **Export and copy** read from the store. An export is written straight to
  the chosen file; nothing passes through the webview.

## As built

- **`run_query`** takes the SQL, database, row limit, offset and session and
  returns `Vec<ResultHandle>`. The fetch loop writes rows to a sink that
  appends them to the store in batches of 1,000 rows or 4 MiB. It is the only
  sink: EXPLAIN runs into the store too, and reads its plan back with
  `ResultStore::query_result` and frees it.
- **A statement with no rows stores nothing.** Its handle has `row_count` 0
  and an id the store does not know, so a window is only asked for when
  `row_count` is above zero.
- **A failing script** returns the handles of the statements that completed
  (`completedHandles` on the error), including when the failing statement is
  the first, so nothing is left that cannot be released.
- **A full store** cuts that result short with `truncation_reason`
  `store_full` and the script carries on.
- **Measured** on MySQL 8, release build, against the baseline above:

  |                             | 100,000 narrow rows | 100 rows of 1 MB BLOB |
  | --------------------------- | ------------------- | --------------------- |
  | Backend peak                | 15.8 MB (was 106)   | 86.6 MB (was 461)     |
  | Sent to the webview         | 0.06 MB (was 14.6)  | 8.4 MB (was 357)      |
  | Time to store               | 263 ms              | 265 ms                |
  | A 200-row window, with JSON | 0.2 ms              | 38.9 ms               |

  "Sent to the webview" is the handles plus one window: 200 rows for the
  narrow case, all 100 rows cut to 64 KiB each for the BLOB case.
- **A view is computed once.** The first read of a sort or filter writes the
  ordered row ids to a table beside the result, with an index from row id to
  position; every later window, id lookup or position lookup is a seek. A
  sort is done in a private scratch database so other results stay readable
  meanwhile. Three views are kept per result. On 100,000 narrow rows the
  first read of a text sort takes about 120 ms and every read after it about
  0.1 ms, at any depth.
- **Whole rows and positions.** `result_rows` returns whole rows by id (at
  most 1,000 rows or 64 MiB a call); `result_row_ids`, `result_row_position`
  and `result_order` say which rows are where in a view. The grid needs them
  for selection, keyboard movement, copy and edit.
- **Wide results.** The bundled SQLite is built with its column limit raised
  to 32,767 (`src-tauri/.cargo/config.toml`), checked at runtime when the
  store opens and by a 4,096-column test. Connections to the user's own
  SQLite files keep the standard 2,000.
- **SQLite files.** `sqlite_run_query` puts a SQLite file's results in the
  same store. A BLOB is stored as the text `<blob N bytes>` and every column
  is text, as SQLite results were always shown.

## The grid over the store

- **Every grid run.** Every run that fills the results grid goes through
  `run_query` or `sqlite_run_query` (`resultStore.executeQuery`, through
  `DataSource.runStored`). That covers the editor, the schema tree's table and
  DDL tabs, history re-runs, statements from the designer and the routine
  viewer's DROP, and the refresh after a grid save.
- **What reads results whole.** The app's own reads, not the grid's, go
  through `lib/run-statement.ts`, which runs them into the store too and reads
  every row straight back (`runReadingRows` in `src/lib/stored-rows.ts`):
  - the admin tabs and dialogs (status, users, roles, replication, variables)
  - row counts
  - import, the schema tree's DROP, TRUNCATE and RENAME, and the grid save's
    fallback when the tab's session cannot take the edits
  - the routine viewer's result sets

  It reads in windows of 1,000 rows, fetches any cell the window cut at
  64 KiB whole, and releases the results before it returns, on a failure
  (`completedHandles`) and when a read throws as well. A SQLite connection
  goes to `sqlite_run_query`.
  The routine viewer draws a procedure's result sets in its own table, so it
  asks for at most the editor's row limit, or 10,000 rows with the limit off.
  Agents on the MCP server run through the same store in Rust: the
  workspace runs the statement into it, reads the rows back
  (`ResultStore::query_result`, capped by the statement's limit) and
  releases them, on errors too.
- **A stored result** is a `QueryResult` with `rows` empty and a `stored`
  reference (`src/lib/stored-result.ts`), so result tabs, banners, history
  and paging read the same fields they always have. Its size is
  `resultRowCount`, never `rows.length`.
- **Reading.** `src/lib/store-row-source.ts` is a `RowSource` over the
  store: it reads the rows on screen plus a screen either side, in pages of
  200, and keeps the last 50 pages.
- **Freeing.** A stored result is released when no tab holds it any more:
  the tab ran again, closed, or its connection closed. A tab that is only
  hidden keeps its results.
- **Copy and export** take every row of the grid's current view, in its
  order, whichever kind of result it is. The clipboard write starts inside
  the click or key press and is filled in when the rows arrive
  (`src/lib/clipboard.ts`), because WebKit can refuse a write made after an
  await. That has been tested in Chromium and jsdom, not in WebKit.
- **Filters on binary values** match only "is NULL" and "is not NULL", for
  both kinds of result, so the setting does not change what a filter shows.
- **The agent's result context** carries at most the first 1,000 rows of a
  stored result and says it was cut.

## Lifetime

A result belongs to the editor tab that ran it. It is released when the tab
runs again, closes, or its connection closes. A tab that is not shown keeps its
result ids, not its rows. The store file is deleted on exit, and any file left
by a crash is deleted at the next start.

The store has a size budget (a setting). A run that would exceed it stops
reading and reports the result as truncated (`store_full`). It replaced
`MemoryGuard`'s free-memory check.

## What stays as it is

- The row limit setting. It also protects the server from an accidental
  `SELECT *` on a huge table, so it stays a preference. Whether its default
  should rise once results are cheap to hold is a separate decision.
- Grid edits still run as statements on the tab's session
  (`apply_grid_edits`). Pending edits are keyed by row id.

## Security

Results are written to disk, which they are not today. The file is created
with owner-only permissions in the app's private cache directory, is never
synced or backed up by the app, and is removed on exit and at start. Read
`docs/SECURITY.md` before changing where it lives. An in-memory store with the
same interface is possible if on-disk results are unacceptable for a user; it
would bring back a memory ceiling.

## Open points

- **Sorting a large result** spills to SQLite's own temporary files, which go
  to the system temporary directory rather than the cache directory. They are
  unlinked as soon as they are opened on Unix.
- **SQLite-file results** are stored as text. Storing real types would let
  numeric columns sort as numbers and BLOBs open in the viewer.
- **A build started outside `src-tauri/`** does not pick up the raised column
  limit; the store then refuses results wider than 2,000 columns.

## Stages

Each stage is one or more PRs into `dev`, and each re-runs the baseline.

1. **Store and commands.** The store in `mas-core`, the executor writing into
   it, `result_window`, `result_cell`, `result_release`, bindings, API and
   mock. Nothing in the UI uses them yet.
2. **Grid on windows.** The results grid reads windows; sort and filter run in
   the backend; hidden tabs keep ids. Done, behind the setting.
3. **Everything that reads rows.** Copy, export, the cell and BLOB viewers,
   grid edits, row counts, the agent's result context. Done, behind the
   setting.
4. **On by default.** Done in 1.7.0, then the setting was removed.
5. **Remove the old path.** Done: every caller and the MCP tools run through
   the store; `execute_query`, `sqlite_execute`, the whole-result executor
   methods and `MemoryGuard` are deleted.

## Risks

- **Write speed.** Inserting must not make ordinary queries feel slower.
  Target: 100,000 narrow rows stored in under 300 ms. Measure in stage 1.
- **Sort and filter drift** from what the grid does now (NULL order, numeric
  text, case). Covered by running the existing cases against both.
- **Scroll latency.** Each window is an IPC round trip. Fetch a margin around
  the viewport and keep the last few windows.
- **Disk use** for very large results; bounded by the budget above.
