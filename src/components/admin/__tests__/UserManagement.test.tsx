import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UserManagement } from "../UserManagement";

vi.mock("../../../lib/tauri-api", () => ({
  api: {
    getDatabases: vi.fn(),
  },
}));

// What `runStatement` runs through: the store run and the read back, tested
// in `stored-rows.test.ts`. It takes the arguments `api.executeQuery` took.
vi.mock("../../../lib/stored-rows", () => ({ runReadingRows: vi.fn() }));

vi.mock("../CreateUserDialog", () => ({
  CreateUserDialog: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="create-user-dialog">CreateUserDialog</div> : null,
}));

vi.mock("../ChangePasswordDialog", () => ({
  ChangePasswordDialog: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="change-password-dialog">ChangePasswordDialog</div> : null,
}));

import { runReadingRows } from "../../../lib/stored-rows";
import { api } from "../../../lib/tauri-api";

const mockUserResults = (users: Array<Record<string, string | null>>) => [
  {
    query_id: "q1",
    statement_index: 0,
    columns: [
      { name: "User", data_type: "VARCHAR", nullable: false, is_primary_key: false },
      { name: "Host", data_type: "VARCHAR", nullable: false, is_primary_key: false },
      { name: "account_locked", data_type: "STRING", nullable: true, is_primary_key: false },
      { name: "password_expired", data_type: "STRING", nullable: true, is_primary_key: false },
      { name: "password_last_changed", data_type: "STRING", nullable: true, is_primary_key: false },
    ],
    rows: users.map((
      u,
    ) => [u.User, u.Host, u.account_locked ?? null, u.password_expired ?? null, u.password_last_changed ?? null]),
    rows_affected: 0,
    execution_time_ms: 5,
    warnings: [],
    rows_truncated: false,
  },
];

describe("UserManagement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows loading state initially", async () => {
    vi.mocked(runReadingRows).mockReturnValue(new Promise(() => {}));
    render(<UserManagement connectionId="conn-1" />);
    expect(screen.getByText("Loading users…")).toBeDefined();
  });

  it("renders user list after loading", async () => {
    vi.mocked(runReadingRows).mockResolvedValue(
      mockUserResults([
        { User: "root", Host: "localhost", account_locked: null, password_expired: null, password_last_changed: null },
        { User: "app", Host: "%", account_locked: "Y", password_expired: null, password_last_changed: null },
      ]),
    );

    render(<UserManagement connectionId="conn-1" />);
    expect(await screen.findByText("root")).toBeDefined();
    expect(screen.getByText("app")).toBeDefined();
    expect(screen.getByText("localhost")).toBeDefined();
  });

  it("shows error on fetch failure", async () => {
    vi.mocked(runReadingRows).mockRejectedValue("Access denied");
    render(<UserManagement connectionId="conn-1" />);
    expect(await screen.findByText("Access denied")).toBeDefined();
  });

  it("filters users by search", async () => {
    vi.mocked(runReadingRows).mockResolvedValue(
      mockUserResults([
        { User: "root", Host: "localhost", account_locked: null, password_expired: null, password_last_changed: null },
        { User: "app_user", Host: "%", account_locked: null, password_expired: null, password_last_changed: null },
      ]),
    );

    render(<UserManagement connectionId="conn-1" />);
    await screen.findByText("root");

    fireEvent.change(screen.getByPlaceholderText("Filter users…"), {
      target: { value: "app" },
    });

    expect(screen.queryByText("root")).toBeNull();
    expect(screen.getByText("app_user")).toBeDefined();
  });

  it("shows 'No users found' when list is empty", async () => {
    vi.mocked(runReadingRows).mockResolvedValue(mockUserResults([]));
    render(<UserManagement connectionId="conn-1" />);
    expect(await screen.findByText("No users found")).toBeDefined();
  });

  it("shows 'Select a user to view details' initially", async () => {
    vi.mocked(runReadingRows).mockResolvedValue(
      mockUserResults([
        { User: "root", Host: "localhost", account_locked: null, password_expired: null, password_last_changed: null },
      ]),
    );

    render(<UserManagement connectionId="conn-1" />);
    await screen.findByText("root");
    expect(screen.getByText("Select a user to view details")).toBeDefined();
  });

  it("shows user detail when a user row is clicked", async () => {
    vi.mocked(runReadingRows).mockResolvedValue(
      mockUserResults([
        { User: "root", Host: "localhost", account_locked: null, password_expired: null, password_last_changed: null },
      ]),
    );

    render(<UserManagement connectionId="conn-1" />);
    await screen.findByText("root");
    fireEvent.click(screen.getByText("root"));
    expect(screen.getByText(/root@localhost/)).toBeDefined();
    expect(screen.getByText("Grants")).toBeDefined();
    expect(screen.getByText("Privileges")).toBeDefined();
  });

  it("opens CreateUserDialog on New button click", async () => {
    vi.mocked(runReadingRows).mockResolvedValue(mockUserResults([]));
    render(<UserManagement connectionId="conn-1" />);
    await screen.findByText("No users found");

    fireEvent.click(screen.getByText("New"));
    expect(screen.getByTestId("create-user-dialog")).toBeDefined();
  });

  it("shows locked badge for locked users", async () => {
    vi.mocked(runReadingRows).mockResolvedValue(
      mockUserResults([
        {
          User: "locked_user",
          Host: "localhost",
          account_locked: "Y",
          password_expired: null,
          password_last_changed: null,
        },
      ]),
    );

    render(<UserManagement connectionId="conn-1" />);
    expect(await screen.findByText("Locked")).toBeDefined();
  });

  it("shows expired badge for expired password users", async () => {
    vi.mocked(runReadingRows).mockResolvedValue(
      mockUserResults([
        {
          User: "expired_user",
          Host: "localhost",
          account_locked: null,
          password_expired: "Y",
          password_last_changed: null,
        },
      ]),
    );

    render(<UserManagement connectionId="conn-1" />);
    expect(await screen.findByText("Expired")).toBeDefined();
  });

  it("shows user count in footer", async () => {
    vi.mocked(runReadingRows).mockResolvedValue(
      mockUserResults([
        { User: "root", Host: "localhost", account_locked: null, password_expired: null, password_last_changed: null },
        { User: "app", Host: "%", account_locked: null, password_expired: null, password_last_changed: null },
      ]),
    );

    render(<UserManagement connectionId="conn-1" />);
    await screen.findByText("root");
    expect(screen.getByText("2 users")).toBeDefined();
  });
});

describe("degraded user status (#440)", () => {
  it("marks lock and expiry as unknown when the full query fails", async () => {
    // MariaDB and restricted grants lack some of those columns. The fallback
    // fills them with null, which rendered as "no badge" — indistinguishable
    // from an account that is genuinely fine. A locked account looking
    // unremarkable is the dangerous reading on an admin screen.
    vi.mocked(runReadingRows).mockImplementation((_conn: string, sql: string) => {
      if (sql.includes("account_locked")) {
        return Promise.reject(new Error("Unknown column 'account_locked'"));
      }
      return Promise.resolve([
        {
          query_id: "q1",
          statement_index: 0,
          columns: [
            { name: "User", data_type: "VARCHAR", nullable: false, is_primary_key: false },
            { name: "Host", data_type: "VARCHAR", nullable: false, is_primary_key: false },
          ],
          rows: [["alice", "%"]],
          rows_affected: 0,
          execution_time_ms: 1,
          warnings: [],
          rows_truncated: false,
        },
      ]) as never;
    });

    render(<UserManagement connectionId="c1" />);
    expect(await screen.findByText("alice")).toBeDefined();
    expect(screen.getByText("unknown")).toBeDefined();
  });

  it("shows no unknown marker when the full query succeeds", async () => {
    vi.mocked(runReadingRows).mockResolvedValue(
      mockUserResults([{ User: "alice", Host: "%" }]) as never,
    );

    render(<UserManagement connectionId="c1" />);
    expect(await screen.findByText("alice")).toBeDefined();
    expect(screen.queryByText("unknown")).toBeNull();
  });
});

describe("per-database privilege edits (#441)", () => {
  /** SHOW GRANTS / user-list / database-list responses for the editor. */
  function wireEditor() {
    vi.mocked(api.getDatabases).mockResolvedValue([{ name: "db1" }, { name: "db2" }] as never);
    vi.mocked(runReadingRows).mockImplementation((_conn: string, sql: string) => {
      if (sql.startsWith("SHOW GRANTS")) {
        return Promise.resolve([
          {
            query_id: "g",
            statement_index: 0,
            columns: [{ name: "Grants", data_type: "VARCHAR", nullable: false, is_primary_key: false }],
            rows: [["GRANT USAGE ON *.* TO 'alice'@'%'"]],
            rows_affected: 0,
            execution_time_ms: 1,
            warnings: [],
            rows_truncated: false,
          },
        ]) as never;
      }
      return Promise.resolve(mockUserResults([{ User: "alice", Host: "%" }])) as never;
    });
  }

  async function openPrivileges() {
    render(<UserManagement connectionId="c1" />);
    fireEvent.click(await screen.findByText("alice"));
    fireEvent.click(await screen.findByText("Privileges"));
    const select = await screen.findByRole("combobox");
    // The database list loads asynchronously; changing the select before its
    // options exist silently does nothing.
    await screen.findByRole("option", { name: /db1/ });
    return select;
  }

  /**
   * The database section only. The global privilege checkboxes come first in
   * the DOM, so an unscoped getAllByRole("checkbox")[0] is a *global* toggle —
   * which would persist across a database switch no matter what, and make this
   * test pass for the wrong reason.
   */
  function dbSection() {
    return within(screen.getByTestId("db-privileges"));
  }

  it("keeps edits when switching to another database and back", async () => {
    // Toggling on db1, switching to db2, then back used to reload db1 fresh
    // and silently discard the edit.
    wireEditor();
    const select = await openPrivileges();

    await act(async () => {
      fireEvent.change(select, { target: { value: "db1" } });
    });
    await act(async () => {
      fireEvent.click(dbSection().getAllByRole("checkbox")[0]);
    });
    expect((dbSection().getAllByRole("checkbox")[0] as HTMLInputElement).checked).toBe(true);

    await act(async () => {
      fireEvent.change(select, { target: { value: "db2" } });
    });
    await act(async () => {
      fireEvent.change(select, { target: { value: "db1" } });
    });

    expect((dbSection().getAllByRole("checkbox")[0] as HTMLInputElement).checked).toBe(true);
  });

  it("says which databases have unapplied changes", async () => {
    wireEditor();
    const select = await openPrivileges();
    await act(async () => {
      fireEvent.change(select, { target: { value: "db1" } });
    });
    await act(async () => {
      fireEvent.click(dbSection().getAllByRole("checkbox")[0]);
    });
    await act(async () => {
      fireEvent.change(select, { target: { value: "db2" } });
    });

    // The edit is on a database that is no longer on screen, so the UI has to
    // say so — otherwise Apply sends changes the user cannot see.
    expect(await screen.findByText(/unapplied changes on db1/)).toBeDefined();
  });
});

describe("partial privilege failure (#439)", () => {
  it("says what applied, what failed and what was skipped", async () => {
    // GRANT and REVOKE each force an implicit commit, so a half-applied
    // change cannot be rolled back. Reporting only the failing statement's
    // error left the user unable to tell what the server now holds.
    vi.mocked(api.getDatabases).mockResolvedValue([{ name: "db1" }] as never);
    let seen = 0;
    vi.mocked(runReadingRows).mockImplementation((_c: string, sql: string) => {
      if (sql.startsWith("SHOW GRANTS")) {
        return Promise.resolve([
          {
            query_id: "g",
            statement_index: 0,
            columns: [{ name: "G", data_type: "V", nullable: false, is_primary_key: false }],
            rows: [["GRANT SELECT, INSERT ON *.* TO 'alice'@'%'"]],
            rows_affected: 0,
            execution_time_ms: 1,
            warnings: [],
            rows_truncated: false,
          },
        ]) as never;
      }
      if (sql.startsWith("REVOKE") || sql.startsWith("GRANT") || sql.startsWith("FLUSH")) {
        seen += 1;
        // Succeed on the first, fail on the second.
        return seen === 1
          ? (Promise.resolve([]) as never)
          : (Promise.reject(new Error("Access denied")) as never);
      }
      return Promise.resolve(mockUserResults([{ User: "alice", Host: "%" }])) as never;
    });

    render(<UserManagement connectionId="c1" />);
    fireEvent.click(await screen.findByText("alice"));
    fireEvent.click(await screen.findByText("Privileges"));

    // Two global changes, so there is a statement either side of the failure.
    const globalBoxes = await screen.findAllByRole("checkbox");
    await act(async () => {
      fireEvent.click(globalBoxes[0]);
    });
    await act(async () => {
      fireEvent.click(globalBoxes[2]);
    });
    // Apply Changes opens the preview; Execute is what runs the batch (#439).
    await act(async () => {
      fireEvent.click(screen.getByText("Apply Changes"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Execute"));
    });

    const report = await screen.findByText(/Applied 1 of/);
    expect(report.textContent).toContain("Failed:");
    expect(report.textContent).toContain("cannot be rolled back");
    expect(report.textContent).toContain("refreshed from the server");
  });

  describe("privilege changes are shown before they run", () => {
    /**
     * The DCL statements that actually reached the server for *this* test's
     * connection. Components mounted by earlier tests keep settling their
     * promises into the same mock, so the id is part of the filter.
     */
    function dclCalls() {
      return vi.mocked(runReadingRows).mock.calls.filter(([id, sql]) =>
        id === "conn-1" && typeof sql === "string" && /^(GRANT|REVOKE|FLUSH)/.test(sql)
      );
    }

    async function openPrivilegesAndToggle() {
      vi.mocked(runReadingRows).mockImplementation(
        ((_c: string, sql: string) => {
          if (sql.startsWith("SHOW GRANTS")) return Promise.resolve([]) as never;
          if (/^(GRANT|REVOKE|FLUSH)/.test(sql)) return Promise.resolve([]) as never;
          return Promise.resolve(mockUserResults([{ User: "alice", Host: "%" }])) as never;
        }) as never,
      );

      render(<UserManagement connectionId="conn-1" />);
      fireEvent.click(await screen.findByText("alice"));
      fireEvent.click(await screen.findByText("Privileges"));
      const boxes = await screen.findAllByRole("checkbox");
      await act(async () => {
        fireEvent.click(boxes[0]);
      });
    }

    it("shows the statements instead of running them", async () => {
      // GRANT and REVOKE force an implicit commit, so once Apply runs there is
      // no way back. The preview is the last point at which the whole change
      // can still be reconsidered (#439).
      await openPrivilegesAndToggle();
      await act(async () => {
        fireEvent.click(screen.getByText("Apply Changes"));
      });

      expect(screen.getByText("SQL Preview")).toBeInTheDocument();
      expect(dclCalls()).toHaveLength(0);
    });

    it("runs nothing when the preview is closed", async () => {
      await openPrivilegesAndToggle();
      await act(async () => {
        fireEvent.click(screen.getByText("Apply Changes"));
      });
      await act(async () => {
        fireEvent.click(screen.getByText("Close"));
      });

      expect(dclCalls()).toHaveLength(0);
    });

    it("runs the batch on Execute", async () => {
      await openPrivilegesAndToggle();
      await act(async () => {
        fireEvent.click(screen.getByText("Apply Changes"));
      });
      await act(async () => {
        fireEvent.click(screen.getByText("Execute"));
      });

      expect(dclCalls().length).toBeGreaterThan(0);
    });
  });
});
