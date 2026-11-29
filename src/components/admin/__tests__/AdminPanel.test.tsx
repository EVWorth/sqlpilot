import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AdminPanel } from "../AdminPanel";

vi.mock("../../../lib/tauri-api", () => ({
  api: {
    getProcessList: vi.fn(),
    getOwnThreadIds: vi.fn(),
    killProcess: vi.fn(),
    killQuery: vi.fn(),
    getServerVariables: vi.fn(),
  },
}));

// What `runStatement` runs through: the store run and the read back, tested
// in `stored-rows.test.ts`. It takes the arguments `api.executeQuery` took.
vi.mock("../../../lib/stored-rows", () => ({ runReadingRows: vi.fn() }));

vi.mock("../UserManagement", () => ({
  UserManagement: ({ connectionId }: { connectionId: string }) => (
    <div data-testid="user-management">UserManagement: {connectionId}</div>
  ),
}));

import { runReadingRows } from "../../../lib/stored-rows";
import { api } from "../../../lib/tauri-api";

describe("AdminPanel", () => {
  const mockConnectionId = "conn-test-1";

  beforeEach(() => {
    vi.clearAllMocks();
    // Provide default resolved values so tabs don't crash on mount
    vi.mocked(api.getProcessList).mockResolvedValue([]);
    vi.mocked(api.getOwnThreadIds).mockResolvedValue([]);
    vi.mocked(api.getServerVariables).mockResolvedValue([]);
    vi.mocked(runReadingRows).mockResolvedValue([]);
  });

  it("renders sub-tabs: Process List, Server Variables, Server Status, Users", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    expect(screen.getByText("Process List")).toBeDefined();
    expect(screen.getByText("Server Variables")).toBeDefined();
    expect(screen.getByText("Server Status")).toBeDefined();
    expect(screen.getByText("Users")).toBeDefined();
  });

  it("shows ProcessListTab by default", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    expect(await screen.findByPlaceholderText("Filter processes…")).toBeDefined();
  });

  it("switches to Server Variables tab", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);

    fireEvent.click(screen.getByText("Server Variables"));
    expect(await screen.findByPlaceholderText("Filter variables…")).toBeDefined();
  });

  it("switches to Server Status tab", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);

    fireEvent.click(screen.getByText("Server Status"));
    expect(await screen.findByPlaceholderText("Filter status variables…")).toBeDefined();
  });

  it("switches to Users tab and renders UserManagement", () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    fireEvent.click(screen.getByText("Users"));
    expect(screen.getByTestId("user-management")).toBeDefined();
  });
});

describe("ProcessListTab", () => {
  const mockConnectionId = "conn-test-1";

  const mockProcesses = [
    {
      id: 1,
      user: "root",
      host: "localhost",
      db: "test",
      command: "Query",
      time: 1,
      state: "executing",
      info: "SELECT 1",
    },
    { id: 2, user: "app", host: "10.0.0.1", db: null, command: "Sleep", time: 60, state: null, info: null },
    {
      id: 3,
      user: "admin",
      host: "localhost",
      db: "mydb",
      command: "Query",
      time: 120,
      state: "Sending data",
      info: "SELECT * FROM big_table",
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getProcessList).mockResolvedValue(mockProcesses);
    vi.mocked(api.killProcess).mockResolvedValue(undefined);
    vi.mocked(api.killQuery).mockResolvedValue(undefined);
    // clearAllMocks resets calls but not implementations, so a test that marks
    // a process as our own would otherwise leak into the ones after it.
    vi.mocked(api.getOwnThreadIds).mockResolvedValue([]);
  });

  it("presents SQLPilot's own connection as un-killable", async () => {
    // PROCESSLIST includes the sessions the panel is using to read it.
    // Killing the last one exhausted the pool and reported "pool timed out",
    // which never told the user they had disconnected themselves (#433).
    vi.mocked(api.getOwnThreadIds).mockResolvedValue([mockProcesses[0].id]);
    render(<AdminPanel connectionId={mockConnectionId} />);
    await screen.findAllByText("root");

    const buttons = screen.getAllByTitle(/Kill process|own connection/);
    const ownButton = buttons.find((b) => b.getAttribute("title")?.includes("own connection"));
    expect(ownButton).toBeDefined();
    expect((ownButton as HTMLButtonElement).disabled).toBe(true);
  });

  it("leaves other sessions killable", async () => {
    vi.mocked(api.getOwnThreadIds).mockResolvedValue([mockProcesses[0].id]);
    render(<AdminPanel connectionId={mockConnectionId} />);
    await screen.findAllByText("root");

    const killable = screen
      .getAllByTitle(/Kill process/)
      .filter((b) => !(b as HTMLButtonElement).disabled);
    expect(killable.length).toBeGreaterThan(0);
  });

  it("shows loading state initially", async () => {
    vi.mocked(api.getProcessList).mockReturnValue(new Promise(() => {}));
    render(<AdminPanel connectionId={mockConnectionId} />);
    expect(screen.getByText("Loading processes…")).toBeDefined();
  });

  it("renders process list after loading", async () => {
    // Scoped to the table: the user filter's dropdown now carries the same
    // names as options, so a bare getByText is ambiguous (#437).
    render(<AdminPanel connectionId={mockConnectionId} />);
    const table = await screen.findByRole("table");
    for (const user of ["root", "app", "admin"]) {
      expect(within(table).getByText(user)).toBeDefined();
    }
  });

  it("displays error on fetch failure", async () => {
    vi.mocked(api.getProcessList).mockRejectedValue("Fetch error");
    render(<AdminPanel connectionId={mockConnectionId} />);
    expect(await screen.findByText("Fetch error")).toBeDefined();
  });

  it("filters processes by search input", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    const table = await screen.findByRole("table");

    fireEvent.change(screen.getByPlaceholderText("Filter processes…"), {
      target: { value: "app" },
    });

    expect(within(table).getByText("app")).toBeDefined();
    expect(within(table).queryByText("root")).toBeNull();
  });

  it("shows 'No processes match the filters' when filters yield no results", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    await screen.findByRole("table");
    const filterInput = screen.getByPlaceholderText("Filter processes…");
    fireEvent.change(filterInput, { target: { value: "nonexistent" } });
    expect(screen.getByText("No processes match the filters")).toBeDefined();
  });

  it("shows confirm kill on skull button click", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    await screen.findAllByText("root");
    const skullButtons = screen.getAllByTitle(/Kill process/);
    fireEvent.click(skullButtons[0]);
    expect(screen.getByText("Kill connection")).toBeDefined();
    expect(screen.getByText("Kill query")).toBeDefined();
    expect(screen.getByText("Cancel")).toBeDefined();
  });

  it("calls killProcess and refreshes on confirm", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    await screen.findAllByText("root");
    const skullButtons = screen.getAllByTitle(/Kill process/);
    fireEvent.click(skullButtons[0]);
    fireEvent.click(screen.getByText("Kill connection"));
    expect(api.killProcess).toHaveBeenCalledWith(mockConnectionId, 1);
  });

  it("kills only the query when that is what was chosen", async () => {
    // Aborting a long SELECT should not also discard the session's
    // transaction and prepared statements (#430).
    render(<AdminPanel connectionId={mockConnectionId} />);
    await screen.findAllByText("root");
    fireEvent.click(screen.getAllByTitle(/Kill process/)[0]);
    await act(async () => {
      fireEvent.click(screen.getByText("Kill query"));
    });
    expect(api.killQuery).toHaveBeenCalledWith(mockConnectionId, 1);
    expect(api.killProcess).not.toHaveBeenCalled();
  });

  it("offers only Kill connection for an idle session (#833)", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    await screen.findAllByText("root");
    // Process 2 is a Sleep session with no statement.
    fireEvent.click(screen.getByTitle("Kill process 2"));
    expect(screen.queryByText("Kill query")).toBeNull();
    expect(screen.getByText("Kill connection")).toBeDefined();
  });

  it("focuses the first kill choice and closes on Escape (#833)", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    await screen.findAllByText("root");
    const skull = screen.getByTitle("Kill process 1");
    skull.focus();
    fireEvent.click(skull);
    const killQuery = screen.getByText("Kill query");
    expect(document.activeElement).toBe(killQuery);

    fireEvent.keyDown(killQuery, { key: "Escape" });
    expect(screen.queryByText("Kill query")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTitle("Kill process 1"));
  });

  it("focuses Kill connection when there is no query to kill", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    await screen.findAllByText("root");
    fireEvent.click(screen.getByTitle("Kill process 2"));
    expect(document.activeElement).toBe(screen.getByText("Kill connection"));
  });

  it("formats Time and only colours it for running statements (#833)", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    const table = await screen.findByRole("table");
    // 120s running Query: red, shown as minutes.
    const running = within(table).getByText("2m 0s");
    expect(running.className).toContain("color-error");
    // 60s idle Sleep: muted, not alarming.
    const idle = within(table).getByText("1m 0s");
    expect(idle.className).toContain("color-text-muted");
    expect(idle.className).not.toContain("color-error");
  });

  it("marks empty Database, State and Info cells the same way (#836)", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    const table = await screen.findByRole("table");
    // Process 2 has no database, state or statement.
    const row = within(table).getByText("app").closest("tr");
    expect(row).not.toBeNull();
    const cells = Array.from((row as HTMLTableRowElement).cells).map((c) => c.textContent);
    expect(cells[3]).toBe("—");
    expect(cells[6]).toBe("—");
    expect(cells[7]).toBe("—");
    expect(within(table).queryByText("NULL")).toBeNull();
  });

  it("labels the auto-refresh select (#836)", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    await screen.findByRole("table");
    expect(screen.getByRole("combobox", { name: "Auto-refresh interval" })).toBeDefined();
  });

  it("shows error on kill failure", async () => {
    vi.mocked(api.killProcess).mockRejectedValue("Kill failed");
    render(<AdminPanel connectionId={mockConnectionId} />);
    await screen.findAllByText("root");
    const skullButtons = screen.getAllByTitle(/Kill process/);
    fireEvent.click(skullButtons[0]);
    await act(async () => {
      fireEvent.click(screen.getByText("Kill connection"));
    });
    expect(await screen.findByText(/Failed to kill connection/)).toBeDefined();
  });
});

describe("ServerVariablesTab", () => {
  const mockConnectionId = "conn-test-1";

  const mockVariables = [
    { name: "version", value: "8.0.35" },
    { name: "max_connections", value: "151" },
    { name: "innodb_buffer_pool_size", value: "134217728" },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getServerVariables).mockResolvedValue(mockVariables);
  });

  it("renders variable groups after loading", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    fireEvent.click(screen.getByText("Server Variables"));
    expect(await screen.findByText("version")).toBeDefined();
    expect(screen.getByText("8.0.35")).toBeDefined();
  });

  it("shows error on fetch failure", async () => {
    vi.mocked(api.getServerVariables).mockRejectedValue("Var fetch error");
    render(<AdminPanel connectionId={mockConnectionId} />);
    fireEvent.click(screen.getByText("Server Variables"));
    expect(await screen.findByText("Var fetch error")).toBeDefined();
  });

  it("filters variables by search", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    fireEvent.click(screen.getByText("Server Variables"));
    await screen.findByText("version");
    const filterInput = screen.getByPlaceholderText("Filter variables…");
    fireEvent.change(filterInput, { target: { value: "version" } });
    expect(screen.getByText("version")).toBeDefined();
    expect(screen.queryByText("max_connections")).toBeNull();
  });
});

describe("ServerStatusTab", () => {
  const mockConnectionId = "conn-test-1";

  const mockStatusResults = [
    {
      query_id: "q1",
      statement_index: 0,
      columns: [
        { name: "Variable_name", data_type: "VARCHAR", nullable: false, is_primary_key: false },
        { name: "Value", data_type: "VARCHAR", nullable: false, is_primary_key: false },
      ],
      rows: [
        ["Uptime", "3600"],
        ["Queries", "1000"],
        ["Slow_queries", "5"],
        ["Connections", "200"],
        ["Threads_connected", "10"],
        ["Threads_running", "2"],
        ["Threads_cached", "5"],
      ],
      rows_affected: 0,
      execution_time_ms: 10,
      warnings: [],
      rows_truncated: false,
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(runReadingRows).mockResolvedValue(mockStatusResults);
  });

  it("renders metric cards after loading", async () => {
    render(<AdminPanel connectionId={mockConnectionId} />);
    fireEvent.click(screen.getByText("Server Status"));
    expect((await screen.findAllByText("Uptime")).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryAllByText("Connections").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryAllByText(/^QPS/).length).toBeGreaterThanOrEqual(1);
  });

  it("shows error on fetch failure", async () => {
    vi.mocked(runReadingRows).mockRejectedValue("Status error");
    render(<AdminPanel connectionId={mockConnectionId} />);
    fireEvent.click(screen.getByText("Server Status"));
    expect(await screen.findByText("Status error")).toBeDefined();
  });
});
