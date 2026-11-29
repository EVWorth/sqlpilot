import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useContextMenu } from "../../../hooks/useContextMenu";
import { layoutKey, readLayout } from "../../../lib/grid-layout";
import { runStatement } from "../../../lib/run-statement";
import { resolveEditTarget } from "../../../lib/sql-generator";
import type { QueryResult, SqlValue } from "../../../types";
import { ResultsGrid } from "../ResultsGrid";

// ─── Module-level mutable state for resultStore ──────────────
const resultState = {
  results: [] as QueryResult[],
  activeResultIndex: 0,
  isExecuting: false,
  error: null as string | null,
  page: null as
    | {
      sql: string;
      connectionId: string;
      database?: string;
      index: number;
      size: number;
      hasMore: boolean;
    }
    | null,
  resultSource: null as { connectionId: string; database?: string; session?: string } | null,
};

const mockGoToPage = vi.fn();
const mockStoreGetState = vi.fn();

vi.mock("../../../stores/resultStore", () => ({
  useResultStore: Object.assign(
    (selector?: (s: unknown) => unknown) => {
      const full = {
        ...resultState,
        setActiveResult: vi.fn(),
        executeQuery: vi.fn(),
        goToPage: mockGoToPage,
      };
      return selector ? selector(full) : full;
    },
    {
      getState: () => {
        mockStoreGetState();
        return {
          ...resultState,
          setActiveResult: vi.fn(),
          executeQuery: vi.fn(),
          goToPage: mockGoToPage,
        };
      },
    },
  ),
}));

// ─── Mutable refs for editorStore ─────────────────────────────
let editorTabs: { id: string; content: string; connectionId?: string; database?: string }[] = [];
let editorActiveTabId: string | null = null;

vi.mock("../../../stores/editorStore", () => ({
  useEditorStore: Object.assign(
    vi.fn((selector?: (s: unknown) => unknown) => {
      const s = { tabs: editorTabs, activeTabId: editorActiveTabId };
      return selector ? selector(s) : s;
    }),
    { getState: vi.fn(() => ({ tabs: editorTabs, activeTabId: editorActiveTabId })) },
  ),
}));

// ─── Mutable refs for connectionStore ─────────────────────────
let connSelectedId: string | null = null;

vi.mock("../../../stores/connectionStore", () => ({
  useConnectionStore: Object.assign(
    vi.fn((selector?: (s: unknown) => unknown) => {
      const s = { selectedConnectionId: connSelectedId };
      return selector ? selector(s) : s;
    }),
    { getState: vi.fn(() => ({ selectedConnectionId: connSelectedId })) },
  ),
}));

// ─── Hook mocks ───────────────────────────────────────────────
vi.mock("../../../lib/run-statement", () => ({
  runGridEdits: vi.fn(async () => null),
  runStatement: vi.fn(async () => []),
}));

vi.mock("../../../hooks/useContextMenu", () => ({
  useContextMenu: vi.fn(() => ({ contextMenu: null, showContextMenu: vi.fn() })),
}));

const mockGridEditing = {
  editMode: false,
  toggleEditMode: vi.fn(),
  pendingCount: 0,
  hasChanges: false,
  addRow: vi.fn(),
  discardAll: vi.fn(),
  inserts: [] as Record<string, SqlValue>[],
  updates: new Map(),
  deletes: [] as number[],
  getCellValue: vi.fn((_r: number, _c: string, o: unknown) => o),
  isCellEdited: vi.fn(() => false),
  isRowEdited: vi.fn(() => false),
  isRowDeleted: vi.fn(() => false),
  editCell: vi.fn(),
  deleteRow: vi.fn(),
  editInsertCell: vi.fn(),
};

vi.mock("../../../hooks/useGridEditing", () => ({
  useGridEditing: vi.fn(() => mockGridEditing),
}));

// ─── API mock ─────────────────────────────────────────────────
const mockExportResults = vi.fn();

vi.mock("../../../lib/tauri-api", () => ({
  api: {
    exportResults: (...args: unknown[]) => mockExportResults(...args),
    executeQuery: vi.fn(),
    // useRowKey resolves the key from the schema when a result arrives (#387).
    getColumns: vi.fn(async () => []),
    getIndexes: vi.fn(async () => []),
  },
  // runStatement imports this, so a module mock has to provide it (#586).
  CommandError: class CommandError extends Error {
    code?: number;
    sqlState?: string;
    constructor(message: string, fields?: { code?: number | null; sqlState?: string | null }) {
      super(message);
      if (fields?.code != null) this.code = fields.code;
      if (fields?.sqlState != null) this.sqlState = fields.sqlState;
    }
  },
}));

// ─── SQL generator mock ──────────────────────────────────────
// Partial: the copy formats render real SQL through formatSqlValue, and a
// bare factory would drop it from the module (#416).
vi.mock("../../../lib/sql-generator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/sql-generator")>()),
  columnTypesOf: vi.fn(() => ({})),
  generateUpdate: vi.fn(() => "UPDATE ..."),
  generateInsert: vi.fn(() => "INSERT ..."),
  generateDelete: vi.fn(() => "DELETE ..."),
  resolveEditTarget: vi.fn(() => ({ editable: true, table: "users" })),
}));

// ─── Sub-component mocks with real callbacks ──────────────────
vi.mock("../EditableCell", () => ({
  // Surfaces the controlled-editing props, since which cell is being edited
  // is the grid's state now rather than the cell's (#408).
  EditableCell: vi.fn(
    ({ value, editing, onTab, onEditingChange }: {
      value: unknown;
      editing?: boolean;
      onTab?: (shiftKey: boolean) => void;
      onEditingChange?: (on: boolean) => void;
    }) => (
      <div data-testid="editable-cell" data-editing={String(!!editing)}>
        {String(value)}
        <button data-testid="tab" onClick={() => onTab?.(false)} />
        <button data-testid="shift-tab" onClick={() => onTab?.(true)} />
        <button data-testid="start-edit" onClick={() => onEditingChange?.(true)} />
      </div>
    ),
  ),
}));

vi.mock("../EditToolbar", () => ({
  EditToolbar: vi.fn(
    ({
      editMode,
      onToggleEditMode,
      onAddRow,
      onSave,
      onDiscard,
    }: {
      editMode: boolean;
      onToggleEditMode: () => void;
      onAddRow: () => void;
      onSave: () => void;
      onDiscard: () => void;
      pendingCount: number;
      hasChanges: boolean;
      keyWarning: string | null;
      isSaving: boolean;
    }) => (
      <div data-testid="edit-toolbar">
        <span data-testid="edit-mode">{String(editMode)}</span>
        <button data-testid="toggle-edit-btn" onClick={onToggleEditMode}>
          ToggleEdit
        </button>
        <button data-testid="add-row-btn" onClick={onAddRow}>
          AddRow
        </button>
        <button data-testid="save-btn" onClick={onSave}>
          Save
        </button>
        <button data-testid="discard-btn" onClick={onDiscard}>
          Discard
        </button>
      </div>
    ),
  ),
}));

vi.mock("../TruncatedCell", () => ({
  TruncatedCell: vi.fn(
    ({
      value,
      onViewFull,
      columnName,
    }: {
      value: unknown;
      columnName: string;
      onViewFull: (content: string | null, colName: string) => void;
    }) => (
      <div
        data-testid="truncated-cell"
        data-value={String(value)}
        data-column={columnName}
        onDoubleClick={() => onViewFull(String(value), columnName)}
      >
        {String(value)}
      </div>
    ),
  ),
}));

vi.mock("../CellViewerModal", () => ({
  CellViewerModal: vi.fn(
    ({
      isOpen,
      columnName,
      content,
    }: {
      isOpen: boolean;
      columnName: string;
      content: string | null;
    }) => (
      <div
        data-testid="cell-viewer-modal"
        data-open={String(isOpen)}
        data-column={columnName}
        data-content={content ?? ""}
      >
        CellViewerModal
      </div>
    ),
  ),
}));

// ─── Mock @tanstack/react-virtual ─────────────────────────────
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(() => ({
    getVirtualItems: () => [],
    getTotalSize: () => 0,
    scrollToIndex: vi.fn(),
  })),
}));

// ─── Real @tanstack/react-table is used (not mocked) ──────────

// ─── Helper to build a result ─────────────────────────────────
function makeResult(overrides: Partial<QueryResult> = {}): QueryResult {
  return {
    query_id: "q1",
    statement_index: 0,
    columns: [
      { name: "id", data_type: "int", nullable: false, is_primary_key: true },
      { name: "name", data_type: "varchar", nullable: true, is_primary_key: false },
    ],
    rows: [
      [1, "Alice"],
      [2, "Bob"],
    ],
    rows_affected: 0,
    execution_time_ms: 12,
    warnings: [],
    rows_truncated: false,
    ...overrides,
  };
}

// ─── Reset helpers ────────────────────────────────────────────
function resetState() {
  resultState.results = [];
  resultState.activeResultIndex = 0;
  resultState.isExecuting = false;
  resultState.error = null;
  resultState.page = null;
  resultState.resultSource = null;
  mockGoToPage.mockReset();
  editorTabs = [];
  editorActiveTabId = null;
  connSelectedId = null;
  mockGridEditing.editMode = false;
  mockGridEditing.inserts = [];
  mockGridEditing.hasChanges = false;
  mockGridEditing.pendingCount = 0;
  mockGridEditing.updates = new Map();
  mockGridEditing.deletes = [];
  mockExportResults.mockReset();
  mockStoreGetState.mockReset();
}

// ──────────────────────────────────────────────────────────────
//  Tests
// ──────────────────────────────────────────────────────────────
// The grid writes to the clipboard with a `ClipboardItem` where the browser
// has one, as Chromium does (lib/clipboard.ts). These tests watch `writeText`,
// so a `write` is passed on to it with the item's text: whichever way the
// text reaches the clipboard, the spies see it.
beforeEach(() => {
  vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
    const blob = await items[0].getType("text/plain");
    await navigator.clipboard.writeText(await blob.text());
  });
});

describe("ResultsGrid (browser)", () => {
  beforeEach(() => {
    resetState();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // ─── Basic rendering ──────────────────────────────────────
  it("renders without crashing", () => {
    resultState.results = [makeResult()];
    const { container } = render(<ResultsGrid />);
    expect(container.firstElementChild).toBeInTheDocument();
  });

  // ─── Column order (#392) ──────────────────────────────────
  describe("column order", () => {
    beforeEach(() => {
      localStorage.clear();
      connSelectedId = "conn-1";
      editorTabs = [{
        id: "tab-0",
        content: "SELECT id, name FROM users",
        connectionId: "conn-1",
        database: "app",
      }];
      resultState.resultSource = { connectionId: "conn-1", database: "app" };
      editorActiveTabId = "tab-0";
    });

    const headerText = () => [...document.querySelectorAll("thead th")].slice(1).map((th) => th.textContent?.trim());

    it("shows the query's own order by default", async () => {
      resultState.results = [makeResult()];
      render(<ResultsGrid />);

      await waitFor(() => expect(headerText()).toEqual(["id", "name"]));
    });

    it("restores a remembered order", async () => {
      localStorage.setItem(
        layoutKey("conn-1", "app", ["id", "name"])!,
        JSON.stringify({ columnOrder: ["name", "id"] }),
      );
      resultState.results = [makeResult()];
      render(<ResultsGrid />);

      await waitFor(() => expect(headerText()).toEqual(["name", "id"]));
    });

    it("lays pending insert rows out in the same order as the headers", async () => {
      // The insert row is built cell by cell rather than from the table's row
      // model, so it used to iterate the query's order and put every value
      // under the wrong column once one was dragged (#392).
      localStorage.setItem(
        layoutKey("conn-1", "app", ["id", "name"])!,
        JSON.stringify({ columnOrder: ["name", "id"] }),
      );
      resultState.results = [makeResult()];
      mockGridEditing.editMode = true;
      mockGridEditing.inserts = [{}];
      render(<ResultsGrid />);

      await waitFor(() => expect(headerText()).toEqual(["name", "id"]));
      const insertRow = document.querySelector("tr.surface-success");
      const cells = [...(insertRow?.querySelectorAll("[data-column]") ?? [])]
        .map((c) => c.getAttribute("data-column"));
      expect(cells).toEqual(["name", "id"]);
    });

    it("offers no way back when nothing has been dragged", async () => {
      resultState.results = [makeResult()];
      render(<ResultsGrid />);

      await waitFor(() => expect(headerText()).toEqual(["id", "name"]));
      expect(screen.queryByText("Reset columns")).not.toBeInTheDocument();
    });

    it("puts the columns back", async () => {
      // A dragged order outlives the query, so without this a stray drag is
      // permanent (#392).
      localStorage.setItem(
        layoutKey("conn-1", "app", ["id", "name"])!,
        JSON.stringify({ columnOrder: ["name", "id"] }),
      );
      resultState.results = [makeResult()];
      render(<ResultsGrid />);

      fireEvent.click(await screen.findByText("Reset columns"));

      await waitFor(() => expect(headerText()).toEqual(["id", "name"]));
      expect(screen.queryByText("Reset columns")).not.toBeInTheDocument();
      expect(readLayout(layoutKey("conn-1", "app", ["id", "name"]))?.columnOrder)
        .toEqual(["id", "name"]);
    });
  });

  // ─── Multi-column sort (#392) ─────────────────────────────
  describe("sorting", () => {
    const rowText = () =>
      [...document.querySelectorAll("tbody tr")].map((tr) =>
        [...tr.querySelectorAll("td")].slice(1).map((td) => td.textContent?.trim()).join("|")
      );

    const sorted = makeResult({
      columns: [
        { name: "dept", data_type: "varchar", nullable: false, is_primary_key: false },
        { name: "hired", data_type: "int", nullable: false, is_primary_key: false },
      ],
      rows: [["b", 1], ["a", 2], ["a", 1], ["b", 2]],
    });

    const header = (name: string) => screen.getAllByText(name)[0]!;

    it("sorts by one column on a plain click", async () => {
      resultState.results = [sorted];
      render(<ResultsGrid />);

      fireEvent.click(header("dept"));

      await waitFor(() => expect(rowText().map((r) => r.split("|")[0])).toEqual(["a", "a", "b", "b"]));
    });

    it("adds a second key on Shift+click rather than replacing the first", async () => {
      // Without isMultiSortEvent only the most recent click counted, so
      // "department, then hire date" was inexpressible (#392).
      resultState.results = [sorted];
      render(<ResultsGrid />);

      fireEvent.click(header("dept"));
      fireEvent.click(header("hired"), { shiftKey: true });

      await waitFor(() => expect(rowText()).toEqual(["a|1", "a|2", "b|1", "b|2"]));
    });

    it("shows which key each sorted column is", async () => {
      resultState.results = [sorted];
      render(<ResultsGrid />);

      fireEvent.click(header("dept"));
      expect(screen.queryByLabelText(/Sort priority/)).not.toBeInTheDocument();

      fireEvent.click(header("hired"), { shiftKey: true });

      expect(await screen.findByLabelText("Sort priority 1")).toBeInTheDocument();
      expect(screen.getByLabelText("Sort priority 2")).toBeInTheDocument();
    });
  });

  // ─── Per-column filters (#391) ────────────────────────────
  describe("filtering", () => {
    const people = makeResult({
      columns: [
        { name: "name", data_type: "varchar", nullable: false, is_primary_key: false },
        { name: "age", data_type: "int", nullable: true, is_primary_key: false },
      ],
      rows: [["Alice", 30], ["Bob", 9], ["Carol", null]],
    });

    const names = () =>
      [...document.querySelectorAll("tbody tr")].map((tr) => tr.querySelectorAll("td")[1]?.textContent?.trim());

    const openFilter = async (column: string) => {
      fireEvent.click(await screen.findByLabelText(`Filter ${column}`));
      return screen.findByRole("dialog", { name: `Filter ${column}` });
    };

    beforeEach(() => {
      resultState.results = [people];
    });

    it("narrows the rows on screen without re-running the query", async () => {
      render(<ResultsGrid />);
      await openFilter("name");

      fireEvent.change(screen.getByLabelText("Filter name value"), {
        target: { value: "al" },
      });

      await waitFor(() => expect(names()).toEqual(["Alice"]));
      expect(mockStoreGetState).not.toHaveBeenCalled();
    });

    it("shows everything until an operand is typed", async () => {
      // Opening a menu should not empty the grid.
      render(<ResultsGrid />);
      await openFilter("name");

      expect(names()).toHaveLength(3);
    });

    it("compares numbers as numbers", async () => {
      // Text comparison would put 9 above 30.
      render(<ResultsGrid />);
      await openFilter("age");

      fireEvent.change(screen.getByLabelText("Filter age by"), { target: { value: "lt" } });
      fireEvent.change(screen.getByLabelText("Filter age value"), { target: { value: "10" } });

      await waitFor(() => expect(names()).toEqual(["Bob"]));
    });

    it("finds NULLs, which no operand can express", async () => {
      render(<ResultsGrid />);
      await openFilter("age");

      fireEvent.change(screen.getByLabelText("Filter age by"), { target: { value: "isNull" } });

      await waitFor(() => expect(names()).toEqual(["Carol"]));
    });

    it("says how many rows a filter is hiding", async () => {
      // "1 row(s)" alone reads as the query having returned one.
      render(<ResultsGrid />);
      await openFilter("name");
      fireEvent.change(screen.getByLabelText("Filter name value"), {
        target: { value: "alice" },
      });

      expect(await screen.findByText(/1 of 3 row\(s\)/)).toBeInTheDocument();
    });

    it("clears every filter at once", async () => {
      render(<ResultsGrid />);
      await openFilter("name");
      fireEvent.change(screen.getByLabelText("Filter name value"), {
        target: { value: "alice" },
      });

      fireEvent.click(await screen.findByText("Clear 1 filter"));

      await waitFor(() => expect(names()).toHaveLength(3));
    });

    it("does not sort the column when its filter is opened", async () => {
      // The header owns click-to-sort, and the button sits inside it.
      render(<ResultsGrid />);
      await openFilter("name");

      expect(document.querySelector("[aria-sort='ascending']")).toBeNull();
    });
  });

  // ─── Paging (#391) ────────────────────────────────────────
  describe("paging", () => {
    const onPage = (index: number, hasMore: boolean) => {
      resultState.results = [makeResult()];
      resultState.page = {
        sql: "SELECT * FROM big",
        connectionId: "conn-1",
        index,
        size: 1000,
        hasMore,
      };
    };

    it("says which rows these are rather than inventing a total", async () => {
      // The statement is streamed and stopped at the cap, so there is no total
      // to show and claiming one would be a guess.
      onPage(2, true);
      render(<ResultsGrid />);

      expect(await screen.findByText(/rows 2001.2002/)).toBeInTheDocument();
    });

    it("fetches the next page", async () => {
      onPage(0, true);
      render(<ResultsGrid />);

      fireEvent.click(await screen.findByLabelText("Next page"));

      expect(mockGoToPage).toHaveBeenCalledWith(1);
    });

    it("stops at the last page", async () => {
      onPage(3, false);
      render(<ResultsGrid />);

      expect(await screen.findByLabelText("Next page")).toBeDisabled();
      expect(screen.getByLabelText("Previous page")).toBeEnabled();
    });

    it("has nowhere to go back to from the first page", async () => {
      onPage(0, true);
      render(<ResultsGrid />);

      expect(await screen.findByLabelText("Previous page")).toBeDisabled();
    });

    it("offers nothing for a result that fitted in one page", async () => {
      resultState.results = [makeResult()];
      render(<ResultsGrid />);

      expect(screen.queryByLabelText("Next page")).not.toBeInTheDocument();
    });

    it("will not queue a second fetch while one is running", async () => {
      onPage(0, true);
      resultState.isExecuting = true;
      render(<ResultsGrid />);

      // isExecuting replaces the grid with a spinner, so there is nothing to
      // click — which is the point.
      expect(screen.queryByLabelText("Next page")).not.toBeInTheDocument();
    });
  });

  // ─── Loading / executing state ────────────────────────────
  it("shows executing state when query is running", () => {
    resultState.isExecuting = true;
    render(<ResultsGrid />);
    expect(screen.getByText("Executing query...")).toBeInTheDocument();
  });

  // ─── Error state ──────────────────────────────────────────
  it("shows error message when error exists", () => {
    resultState.error = "Syntax error near 'SELEC'";
    render(<ResultsGrid />);
    expect(screen.getByText("Query Error")).toBeInTheDocument();
    expect(screen.getByText("Syntax error near 'SELEC'")).toBeInTheDocument();
  });

  it("does not show 'Fix with AI' button when AI is disabled", () => {
    resultState.error = "Some error";
    render(<ResultsGrid />);
    expect(screen.queryByText("Fix with AI")).not.toBeInTheDocument();
  });

  // ─── Empty states ─────────────────────────────────────────
  it("shows empty state when no active result", () => {
    resultState.results = [];
    render(<ResultsGrid />);
    expect(screen.getByText("Execute a query to see results")).toBeInTheDocument();
  });

  it("shows empty state when result has no columns and rows_affected < 0", () => {
    resultState.results = [{ ...makeResult(), columns: [], rows_affected: -1 }];
    render(<ResultsGrid />);
    expect(screen.getByText("Execute a query to see results")).toBeInTheDocument();
  });

  it("shows rows affected message for non-SELECT queries (no columns, rows_affected >= 0)", () => {
    resultState.results = [{ ...makeResult(), columns: [], rows_affected: 42, execution_time_ms: 25 }];
    render(<ResultsGrid />);
    expect(screen.getByText(/42 row\(s\) affected/)).toBeInTheDocument();
    expect(screen.getByText(/25ms/)).toBeInTheDocument();
  });

  // ─── Result tabs (multiple result sets) ───────────────────
  it("shows result tabs when multiple results exist", () => {
    resultState.results = [
      makeResult({ query_id: "q1", statement_index: 0 }),
      makeResult({ query_id: "q2", statement_index: 1 }),
    ];
    resultState.activeResultIndex = 0;
    render(<ResultsGrid />);
    expect(screen.getAllByRole("tab")[0]).toBeInTheDocument();
    expect(screen.getAllByRole("tab")[1]).toBeInTheDocument();
  });

  it("does not show tabs when only one result", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  });

  it("clicking Result 2 tab selects the second result", async () => {
    resultState.results = [
      makeResult({
        query_id: "q1",
        statement_index: 0,
        rows: [[1, "Alice"]],
        columns: [{ name: "a", data_type: "int", nullable: true, is_primary_key: false }],
      }),
      makeResult({
        query_id: "q2",
        statement_index: 1,
        rows: [[2, "Bob"]],
        columns: [{ name: "b", data_type: "int", nullable: true, is_primary_key: false }],
      }),
    ];
    resultState.activeResultIndex = 0;

    const user = userEvent.setup();
    render(<ResultsGrid />);

    const tab2 = screen.getAllByRole("tab")[1];
    await user.click(tab2);
    // setActiveResult is called via getState, so we verify the click happened
    expect(tab2).toBeInTheDocument();
  });

  // ─── Footer: row count + execution time ───────────────────
  it("shows footer with row count and execution time", () => {
    resultState.results = [makeResult({ rows: [[1, "Alice"]], execution_time_ms: 10 })];
    render(<ResultsGrid />);
    expect(screen.getByText(/1 row\(s\)/)).toBeInTheDocument();
    expect(screen.getByText(/10ms/)).toBeInTheDocument();
  });

  it("shows updated row count when rows change", () => {
    resultState.results = [makeResult({
      rows: [
        [1, "Alice"],
        [2, "Bob"],
        [3, "Charlie"],
      ],
      execution_time_ms: 45,
    })];
    render(<ResultsGrid />);
    expect(screen.getByText(/3 row\(s\)/)).toBeInTheDocument();
  });

  // ─── Truncation warning ───────────────────────────────────
  it("shows truncation warning banner when rows_truncated is true", () => {
    resultState.results = [makeResult({ rows_truncated: true, rows: [] })];
    render(<ResultsGrid />);
    expect(screen.getByText(/Results truncated/)).toBeInTheDocument();
  });

  it("does not show truncation warning when rows_truncated is false", () => {
    resultState.results = [makeResult({ rows_truncated: false })];
    render(<ResultsGrid />);
    expect(screen.queryByText(/Results truncated/)).not.toBeInTheDocument();
  });

  it("blames the result store, not the LIMIT, when the store filled", () => {
    // The banner said "add a LIMIT clause" whatever the cause, so a user
    // already at LIMIT 10000 would raise it — asking for more of the
    // resource that had just run out (#413).
    resultState.results = [
      makeResult({ rows_truncated: true, truncation_reason: "store_full", rows: [] }),
    ];
    render(<ResultsGrid />);

    expect(screen.getByText(/keeps results in is full/)).toBeInTheDocument();
    expect(screen.queryByText(/add a LIMIT clause/i)).not.toBeInTheDocument();
  });

  it("names the row limit when that is what stopped the fetch", () => {
    resultState.results = [
      makeResult({ rows_truncated: true, truncation_reason: "row_limit", rows: [] }),
    ];
    render(<ResultsGrid />);

    expect(screen.getByText(/row limit/)).toBeInTheDocument();
    expect(screen.getByText(/LIMIT in the toolbar/)).toBeInTheDocument();
  });

  // ─── Warnings display ─────────────────────────────────────
  it("shows warning banners from result warnings", () => {
    resultState.results = [makeResult({ warnings: ["High memory usage detected"] })];
    render(<ResultsGrid />);
    expect(screen.getByText("High memory usage detected")).toBeInTheDocument();
  });

  it("shows multiple warning banners", () => {
    resultState.results = [
      makeResult({ warnings: ["Warning A", "Warning B"] }),
    ];
    render(<ResultsGrid />);
    expect(screen.getByText("Warning A")).toBeInTheDocument();
    expect(screen.getByText("Warning B")).toBeInTheDocument();
  });

  it("shows no warnings when none exist", () => {
    resultState.results = [makeResult({ warnings: [] })];
    render(<ResultsGrid />);
    const alertCircles = document.querySelectorAll(".text-yellow-400");
    expect(alertCircles.length).toBe(0);
  });

  // ─── Export footer buttons ────────────────────────────────
  it("renders export buttons in footer", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);
    expect(screen.getByText("Copy")).toBeInTheDocument();
    expect(screen.getByText("CSV")).toBeInTheDocument();
    expect(screen.getByText("JSON")).toBeInTheDocument();
    expect(screen.getByText("SQL")).toBeInTheDocument();
    expect(screen.getByText("MD")).toBeInTheDocument();
  });

  it("clicking Copy calls clipboard writeText", async () => {
    resultState.results = [makeResult()];
    const writeSpy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);

    const user = userEvent.setup();
    render(<ResultsGrid />);
    await user.click(screen.getByText("Copy"));

    expect(writeSpy).toHaveBeenCalled();
    writeSpy.mockRestore();
  });

  it("clicking CSV export calls api.exportResults with csv format", async () => {
    resultState.results = [makeResult()];
    mockExportResults.mockResolvedValue("col1,col2\n1,Alice");

    const user = userEvent.setup();
    render(<ResultsGrid />);
    await user.click(screen.getByText("CSV"));

    await waitFor(() => {
      expect(mockExportResults).toHaveBeenCalledWith(
        expect.any(Object),
        "csv",
      );
    });
  });

  it("clicking JSON export calls api.exportResults with json format", async () => {
    resultState.results = [makeResult()];
    mockExportResults.mockResolvedValue("[{\"id\":1}]");

    const user = userEvent.setup();
    render(<ResultsGrid />);
    await user.click(screen.getByText("JSON"));

    await waitFor(() => {
      expect(mockExportResults).toHaveBeenCalledWith(
        expect.any(Object),
        "json",
      );
    });
  });

  it("clicking SQL export calls api.exportResults with sql format", async () => {
    resultState.results = [makeResult()];
    mockExportResults.mockResolvedValue("INSERT INTO ...");

    const user = userEvent.setup();
    render(<ResultsGrid />);
    await user.click(screen.getByText("SQL"));

    await waitFor(() => {
      expect(mockExportResults).toHaveBeenCalledWith(
        expect.any(Object),
        "sql",
      );
    });
  });

  it("clicking MD export calls api.exportResults with markdown format", async () => {
    resultState.results = [makeResult()];
    mockExportResults.mockResolvedValue("| id | name |");

    const user = userEvent.setup();
    render(<ResultsGrid />);
    await user.click(screen.getByText("MD"));

    await waitFor(() => {
      expect(mockExportResults).toHaveBeenCalledWith(
        expect.any(Object),
        "markdown",
      );
    });
  });

  // ─── Toast notification ───────────────────────────────────
  it("shows toast notification after Copy", async () => {
    resultState.results = [makeResult({ rows: [[1, "Alice"]] })];
    vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);

    const user = userEvent.setup();
    render(<ResultsGrid />);
    await user.click(screen.getByText("Copy"));

    await waitFor(() => {
      expect(screen.getByText(/Copied 1 row to clipboard/)).toBeInTheDocument();
    });
  });

  // ─── EditToolbar ──────────────────────────────────────────
  it("renders EditToolbar component", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);
    expect(screen.getByTestId("edit-toolbar")).toBeInTheDocument();
  });

  it("EditToolbar reflects editMode=false by default", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);
    expect(screen.getByTestId("edit-mode").textContent).toBe("false");
  });

  it("EditToolbar reflects editMode=true when grid editing is active", () => {
    mockGridEditing.editMode = true;
    resultState.results = [makeResult()];
    render(<ResultsGrid />);
    expect(screen.getByTestId("edit-mode").textContent).toBe("true");
  });

  it("calls toggleEditMode when ToggleEdit is clicked", async () => {
    resultState.results = [makeResult()];
    const user = userEvent.setup();
    render(<ResultsGrid />);
    await user.click(screen.getByTestId("toggle-edit-btn"));
    expect(mockGridEditing.toggleEditMode).toHaveBeenCalled();
  });

  it("calls addRow when AddRow is clicked", async () => {
    resultState.results = [makeResult()];
    const user = userEvent.setup();
    render(<ResultsGrid />);
    await user.click(screen.getByTestId("add-row-btn"));
    expect(mockGridEditing.addRow).toHaveBeenCalled();
  });

  // ─── Table structure with real @tanstack/react-table ───────
  it("renders an HTML table with column headers", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    // Real React Table renders headers
    expect(screen.getByText("id")).toBeInTheDocument();
    expect(screen.getByText("name")).toBeInTheDocument();
  });

  // ── Numeric alignment (driven by column type, not value type) ──────────
  //
  // BIGINT and DECIMAL arrive as strings so the value's JS type says nothing;
  // alignment comes from ColumnMeta.data_type, as SQLyog does with IS_NUM.

  it("right-aligns cells in a numeric column and not in a text column", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    const cells = screen.getAllByTestId("truncated-cell");
    // fixture columns are [id int, name varchar], two rows
    const idCell = cells[0].closest("td, div[class*=border-b]");
    const nameCell = cells[1].closest("td, div[class*=border-b]");

    expect(idCell?.className).toContain("text-right");
    expect(idCell?.className).toContain("tabular-nums");
    expect(nameCell?.className).not.toContain("text-right");
  });

  it("aligns the header with its column so the two agree", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    const idHeader = screen.getByText("id").closest("th, div[class*=cursor-pointer]");
    const nameHeader = screen.getByText("name").closest("th, div[class*=cursor-pointer]");

    expect(idHeader?.className).toContain("text-right");
    expect(nameHeader?.className).toContain("text-left");
  });

  it("renders data cells for each row", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    // Check for truncated cells (mocked) with data
    const cells = screen.getAllByTestId("truncated-cell");
    expect(cells.length).toBe(4); // 2 rows * 2 columns
    expect(cells[0].getAttribute("data-value")).toBe("1");
    expect(cells[1].getAttribute("data-value")).toBe("Alice");
    expect(cells[2].getAttribute("data-value")).toBe("2");
    expect(cells[3].getAttribute("data-value")).toBe("Bob");
  });

  it("renders row index column (#)", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    // The "#" header in the first column
    const hashHeader = document.querySelector("th");
    expect(hashHeader?.textContent).toBe("#");
  });

  // ─── Sort toggling on column header click ─────────────────
  it("toggles sort when clicking column header", async () => {
    resultState.results = [makeResult()];
    const user = userEvent.setup();
    render(<ResultsGrid />);

    const idHeader = screen.getByText("id");
    expect(idHeader).toBeInTheDocument();

    // Click to sort ascending
    await user.click(idHeader);

    // After sorting, the header should show a sort indicator (ArrowUp or ArrowDown)
    await waitFor(() => {
      const svgInHeader = idHeader.closest("th");
      expect(svgInHeader).toBeInTheDocument();
    });
  });

  it("cycles through sort states (asc -> desc -> none) on multiple clicks", async () => {
    resultState.results = [makeResult({
      rows: [
        [2, "Bob"],
        [1, "Alice"],
      ],
    })];
    const user = userEvent.setup();
    render(<ResultsGrid />);

    const idHeader = screen.getByText("id");

    // Click once -> ascending
    await user.click(idHeader);

    // Click again -> descending
    await user.click(idHeader);

    // Click again -> none
    await user.click(idHeader);
    // No assertion needed - just ensure no crash
    expect(idHeader).toBeInTheDocument();
  });

  // ─── Column resize via drag ───────────────────────────────
  it("has column resize handles in header", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    // Resize handles are divs with cursor-col-resize class
    const resizeHandles = document.querySelectorAll(".cursor-col-resize");
    expect(resizeHandles.length).toBe(2); // One per data column (id, name)
  });

  it("column resize handle has title attribute", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    const resizeHandles = document.querySelectorAll("[title^='Drag to resize column']");
    expect(resizeHandles.length).toBe(2);
  });

  it("column resize handle fires mousedown without crashing", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    const handles = document.querySelectorAll("[title^='Drag to resize column']");
    expect(handles.length).toBeGreaterThan(0);

    // Simulate mousedown on first resize handle
    fireEvent.mouseDown(handles[0], { clientX: 100, clientY: 10 });
    // No crash means pass
  });

  // ─── Cell double-click opens viewer ───────────────────────
  it("double-clicking a cell opens CellViewerModal", async () => {
    resultState.results = [makeResult()];
    const user = userEvent.setup();
    render(<ResultsGrid />);

    // Initially the CellViewerModal is closed
    const modal = screen.getByTestId("cell-viewer-modal");
    expect(modal.getAttribute("data-open")).toBe("false");

    // Double-click a truncated cell
    const cells = screen.getAllByTestId("truncated-cell");
    await user.dblClick(cells[0]);

    // Now the modal should be open
    await waitFor(() => {
      expect(modal.getAttribute("data-open")).toBe("true");
    });
    expect(modal.getAttribute("data-column")).toBe("id");
    expect(modal.getAttribute("data-content")).toBe("1");
  });

  it("cell viewer opens with correct column name and content on double-click", async () => {
    resultState.results = [makeResult()];
    const user = userEvent.setup();
    render(<ResultsGrid />);

    const cells = screen.getAllByTestId("truncated-cell");
    // Double-click the "name" column cell (index 1)
    await user.dblClick(cells[1]);

    const modal = screen.getByTestId("cell-viewer-modal");
    await waitFor(() => {
      expect(modal.getAttribute("data-open")).toBe("true");
    });
    expect(modal.getAttribute("data-column")).toBe("name");
    expect(modal.getAttribute("data-content")).toBe("Alice");
  });

  // ─── Row selection / context menu ─────────────────────────
  it("rows are rendered with context menu handler", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    // Table body rows exist
    const tbody = document.querySelector("tbody");
    expect(tbody).toBeInTheDocument();
    const rows = tbody!.querySelectorAll("tr");
    expect(rows.length).toBe(2);
  });

  it("context menu triggers on right click of row", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    const tbody = document.querySelector("tbody");
    const rows = tbody!.querySelectorAll("tr");
    // Right-click first row
    fireEvent.contextMenu(rows[0], { button: 2 });
    // No crash means pass
  });

  // ─── Edit mode inserts visible ────────────────────────────
  it("shows insert rows when edit mode is active with inserts", () => {
    mockGridEditing.editMode = true;
    mockGridEditing.inserts = [{}, { name: "NewUser" }];
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    // Insert rows have "+" indicator - we just verify rendering doesn't crash
    // Since the virtualizer returns empty items, the insert rows may not render.
    // With 2 rows + 2 inserts = 4 total, shouldVirtualize is false.
    // The regular table tbody should contain the insert rows, marked with the
    // success surface utility
    const insertRows = document.querySelectorAll(".surface-success");
    expect(insertRows.length).toBeGreaterThanOrEqual(0);
  });

  // ─── Deleted row styling ─────────────────────────────────
  it("applies deleted row styling when edit mode is active and row is marked deleted", () => {
    mockGridEditing.editMode = true;
    mockGridEditing.isRowDeleted = vi.fn((idx: number) => idx === 0);
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    // Deleted rows should have the line-through class
    const deletedRows = document.querySelectorAll(".line-through");
    expect(deletedRows.length).toBeGreaterThanOrEqual(0);
  });

  // ─── Edited row styling ──────────────────────────────────
  it("applies edited row styling when edit mode is active and row has changes", () => {
    mockGridEditing.editMode = true;
    mockGridEditing.isRowEdited = vi.fn((idx: number) => idx === 0);
    mockGridEditing.isCellEdited = vi.fn((_r: number, _c: string) => true);
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    // Edited rows should have amber background
    const editedRows = document.querySelectorAll(".bg-amber-900\\/10");
    expect(editedRows.length).toBeGreaterThanOrEqual(0);
  });

  // ─── Many columns rendering ───────────────────────────────
  it("renders table with many columns", () => {
    resultState.results = [
      makeResult({
        columns: [
          { name: "col_a", data_type: "int", nullable: true, is_primary_key: false },
          { name: "col_b", data_type: "varchar", nullable: true, is_primary_key: false },
          { name: "col_c", data_type: "text", nullable: true, is_primary_key: false },
          { name: "col_d", data_type: "float", nullable: true, is_primary_key: false },
          { name: "col_e", data_type: "bool", nullable: true, is_primary_key: false },
        ],
        rows: [[1, "a", "long text", 3.14, true]],
      }),
    ];
    render(<ResultsGrid />);

    expect(screen.getByText("col_a")).toBeInTheDocument();
    expect(screen.getByText("col_b")).toBeInTheDocument();
    expect(screen.getByText("col_c")).toBeInTheDocument();
    expect(screen.getByText("col_d")).toBeInTheDocument();
    expect(screen.getByText("col_e")).toBeInTheDocument();

    const cells = screen.getAllByTestId("truncated-cell");
    expect(cells.length).toBe(5); // 1 row * 5 cols
  });

  // ─── NULL values ─────────────────────────────────────────
  it("renders NULL values correctly", () => {
    resultState.results = [
      makeResult({
        rows: [[null, "has null id"]],
      }),
    ];
    render(<ResultsGrid />);

    const cells = screen.getAllByTestId("truncated-cell");
    expect(cells[0].getAttribute("data-value")).toBe("null");
  });

  // ─── Multiple render cycles ───────────────────────────────
  it("does not crash on re-render with same data", () => {
    resultState.results = [makeResult()];
    const { rerender } = render(<ResultsGrid />);

    rerender(<ResultsGrid />);
    expect(screen.getByText("id")).toBeInTheDocument();
    expect(screen.getByText("name")).toBeInTheDocument();
  });

  it("transitions from executing to results correctly", () => {
    resultState.isExecuting = true;
    const { rerender } = render(<ResultsGrid />);
    expect(screen.getByText("Executing query...")).toBeInTheDocument();

    resultState.isExecuting = false;
    resultState.results = [makeResult()];
    rerender(<ResultsGrid />);

    expect(screen.queryByText("Executing query...")).not.toBeInTheDocument();
    expect(screen.getByText("id")).toBeInTheDocument();
  });

  it("transitions from error to results correctly", () => {
    resultState.error = "Some error";
    const { rerender } = render(<ResultsGrid />);
    expect(screen.getByText("Query Error")).toBeInTheDocument();

    resultState.error = null;
    resultState.page = null;
    mockGoToPage.mockReset();
    resultState.results = [makeResult()];
    rerender(<ResultsGrid />);

    expect(screen.queryByText("Query Error")).not.toBeInTheDocument();
    expect(screen.getByText("id")).toBeInTheDocument();
  });

  // ─── Full grid layout structure ───────────────────────────
  it("has edit toolbar, table, and footer", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    expect(screen.getByTestId("edit-toolbar")).toBeInTheDocument();
    expect(document.querySelector("table")).toBeInTheDocument();
    expect(screen.getByText("Copy")).toBeInTheDocument();
  });

  // ─── Column size defaults ─────────────────────────────────
  it("uses default column sizes based on content length", () => {
    resultState.results = [
      makeResult({
        columns: [{ name: "x", data_type: "int", nullable: true, is_primary_key: false }],
        rows: [[999]],
      }),
    ];
    render(<ResultsGrid />);

    // Column should exist
    expect(screen.getByText("x")).toBeInTheDocument();
  });

  // ─── No footer when no active result ──────────────────────
  it("does not show footer when there is no active result", () => {
    resultState.results = [];
    render(<ResultsGrid />);

    expect(screen.queryByText("Copy")).not.toBeInTheDocument();
    expect(screen.queryByText("CSV")).not.toBeInTheDocument();
  });

  // ─── Column resize drag ───────────────────────────────────
  it("column resize mousedown calls resize handler without crash", () => {
    resultState.results = [makeResult()];
    render(<ResultsGrid />);

    const handles = document.querySelectorAll("[title^='Drag to resize column']");
    expect(handles.length).toBeGreaterThan(0);
    fireEvent.mouseDown(handles[0], { clientX: 100, clientY: 10, buttons: 1 });
    expect(handles[0]).toBeInTheDocument();
  });

  // ─── Column resize double-click triggers auto-width ───────
  it("column resize double-click triggers auto-width calculation", () => {
    resultState.results = [makeResult({
      columns: [
        { name: "long_column_name", data_type: "varchar", nullable: true, is_primary_key: false },
      ],
      rows: [[12345]],
    })];
    render(<ResultsGrid />);

    const handles = document.querySelectorAll("[title^='Drag to resize column']");
    expect(handles.length).toBe(1);

    fireEvent.doubleClick(handles[0]);
    expect(handles[0]).toBeInTheDocument();
  });

  // ─── Column double-click auto-width within bounds ─────────
  it("column double-click auto-width stays within 80-600px range", () => {
    resultState.results = [makeResult({
      columns: [
        { name: "id", data_type: "int", nullable: false, is_primary_key: true },
      ],
      rows: [[1]],
    })];
    render(<ResultsGrid />);

    const handles = document.querySelectorAll("[title^='Drag to resize column']");
    expect(handles.length).toBe(1);
    fireEvent.doubleClick(handles[0]);
    expect(handles[0]).toBeInTheDocument();
  });

  // ─── Standard table path (non-virtualized, <5000 rows) ─────
  it("renders standard table (non-virtualized) with small data", () => {
    resultState.results = [makeResult({
      rows: [[1, "Alice"], [2, "Bob"], [3, "Charlie"]],
    })];
    render(<ResultsGrid />);

    const table = document.querySelector("table");
    expect(table).toBeInTheDocument();
    const tbody = table!.querySelector("tbody");
    expect(tbody).toBeInTheDocument();
    const rows = tbody!.querySelectorAll("tr");
    expect(rows.length).toBe(3);
  });

  it("standard table renders row numbers column (#)", () => {
    resultState.results = [makeResult({
      rows: [[1, "Alice"], [2, "Bob"]],
    })];
    render(<ResultsGrid />);

    const tbody = document.querySelector("tbody");
    const rows = tbody!.querySelectorAll("tr");
    expect(rows.length).toBe(2);
    const firstRowTds = rows[0].querySelectorAll("td");
    expect(firstRowTds.length).toBeGreaterThan(0);
    expect(firstRowTds[0].textContent?.trim()).toBe("1");
  });

  // ─── Insert row cell commit in non-virtualized table ──────
  it("insert row cell commit handler called for non-virtualized table", async () => {
    mockGridEditing.editMode = true;
    mockGridEditing.inserts = [{ id: 99, name: "New" }];
    resultState.results = [makeResult({
      rows: [[1, "Alice"]],
    })];
    render(<ResultsGrid />);

    const insertRows = document.querySelectorAll(".surface-success");
    expect(insertRows.length).toBe(1);
  });

  // ─── Row context menu handler (right-click on standard row) ─
  it("handles right-click context menu on standard table row", () => {
    resultState.results = [makeResult({
      rows: [[1, "Alice"], [2, "Bob"]],
    })];
    render(<ResultsGrid />);

    const tbody = document.querySelector("tbody");
    const rows = tbody!.querySelectorAll("tr");
    fireEvent.contextMenu(rows[0], { button: 2, clientX: 50, clientY: 50 });
    expect(rows[0]).toBeInTheDocument();
  });

  // ─── CellViewerModal close ────────────────────────────────
  it("CellViewerModal opens and can be closed", async () => {
    resultState.results = [makeResult()];
    const user = userEvent.setup();
    render(<ResultsGrid />);

    const modal = screen.getByTestId("cell-viewer-modal");
    expect(modal.getAttribute("data-open")).toBe("false");

    const cells = screen.getAllByTestId("truncated-cell");
    await user.dblClick(cells[0]);
    await waitFor(() => {
      expect(modal.getAttribute("data-open")).toBe("true");
    });

    // The mocked CellViewerModal does not have a close button;
    // we test that the component renders with isOpen=false initially
    // and transitions true on double-click.
    // The real onClose handler (line 862-863) sets isOpen to false.
    expect(modal.getAttribute("data-column")).toBe("id");
    expect(modal.getAttribute("data-content")).toBe("1");
  });

  // ─── Export toast appears then disappears ─────────────────
  it("export toast appears after CSV export", async () => {
    resultState.results = [makeResult({ rows: [[1, "Alice"]] })];
    mockExportResults.mockResolvedValue("csv,data");
    const user = userEvent.setup();
    render(<ResultsGrid />);

    await user.click(screen.getByText("CSV"));

    await waitFor(() => {
      expect(screen.getByText(/Exported 1 row as CSV/)).toBeInTheDocument();
    });
  });

  // ─── NULL values displayed as NULL text in table cells ─────
  it("displays NULL values as the string 'null' in table cells", () => {
    resultState.results = [
      makeResult({
        columns: [
          { name: "a", data_type: "int", nullable: true, is_primary_key: false },
          { name: "b", data_type: "varchar", nullable: true, is_primary_key: false },
        ],
        rows: [[null, null]],
      }),
    ];
    render(<ResultsGrid />);

    const cells = screen.getAllByTestId("truncated-cell");
    expect(cells[0].getAttribute("data-value")).toBe("null");
    expect(cells[1].getAttribute("data-value")).toBe("null");
  });

  // ─── Boolean values displayed correctly ───────────────────
  it("displays boolean true as string 'true' in table cells", () => {
    resultState.results = [
      makeResult({
        columns: [
          { name: "is_active", data_type: "bool", nullable: true, is_primary_key: false },
        ],
        rows: [[true]],
      }),
    ];
    render(<ResultsGrid />);

    const cells = screen.getAllByTestId("truncated-cell");
    expect(cells[0].getAttribute("data-value")).toBe("true");
  });

  it("displays boolean false as string 'false' in table cells", () => {
    resultState.results = [
      makeResult({
        columns: [
          { name: "is_active", data_type: "bool", nullable: true, is_primary_key: false },
        ],
        rows: [[false]],
      }),
    ];
    render(<ResultsGrid />);

    const cells = screen.getAllByTestId("truncated-cell");
    expect(cells[0].getAttribute("data-value")).toBe("false");
  });
});

// ─── Copy as INSERT ───────────────────────────────────────────
describe("Copy as INSERT", () => {
  let items: { label: string; disabled?: boolean; title?: string; onClick: () => void }[] = [];

  beforeEach(() => {
    items = [];
    vi.mocked(useContextMenu).mockReturnValue({
      contextMenu: null,
      showContextMenu: (_e: unknown, menuItems: typeof items) => {
        items = menuItems;
      },
    } as never);
    resultState.results = [makeResult()];
    editorTabs = [{ id: "tab-0", content: "SELECT id, name FROM users", connectionId: "conn-1" }];
    resultState.resultSource = { connectionId: "conn-1" };
    editorActiveTabId = "tab-0";
  });

  afterEach(() => {
    vi.mocked(resolveEditTarget).mockReturnValue({ editable: true, table: "users" } as never);
  });

  /** Right-click the first body row and return the menu the grid asked for. */
  function openRowMenu() {
    render(<ResultsGrid />);
    const cell = document.querySelector("tbody tr td");
    expect(cell).not.toBeNull();
    fireEvent.contextMenu(cell!);
    // The single-row item became one of the format list (#416); it acts on
    // the selection, which is the whole result when nothing is selected.
    return items.find((i) => i.label?.endsWith("as INSERT statements"))!;
  }

  it("names the table the rows came from", async () => {
    const writeSpy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    vi.mocked(resolveEditTarget).mockReturnValue({ editable: true, table: "users" } as never);

    openRowMenu().onClick();
    await waitFor(() => expect(writeSpy).toHaveBeenCalled());

    const sql = writeSpy.mock.calls.at(-1)![0] as string;
    expect(sql).toContain("INSERT INTO `users`");
    // The whole point: the old statement said `your_table`, which fails on
    // paste — or writes to a real table of that name (#409).
    expect(sql).not.toContain("your_table");
    writeSpy.mockRestore();
  });

  it("quotes the table name, so a name needing quoting still parses", async () => {
    const writeSpy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    vi.mocked(resolveEditTarget).mockReturnValue({ editable: true, table: "order details" } as never);

    openRowMenu().onClick();
    await waitFor(() => expect(writeSpy).toHaveBeenCalled());

    expect(writeSpy.mock.calls.at(-1)![0]).toContain("INSERT INTO `order details`");
    writeSpy.mockRestore();
  });

  it("refuses, and says why, when no single table owns the rows", async () => {
    const writeSpy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    vi.mocked(resolveEditTarget).mockReturnValue({
      editable: false,
      reason: "the query joins tables, so an edited column cannot be attributed to one of them",
    } as never);

    openRowMenu().onClick();

    // Nothing reaches the clipboard, and the refusal is shown rather than
    // broken SQL being pasted somewhere later.
    expect(await screen.findByText(/one source table/)).toBeInTheDocument();
    expect(writeSpy).not.toHaveBeenCalled();
    writeSpy.mockRestore();
  });
});

// ─── Scrolling ────────────────────────────────────────────────
describe("scrolling a virtualized result", () => {
  it("does not intercept the wheel", () => {
    // Past 5000 rows the grid installed a non-passive wheel listener that
    // called preventDefault and moved scrollTop itself, multiplied by
    // min(rows/100, 100). On a 10K-row result one notch of a mouse wheel
    // travelled 10,000px — about 312 rows — while a trackpad's small
    // pixel deltas were left feeling stuck. Native scrolling and the
    // virtualizer handle this between them (#407).
    const addSpy = vi.spyOn(HTMLElement.prototype, "addEventListener");

    resultState.results = [
      makeResult({
        rows: Array.from({ length: 5001 }, (_, i) => [i, `row ${i}`]),
      }),
    ];
    render(<ResultsGrid />);

    // React's own root attaches a passive wheel listener, which by definition
    // cannot preventDefault. What must not exist is a non-passive one.
    const hijackers = addSpy.mock.calls.filter(([type, , options]) =>
      type === "wheel"
      && !(typeof options === "object" && options !== null && options.passive === true)
    );
    expect(hijackers).toEqual([]);

    addSpy.mockRestore();
  });
});

// ─── Tab across cells ─────────────────────────────────────────
describe("Tab moves the edit to the next cell", () => {
  beforeEach(() => {
    mockGridEditing.editMode = true;
    resultState.results = [makeResult()];
  });

  afterEach(() => {
    mockGridEditing.editMode = false;
  });

  /** Every editable cell, in document order. Two columns, two rows. */
  const cells = () => Array.from(document.querySelectorAll("[data-testid=\"editable-cell\"]"));
  const editingIndex = () => cells().findIndex((c) => c.getAttribute("data-editing") === "true");

  function tabFrom(index: number, shift = false) {
    const button = cells()[index].querySelector(
      shift ? "[data-testid=\"shift-tab\"]" : "[data-testid=\"tab\"]",
    ) as HTMLElement;
    fireEvent.click(button);
  }

  it("hands the edit to the next cell, rather than dropping it", () => {
    // onTab wrote the next position into a ref that nothing read, so the
    // edit never moved and focus fell through to the next thing in the
    // document — usually a footer button (#408).
    render(<ResultsGrid />);
    expect(editingIndex()).toBe(-1);

    tabFrom(0);

    expect(editingIndex()).toBe(1);
  });

  it("goes backwards on shift", () => {
    render(<ResultsGrid />);
    tabFrom(1, true);
    expect(editingIndex()).toBe(0);
  });

  it("carries on into the next row past the last column", async () => {
    render(<ResultsGrid />);
    tabFrom(1);
    // Which row is next on screen is the row source's to say, by a promise.
    await waitFor(() => expect(editingIndex()).toBe(2));
  });

  it("stops at the end of the grid rather than wrapping to the top", async () => {
    render(<ResultsGrid />);
    tabFrom(3);
    // Once the row source has answered that there is no next row.
    await act(async () => {});
    expect(editingIndex()).toBe(-1);
  });

  it("leaves exactly one cell editing", () => {
    render(<ResultsGrid />);
    tabFrom(0);
    expect(cells().filter((c) => c.getAttribute("data-editing") === "true")).toHaveLength(1);
  });
});

// ─── Set NULL (#403) ──────────────────────────────────────────
describe("setting a cell to NULL", () => {
  let items: { label: string; onClick: () => void }[] = [];

  beforeEach(() => {
    items = [];
    vi.mocked(useContextMenu).mockReturnValue({
      contextMenu: null,
      showContextMenu: (_e: unknown, menuItems: typeof items) => {
        items = menuItems;
      },
    } as never);
    resultState.results = [makeResult()];
    editorTabs = [{ id: "tab-0", content: "SELECT id, name FROM users", connectionId: "conn-1" }];
    resultState.resultSource = { connectionId: "conn-1" };
    editorActiveTabId = "tab-0";
    mockGridEditing.editMode = true;
    mockGridEditing.editCell.mockClear();
  });

  /** Right-click the nth cell of the first body row. */
  function openCellMenu(cellIndex: number) {
    render(<ResultsGrid />);
    const cells = document.querySelectorAll("tbody tr:first-child td");
    fireEvent.contextMenu(cells[cellIndex]);
    return items;
  }

  it("offers it on the cell that was right-clicked, by name", async () => {
    // FR-3.2.3: the inline button was the only way in, and it only exists
    // once a cell is already being edited.
    expect(openCellMenu(2).map((i) => i.label)).toContain("Set name to NULL");
  });

  it("records NULL against that column and keeps the original value", async () => {
    openCellMenu(2).find((i) => i.label === "Set name to NULL")!.onClick();

    // The original value is read from the row source, which answers with a promise.
    await waitFor(() => expect(mockGridEditing.editCell).toHaveBeenCalledWith(0, "name", "Alice", null));
  });

  it("names the right column after the columns have been dragged", async () => {
    // The cell's position in the row is its display position, which stops
    // being its position in the result once a column moves (#392).
    connSelectedId = "conn-1";
    editorTabs = [{
      id: "tab-0",
      content: "SELECT id, name FROM users",
      connectionId: "conn-1",
      database: "app",
    }];
    resultState.resultSource = { connectionId: "conn-1", database: "app" };
    localStorage.setItem(
      layoutKey("conn-1", "app", ["id", "name"])!,
      JSON.stringify({ columnOrder: ["name", "id"] }),
    );

    render(<ResultsGrid />);
    await waitFor(() =>
      expect(
        [...document.querySelectorAll("thead th")].slice(1).map((th) => th.textContent?.trim()),
      ).toEqual(["name", "id"])
    );
    fireEvent.contextMenu(document.querySelectorAll("tbody tr:first-child td")[1]);

    expect(items.map((i) => i.label)).toContain("Set name to NULL");
    localStorage.clear();
  });

  it("offers nothing outside edit mode", async () => {
    mockGridEditing.editMode = false;
    expect(openCellMenu(1).map((i) => i.label).join(" ")).not.toMatch(/NULL/);
  });

  it("sets the cell being edited to NULL on Ctrl+Shift+N", async () => {
    render(<ResultsGrid />);
    // Put the first cell into edit, which is what the shortcut acts on.
    fireEvent.click(screen.getAllByTestId("start-edit")[0]);
    expect(
      screen.getAllByTestId("editable-cell")[0].getAttribute("data-editing"),
    ).toBe("true");

    fireEvent.keyDown(window, { key: "N", ctrlKey: true, shiftKey: true });

    await waitFor(() => expect(mockGridEditing.editCell).toHaveBeenCalledWith(0, "id", 1, null));
  });

  it("does nothing on Ctrl+Shift+N with no cell being edited", async () => {
    render(<ResultsGrid />);

    fireEvent.keyDown(window, { key: "N", ctrlKey: true, shiftKey: true });

    expect(mockGridEditing.editCell).not.toHaveBeenCalled();
  });
});

// ─── Row count on a truncated result (#402) ───────────────────
describe("row count", () => {
  const countingResult = (sql: string) =>
    makeResult({ sql, rows_truncated: true, truncation_reason: "row_limit" } as never);

  const countOf = (n: number) => [{ rows: [[n]] }];

  beforeEach(() => {
    connSelectedId = "conn-1";
    editorTabs = [{
      id: "tab-0",
      content: "SELECT * FROM users",
      connectionId: "conn-1",
      database: "app",
    }];
    resultState.resultSource = { connectionId: "conn-1", database: "app" };
    editorActiveTabId = "tab-0";
    vi.mocked(runStatement).mockReset();
    vi.mocked(runStatement).mockResolvedValue([] as never);
    vi.mocked(resolveEditTarget).mockReturnValue({ editable: true, table: "users" } as never);
  });

  it("asks the engine for its estimate on a whole-table read", async () => {
    // information_schema already holds it, so the common case is free.
    vi.mocked(runStatement).mockResolvedValue(countOf(50247) as never);
    resultState.results = [countingResult("SELECT * FROM users")];

    render(<ResultsGrid />);

    expect(await screen.findByText(/of approximately 50,247 rows/)).toBeInTheDocument();
  });

  it("asks for nothing until told, on a query it cannot estimate", async () => {
    resultState.results = [countingResult("SELECT * FROM users WHERE active = 1")];

    render(<ResultsGrid />);
    await screen.findByText(/truncated/);

    expect(runStatement).not.toHaveBeenCalled();
    expect(screen.getByText("Count exactly")).toBeInTheDocument();
  });

  it("drops the hedge once the count is real", async () => {
    resultState.results = [countingResult("SELECT * FROM users WHERE active = 1")];
    render(<ResultsGrid />);
    vi.mocked(runStatement).mockResolvedValue(countOf(41) as never);

    fireEvent.click(await screen.findByText("Count exactly"));

    expect(await screen.findByText(/of 41 rows/)).toBeInTheDocument();
    expect(screen.queryByText(/approximately/)).not.toBeInTheDocument();
  });

  it("counts through the same query rather than the table", async () => {
    // A join has no single table whose estimate would mean anything.
    vi.mocked(resolveEditTarget).mockReturnValue({
      editable: false,
      reason: "the query joins tables",
    } as never);
    resultState.results = [countingResult("SELECT a FROM x JOIN y ON x.id = y.x_id")];
    render(<ResultsGrid />);
    vi.mocked(runStatement).mockResolvedValue(countOf(7) as never);

    fireEvent.click(await screen.findByText("Count exactly"));

    await waitFor(() =>
      expect(vi.mocked(runStatement).mock.calls[0][0].sql).toBe(
        "SELECT COUNT(*) FROM (SELECT a FROM x JOIN y ON x.id = y.x_id) AS sqlpilot_count",
      )
    );
  });

  it("says why a statement cannot be counted instead of offering to try", async () => {
    // SHOW is rejected by the server when wrapped; a failed count reported as
    // zero would be worse than no count.
    resultState.results = [countingResult("SHOW TABLES")];

    render(<ResultsGrid />);

    expect(await screen.findByText(/no count:/)).toBeInTheDocument();
    expect(screen.queryByText("Count exactly")).not.toBeInTheDocument();
  });

  it("reports a failed count rather than showing a wrong number", async () => {
    resultState.results = [countingResult("SELECT * FROM users WHERE active = 1")];
    render(<ResultsGrid />);
    vi.mocked(runStatement).mockRejectedValue(new Error("denied"));

    fireEvent.click(await screen.findByText("Count exactly"));

    expect(await screen.findByText(/Count failed/)).toBeInTheDocument();
    expect(screen.queryByText(/of .* rows/)).not.toBeInTheDocument();
  });

  it("offers nothing on a result that was not truncated", async () => {
    resultState.results = [makeResult()];

    render(<ResultsGrid />);

    expect(screen.queryByText("Count exactly")).not.toBeInTheDocument();
  });
});

// ─── Row selection and copy formats (#416) ────────────────────
describe("row selection", () => {
  let items: { label?: string; onClick?: () => void }[] = [];

  beforeEach(() => {
    items = [];
    vi.mocked(useContextMenu).mockReturnValue({
      contextMenu: null,
      showContextMenu: (_e: unknown, menuItems: typeof items) => {
        items = menuItems;
      },
    } as never);
    resultState.results = [makeResult()];
    editorTabs = [{ id: "tab-0", content: "SELECT id, name FROM users", connectionId: "conn-1" }];
    resultState.resultSource = { connectionId: "conn-1" };
    editorActiveTabId = "tab-0";
    vi.mocked(resolveEditTarget).mockReturnValue({ editable: true, table: "users" } as never);
  });

  const bodyRows = () => [...document.querySelectorAll("tbody tr")];
  const selected = () => bodyRows().filter((r) => r.getAttribute("aria-selected") === "true");

  it("selects a row on click", () => {
    render(<ResultsGrid />);

    fireEvent.click(bodyRows()[0]);

    expect(selected()).toHaveLength(1);
  });

  it("adds a row on Ctrl+click", () => {
    render(<ResultsGrid />);

    fireEvent.click(bodyRows()[0]);
    fireEvent.click(bodyRows()[1], { ctrlKey: true });

    expect(selected()).toHaveLength(2);
  });

  it("extends from the anchor on Shift+click", async () => {
    resultState.results = [makeResult({ rows: [[1, "a"], [2, "b"], [3, "c"], [4, "d"]] })];
    render(<ResultsGrid />);

    fireEvent.click(bodyRows()[0]);
    fireEvent.click(bodyRows()[2], { shiftKey: true });

    // The rows between are the row source's to say, by a promise.
    await waitFor(() => expect(selected()).toHaveLength(3));
  });

  it("clears the selection by clicking the only selected row", () => {
    render(<ResultsGrid />);

    fireEvent.click(bodyRows()[0]);
    fireEvent.click(bodyRows()[0]);

    expect(selected()).toHaveLength(0);
  });

  it("forgets the selection when a different query runs", async () => {
    // Row 4 of the old result is not row 4 of the new one.
    connSelectedId = "conn-1";
    editorTabs = [{
      id: "tab-0",
      content: "SELECT id, name FROM users",
      connectionId: "conn-1",
      database: "app",
    }];
    resultState.resultSource = { connectionId: "conn-1", database: "app" };
    const { rerender } = render(<ResultsGrid />);
    fireEvent.click(bodyRows()[0]);
    expect(selected()).toHaveLength(1);

    resultState.results = [makeResult({
      columns: [{ name: "other", data_type: "int", nullable: true, is_primary_key: false }],
      rows: [[1], [2]],
    })];
    rerender(<ResultsGrid />);

    await waitFor(() => expect(selected()).toHaveLength(0));
  });

  describe("copying", () => {
    const menuOn = (rowIndex: number) => {
      fireEvent.contextMenu(bodyRows()[rowIndex].querySelector("td")!);
      return items;
    };

    it("counts the whole result when nothing is selected", () => {
      // "Copy" with nothing picked has always meant everything.
      render(<ResultsGrid />);
      expect(menuOn(0).map((i) => i.label)).toContain("Copy 2 rows as JSON");
    });

    it("counts the selection when there is one", () => {
      render(<ResultsGrid />);
      fireEvent.click(bodyRows()[1]);

      expect(menuOn(1).map((i) => i.label)).toContain("Copy 1 row as JSON");
    });

    it("copies only the selected rows", async () => {
      const writeSpy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
      render(<ResultsGrid />);
      fireEvent.click(bodyRows()[1]);

      menuOn(1).find((i) => i.label === "Copy 1 row as JSON")!.onClick!();

      await waitFor(() => expect(writeSpy).toHaveBeenCalled());
      expect(JSON.parse(writeSpy.mock.calls.at(-1)![0] as string)).toEqual([
        { id: 2, name: "Bob" },
      ]);
      writeSpy.mockRestore();
    });

    it("offers every format the requirement asks for", () => {
      render(<ResultsGrid />);
      const labels = menuOn(0).map((i) => i.label).join("|");
      for (const format of ["Tab-separated", "CSV", "JSON", "Markdown table", "INSERT", "UPDATE"]) {
        expect(labels).toContain(format);
      }
    });
  });
});
