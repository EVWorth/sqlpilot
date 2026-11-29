import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGridEditing } from "../../../hooks/useGridEditing";
import { generateUpdate, resolveEditTarget } from "../../../lib/sql-generator";
import { runReadingRows } from "../../../lib/stored-rows";
import { api } from "../../../lib/tauri-api";
import { useProductionGuardStore } from "../../../stores/productionGuardStore";
import { ResultsGrid } from "../ResultsGrid";

const state = {
  results: [] as any[],
  activeResultIndex: 0,
  isExecuting: false,
  error: null as string | null,
  // Where the result was read, which is where a grid save writes (#840).
  resultSource: null as { connectionId: string; database?: string; session?: string } | null,
  viewTabId: null as string | null,
};

vi.mock("../../../stores/resultStore", () => {
  const storeFn = function(selector: (v: unknown) => unknown) {
    return selector({
      ...state,
      setActiveResult: vi.fn(),
      executeQuery: vi.fn(),
      executeExplain: vi.fn(),
    });
  } as any;
  storeFn.getState = () => ({
    ...state,
    setActiveResult: vi.fn(),
    executeQuery: vi.fn(),
    executeExplain: vi.fn(),
  });
  return { useResultStore: storeFn };
});

let editorTabs: any[] = [];
let editorActiveTabId: string | null = null;

vi.mock("../../../stores/editorStore", () => ({
  useEditorStore: Object.assign(
    vi.fn((selector?: (s: any) => any) => {
      const s = { tabs: editorTabs, activeTabId: editorActiveTabId };
      return selector ? selector(s) : s;
    }),
    { getState: vi.fn(() => ({ tabs: editorTabs, activeTabId: editorActiveTabId })) },
  ),
}));

let connSelectedId: string | null = null;

// The production guard reads these (#588); a mock without them made every
// save throw rather than run.
const connStoreExtras: {
  activeConnections: { id: string; profile_id: string }[];
  profiles: { id: string; environment?: string }[];
} = { activeConnections: [], profiles: [] };

vi.mock("../../../stores/connectionStore", () => ({
  useConnectionStore: Object.assign(
    vi.fn((selector?: (s: any) => any) => {
      const s = { selectedConnectionId: connSelectedId, ...connStoreExtras };
      return selector ? selector(s) : s;
    }),
    {
      getState: vi.fn(() => ({
        selectedConnectionId: connSelectedId,
        ...connStoreExtras,
      })),
    },
  ),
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
  inserts: [] as any[],
  updates: new Map(),
  deletes: [] as number[],
  getCellValue: vi.fn((_r: number, _c: string, o: unknown) => o),
  isCellEdited: vi.fn(() => false),
  isRowEdited: vi.fn(() => false),
  isRowDeleted: vi.fn(() => false),
  editCell: vi.fn(),
  deleteRow: vi.fn(),
  editInsertCell: vi.fn(),
  droppedEdits: null as { count: number } | null,
};

vi.mock("../../../hooks/useGridEditing", () => ({
  useGridEditing: vi.fn(() => mockGridEditing),
}));

vi.mock("../../../lib/tauri-api", () => ({
  api: { exportResults: vi.fn(), getColumns: vi.fn(), getIndexes: vi.fn() },
}));

// What `runStatement` runs through: the store run and the read back, tested
// in `stored-rows.test.ts`. It takes the arguments `api.executeQuery` took.
vi.mock("../../../lib/stored-rows", () => ({ runReadingRows: vi.fn() }));
vi.mock("../../../lib/sql-generator", () => ({
  columnTypesOf: vi.fn(() => ({})),
  generateUpdate: vi.fn(() => "UPDATE ..."),
  generateInsert: vi.fn(() => "INSERT ..."),
  generateDelete: vi.fn(() => "DELETE ..."),
  extractTableName: vi.fn(() => "users"),
  resolveEditTarget: vi.fn(() => ({ editable: true, table: "users" })),
}));
vi.mock("../EditableCell", () => ({ EditableCell: vi.fn(() => <div data-testid="editable-cell">EditableCell</div>) }));
vi.mock("../EditToolbar", () => ({
  EditToolbar: vi.fn((
    { editMode, onSave, keyWarning }: {
      editMode: boolean;
      onSave?: () => void;
      keyWarning?: string | null;
    },
  ) => (
    <div data-testid="edit-toolbar" data-edit-mode={editMode} data-key-warning={keyWarning}>
      EditToolbar
      <button
        type="button"
        data-testid="save-button"
        onClick={() => onSave?.()}
      >
        Save
      </button>
    </div>
  )),
}));
vi.mock("../TruncatedCell", () => ({
  TruncatedCell: vi.fn(({ value }: { value: unknown }) => <div data-testid="truncated-cell">{String(value)}</div>),
}));
vi.mock("../CellViewerModal", () => ({
  CellViewerModal: vi.fn((
    { isOpen, columnName, content }: { isOpen: boolean; columnName: string; content: string | null },
  ) => (
    <div data-testid="cell-viewer-modal" data-open={isOpen} data-column={columnName} data-content={content}>
      CellViewerModal
    </div>
  )),
}));

let tableHeaders: any[] = [];

// TanStack keeps the grid's columns only (widths, resizing, order); the rows
// come from the result's row source.
vi.mock("@tanstack/react-table", () => ({
  useTable: vi.fn(() => ({
    getFlatHeaders: () => tableHeaders,
    setColumnSizing: vi.fn(),
    getState: () => ({ columnSizing: {} }),
  })),
  // v9: features are declared up front; tableFeatures() just returns the
  // registry object, so an identity mock is enough here.
  tableFeatures: vi.fn((f: Record<string, unknown>) => f),
  columnSizingFeature: {},
  columnResizingFeature: {},
  columnOrderingFeature: {},
  flexRender: vi.fn((def: any, ctx: any) => {
    if (def.header) return def.header;
    return null;
  }),
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(() => ({
    getVirtualItems: () => [],
    getTotalSize: () => 0,
  })),
}));

const baseResult = {
  query_id: "q1",
  statement_index: 0,
  // The row key is resolved from the statement the result came from, not the
  // editor's current text (#387).
  sql: "SELECT * FROM users",
  columns: [{ name: "id", data_type: "int", nullable: false, is_primary_key: true }],
  rows: [[1]],
  rows_affected: 0,
  execution_time_ms: 10,
  warnings: [],
  rows_truncated: false,
};

describe("ResultsGrid", () => {
  beforeEach(() => {
    state.results = [{ ...baseResult }];
    state.activeResultIndex = 0;
    state.isExecuting = false;
    state.error = null;
    state.viewTabId = null;
    tableHeaders = [];
    editorTabs = [];
    editorActiveTabId = null;
    connSelectedId = null;
    mockGridEditing.editMode = false;
    mockGridEditing.inserts = [];
    mockGridEditing.hasChanges = false;
    mockGridEditing.droppedEdits = null;
    mockGridEditing.pendingCount = 0;
  });

  it("renders without crashing", () => {
    const { container } = render(<ResultsGrid />);
    expect(container.firstElementChild).toBeInTheDocument();
  });

  it("shows executing state when query is running", () => {
    state.isExecuting = true;
    render(<ResultsGrid />);
    expect(screen.getByText("Executing query...")).toBeInTheDocument();
  });

  it("shows error message when error exists", () => {
    state.error = "Syntax error near 'SELEC'";
    render(<ResultsGrid />);
    expect(screen.getByText("Query Error")).toBeInTheDocument();
    expect(screen.getByText("Syntax error near 'SELEC'")).toBeInTheDocument();
  });

  it("shows empty state when no active result", () => {
    state.results = [];
    render(<ResultsGrid />);
    expect(screen.getByText("Execute a query to see results")).toBeInTheDocument();
  });

  it("shows empty state when result has no columns", () => {
    state.results = [{ ...baseResult, columns: [], rows_affected: -1 }];
    render(<ResultsGrid />);
    expect(screen.getByText("Execute a query to see results")).toBeInTheDocument();
  });

  it("shows rows affected info for non-SELECT queries", () => {
    state.results = [{ ...baseResult, columns: [], rows_affected: 42, execution_time_ms: 25 }];
    render(<ResultsGrid />);
    expect(screen.getByText(/42 row\(s\) affected/)).toBeInTheDocument();
    expect(screen.getByText(/25ms/)).toBeInTheDocument();
  });

  it("shows result tabs when multiple results exist", () => {
    state.results = [
      {
        ...baseResult,
        query_id: "q1",
        statement_index: 0,
        columns: [{ name: "a", data_type: "int", nullable: true, is_primary_key: false }],
        rows: [[1]],
      },
      {
        ...baseResult,
        query_id: "q2",
        statement_index: 1,
        columns: [{ name: "b", data_type: "int", nullable: true, is_primary_key: false }],
        rows: [[2]],
      },
    ];
    render(<ResultsGrid />);
    expect(screen.getAllByRole("tab")[0]).toBeInTheDocument();
    expect(screen.getAllByRole("tab")[1]).toBeInTheDocument();
  });

  it("does not show tabs when only one result", () => {
    state.results = [{ ...baseResult }];
    render(<ResultsGrid />);
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("shows footer with row count and execution time", () => {
    render(<ResultsGrid />);
    expect(screen.getByText(/1 row\(s\)/)).toBeInTheDocument();
    expect(screen.getByText(/10ms/)).toBeInTheDocument();
  });

  it("shows truncation warning banner when rows_truncated is true", () => {
    state.results = [{ ...baseResult, rows_truncated: true, rows: [] }];
    render(<ResultsGrid />);
    expect(screen.getByText(/Results truncated/)).toBeInTheDocument();
  });

  it("shows warning banners from result warnings", () => {
    state.results = [{ ...baseResult, warnings: ["High memory usage detected"] }];
    render(<ResultsGrid />);
    expect(screen.getByText("High memory usage detected")).toBeInTheDocument();
  });

  it("renders EditToolbar", () => {
    render(<ResultsGrid />);
    expect(screen.getByTestId("edit-toolbar")).toBeInTheDocument();
  });

  it("renders export buttons in footer", () => {
    render(<ResultsGrid />);
    expect(screen.getByText("Copy")).toBeInTheDocument();
    expect(screen.getByText("CSV")).toBeInTheDocument();
    expect(screen.getByText("JSON")).toBeInTheDocument();
    expect(screen.getByText("SQL")).toBeInTheDocument();
    expect(screen.getByText("MD")).toBeInTheDocument();
  });

  it("renders CellViewerModal when no cell selected (closed)", () => {
    render(<ResultsGrid />);
    const modal = screen.getByTestId("cell-viewer-modal");
    expect(modal.getAttribute("data-open")).toBe("false");
  });

  it("shows rows-affected message with execution time", () => {
    state.results = [{ ...baseResult, columns: [], rows_affected: 5, execution_time_ms: 42 }];
    render(<ResultsGrid />);
    expect(screen.getByText(/5 row\(s\) affected/)).toBeInTheDocument();
    expect(screen.getByText(/42ms/)).toBeInTheDocument();
  });

  it("does not show 'Fix with AI' button when AI is disabled", () => {
    state.error = "Some error";
    render(<ResultsGrid />);
    expect(screen.queryByText("Fix with AI")).not.toBeInTheDocument();
  });

  it("renders table structure when data exists", () => {
    render(<ResultsGrid />);
    const gridContainer = document.querySelector(".flex.h-full.flex-col.min-h-0");
    expect(gridContainer).toBeTruthy();
  });

  it("EditToolbar shows editMode flag to EditToolbar component", () => {
    mockGridEditing.editMode = true;
    render(<ResultsGrid />);
    const toolbar = screen.getByTestId("edit-toolbar");
    expect(toolbar.getAttribute("data-edit-mode")).toBe("true");
  });

  it("keeps its edits for the tab it is mounted for (#842)", () => {
    state.viewTabId = "tab-1";
    state.results = [{ columns: [], rows: [] }];
    render(<ResultsGrid />);
    expect(vi.mocked(useGridEditing)).toHaveBeenLastCalledWith(
      { tab: "tab-1", owner: state.results[0] },
      state.results[0],
    );
  });

  it("ties its edits to the result set on screen, not the whole run (#869)", () => {
    // Edits are by row index. Switching to another of the run's result sets
    // must not carry them over to its rows, so the owner is the set shown.
    state.viewTabId = "tab-1";
    const first = { ...baseResult, query_id: "q1" };
    const second = { ...baseResult, query_id: "q2" };
    state.results = [first, second];
    state.activeResultIndex = 0;
    const { rerender } = render(<ResultsGrid />);
    expect(vi.mocked(useGridEditing)).toHaveBeenLastCalledWith({ tab: "tab-1", owner: first }, first);

    state.activeResultIndex = 1;
    rerender(<ResultsGrid />);
    expect(vi.mocked(useGridEditing)).toHaveBeenLastCalledWith({ tab: "tab-1", owner: second }, second);
  });

  it("says so when new results dropped unsaved edits (#865)", () => {
    state.results = [{ ...baseResult }];
    mockGridEditing.droppedEdits = { count: 2 };
    render(<ResultsGrid />);
    expect(screen.getByText("Discarded 2 unsaved change(s): the results changed")).toBeInTheDocument();
  });

  it("EditToolbar shows non-edit mode by default", () => {
    render(<ResultsGrid />);
    const toolbar = screen.getByTestId("edit-toolbar");
    expect(toolbar.getAttribute("data-edit-mode")).toBe("false");
  });

  it("does not show Fix with AI when AI disabled and no editor content", () => {
    state.error = "Some error";
    render(<ResultsGrid />);
    expect(screen.queryByText("Fix with AI")).not.toBeInTheDocument();
  });

  it("shows empty state with rows_affected >= 0 but no columns", () => {
    state.results = [{ ...baseResult, columns: [], rows_affected: 3, execution_time_ms: 15 }];
    render(<ResultsGrid />);
    expect(screen.getByText(/3 row\(s\) affected/)).toBeInTheDocument();
  });

  it("does not show tabs or result set when no active result", () => {
    state.results = [];
    render(<ResultsGrid />);
    expect(screen.getByText("Execute a query to see results")).toBeInTheDocument();
    expect(screen.queryByText("Copy")).not.toBeInTheDocument();
  });
});

describe("ResultsGrid tab switching", () => {
  it("clicking Result 2 sets active tab", () => {
    state.results = [
      {
        ...baseResult,
        query_id: "q1",
        columns: [{ name: "a", data_type: "int", nullable: true, is_primary_key: false }],
        rows: [[1]],
      },
      {
        ...baseResult,
        query_id: "q2",
        columns: [{ name: "b", data_type: "int", nullable: true, is_primary_key: false }],
        rows: [[2]],
      },
    ];
    state.activeResultIndex = 0;
    render(<ResultsGrid />);
    fireEvent.click(screen.getAllByRole("tab")[1]);
  });
});

describe("saving edits safely", () => {
  beforeEach(() => {
    // Call counts leak between tests in this block otherwise — the outer
    // describe's clearAllMocks does not reach here.
    vi.clearAllMocks();
    // This describe sits outside the one whose beforeEach seeds the store, so
    // the grid would otherwise render "Execute a query to see results".
    state.results = [{ ...baseResult }];
    state.activeResultIndex = 0;
    state.isExecuting = false;
    state.error = null;
    editorTabs = [{
      id: "tab-0",
      content: "SELECT * FROM users",
      connectionId: "conn-1",
      database: "app",
    }];
    editorActiveTabId = "tab-0";
    connSelectedId = "conn-1";
    state.resultSource = { connectionId: "conn-1", database: "app" };
    mockGridEditing.updates = new Map([[0, [{ column: "name", newValue: "x" }]]]);
    mockGridEditing.hasChanges = true;
    mockGridEditing.pendingCount = 1;
    vi.mocked(api.getColumns).mockResolvedValue([
      { name: "id", is_primary_key: true, nullable: false },
      { name: "name", is_primary_key: false, nullable: true },
    ] as never);
    vi.mocked(api.getIndexes).mockResolvedValue([] as never);
    vi.mocked(runReadingRows).mockResolvedValue([{ rows_affected: 1 }] as never);
    vi.mocked(resolveEditTarget).mockReturnValue({ editable: true, table: "users" });
  });

  afterEach(() => {
    mockGridEditing.updates = new Map();
    mockGridEditing.hasChanges = false;
    mockGridEditing.pendingCount = 0;
  });

  it("refuses to write when the query cannot be attributed to one table", async () => {
    // A join used to resolve to whichever table came first in the FROM clause,
    // so an edit to the other table's column was written to the wrong place
    // (#399).
    vi.mocked(resolveEditTarget).mockReturnValue({
      editable: false,
      reason: "the query joins tables, so an edited column cannot be attributed to one of them",
    });

    render(<ResultsGrid />);
    await act(async () => {
      fireEvent.click(screen.getByTestId("save-button"));
    });

    expect(runReadingRows).not.toHaveBeenCalled();
    expect(await screen.findByText(/joins tables/)).toBeDefined();
  });

  it("addresses rows by the real primary key, not every column", async () => {
    // Result-set metadata reports is_primary_key false for everything, so the
    // WHERE clause matched on all columns (#387). The schema knows better.
    render(<ResultsGrid />);
    // waitFor on the call alone is not enough: the state that follows it
    // settles a microtask later, and Save would read the pre-resolution value.
    await waitFor(() => expect(api.getColumns).toHaveBeenCalledWith("conn-1", "app", "users"));
    await act(async () => {});

    await act(async () => {
      fireEvent.click(screen.getByTestId("save-button"));
    });

    expect(vi.mocked(generateUpdate).mock.calls[0][1]).toEqual(["id"]);
  });

  it("refuses when the primary key is not among the selected columns", async () => {
    // Without the key on screen there is no way to address the row.
    vi.mocked(api.getColumns).mockResolvedValue([
      { name: "hidden_id", is_primary_key: true, nullable: false },
    ] as never);

    render(<ResultsGrid />);
    await waitFor(() => expect(api.getColumns).toHaveBeenCalled());
    await act(async () => {});

    await act(async () => {
      fireEvent.click(screen.getByTestId("save-button"));
    });

    expect(runReadingRows).not.toHaveBeenCalled();
    expect(await screen.findByText(/primary key/)).toBeDefined();
  });

  it("warns before an edit is made, not after the save fails", async () => {
    // The old check ran inside handleSave, so the first a user heard of an
    // unaddressable row was a failed save (#387).
    vi.mocked(api.getColumns).mockResolvedValue([
      { name: "hidden_id", is_primary_key: true, nullable: false },
    ] as never);

    render(<ResultsGrid />);

    const toolbar = await screen.findByTestId("edit-toolbar");
    await waitFor(() => expect(toolbar.getAttribute("data-key-warning")).toMatch(/does not select/));
  });

  it("says nothing about keys when the schema read fails", async () => {
    // Not knowing is not the same as knowing there is no key; claiming the
    // latter would invite the all-columns WHERE (#400).
    vi.mocked(api.getColumns).mockRejectedValue(new Error("access denied"));

    render(<ResultsGrid />);
    await waitFor(() => expect(api.getColumns).toHaveBeenCalled());

    const toolbar = screen.getByTestId("edit-toolbar");
    expect(toolbar.getAttribute("data-key-warning")).toBeNull();
  });

  it("says so when a change matched no row", async () => {
    // The statement runs and affects zero rows, which is not an error — so the
    // save reported success whatever happened (#419).
    vi.mocked(runReadingRows).mockResolvedValue([{ rows_affected: 0 }] as never);

    render(<ResultsGrid />);
    await act(async () => {
      fireEvent.click(screen.getByTestId("save-button"));
    });

    expect(await screen.findByText(/matched a row/)).toBeDefined();
  });

  describe("on a production connection (#588)", () => {
    beforeEach(() => {
      connStoreExtras.activeConnections = [{ id: "conn-1", profile_id: "p1" }];
      connStoreExtras.profiles = [{ id: "p1", environment: "production" }];
      useProductionGuardStore.setState({ pending: null, resolve: null });
    });

    afterEach(() => {
      connStoreExtras.activeConnections = [];
      connStoreExtras.profiles = [];
    });

    it("asks before writing, and says what it is about to write", async () => {
      render(<ResultsGrid />);
      fireEvent.click(screen.getByTestId("save-button"));

      await waitFor(() => {
        expect(useProductionGuardStore.getState().pending).not.toBeNull();
      });
      const asked = useProductionGuardStore.getState().pending!;
      expect(asked.message).toContain("`users`");
      expect(asked.message).toContain("1 row(s) updated");
      // Nothing has run yet — the question comes first.
      expect(runReadingRows).not.toHaveBeenCalled();
    });

    it("writes nothing when the user declines", async () => {
      render(<ResultsGrid />);
      fireEvent.click(screen.getByTestId("save-button"));

      await waitFor(() => {
        expect(useProductionGuardStore.getState().pending).not.toBeNull();
      });
      useProductionGuardStore.getState().answer(false);

      await waitFor(() => {
        expect(useProductionGuardStore.getState().pending).toBeNull();
      });
      expect(runReadingRows).not.toHaveBeenCalled();
      // The edits are still there to save again — declining is not discarding.
      expect(mockGridEditing.discardAll).not.toHaveBeenCalled();
    });

    it("writes once the user confirms", async () => {
      render(<ResultsGrid />);
      fireEvent.click(screen.getByTestId("save-button"));

      await waitFor(() => {
        expect(useProductionGuardStore.getState().pending).not.toBeNull();
      });
      useProductionGuardStore.getState().answer(true);

      await waitFor(() => {
        expect(runReadingRows).toHaveBeenCalled();
      });
      const batch = vi.mocked(runReadingRows).mock.calls[0][1];
      expect(batch).toContain("UPDATE");
    });

    it("does not ask on a connection that is not production", async () => {
      connStoreExtras.profiles = [{ id: "p1", environment: "staging" }];
      render(<ResultsGrid />);
      fireEvent.click(screen.getByTestId("save-button"));

      await waitFor(() => {
        expect(runReadingRows).toHaveBeenCalled();
      });
      expect(useProductionGuardStore.getState().pending).toBeNull();
    });
  });
});

// #844: a script's results were unreachable once the one shown had no grid.
describe("every result of a script is reachable", () => {
  const script = () => [
    {
      ...baseResult,
      query_id: "u",
      sql: "UPDATE products SET price = 1 WHERE id = 1",
      columns: [],
      rows: [],
      rows_affected: 1,
    },
    { ...baseResult, query_id: "s", statement_index: 1, sql: "SELECT * FROM products", rows: [[1], [2]] },
  ];

  it("keeps the tabs above a statement that returned only a count", () => {
    state.results = script();
    state.activeResultIndex = 0;
    render(<ResultsGrid />);

    expect(screen.getByText(/1 row\(s\) affected/)).toBeInTheDocument();
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual([
      "1. UPDATE products · 1 affected",
      "2. SELECT products · 2 rows",
    ]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
  });

  it("keeps the tabs above the grid", () => {
    state.results = script();
    state.activeResultIndex = 1;
    render(<ResultsGrid />);

    expect(screen.getAllByRole("tab")[1].getAttribute("aria-selected")).toBe("true");
  });
});

// #845: a failure part-way through a script kept nothing of what ran before it.
describe("a script that failed part-way", () => {
  it("shows the earlier results under the error", () => {
    state.results = [{ ...baseResult, sql: "SELECT * FROM products", rows: [[1], [2]] }];
    state.activeResultIndex = 0;
    state.error = "Table 'shop.nope' doesn't exist";
    (state as Record<string, unknown>).failedStatement = { index: 1, count: 3, sql: "SELECT * FROM nope", code: 1146 };
    try {
      render(<ResultsGrid />);

      expect(screen.getByRole("alert").textContent).toContain("Statement 2 of 3 failed (1146)");
      // The grid itself, not the placeholder, is drawn under the error.
      expect(document.querySelector("table")).not.toBeNull();
    } finally {
      state.error = null;
      delete (state as Record<string, unknown>).failedStatement;
    }
  });
});
