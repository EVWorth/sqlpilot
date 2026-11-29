import Editor from "@monaco-editor/react";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Clock,
  Cog,
  FunctionSquare,
  Loader2,
  Pencil,
  Play,
  RefreshCw,
  Rows3,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { parseRoutineMetadata, type RoutineParameter } from "../../lib/routine-parser";
import {
  buildDropRoutine,
  buildFunctionCall,
  buildProcedureBatch,
  formatParamValue,
  validateParams,
} from "../../lib/routine-sql";
import { runStatement } from "../../lib/run-statement";
import { isNumericSqlType } from "../../lib/sql-types";
import { cn } from "../../lib/utils";
import { ddlKey, type DdlTarget, useDdlStore } from "../../stores/ddlStore";
import { useEditorStore } from "../../stores/editorStore";
import { confirmDrop } from "../../stores/productionGuardStore";
import { useResultStore } from "../../stores/resultStore";
import { useSettingsStore } from "../../stores/settingsStore";
import { useThemeStore } from "../../stores/themeStore";
import type { QueryResult } from "../../types";

interface RoutineViewerProps {
  connectionId: string;
  database: string;
  routineName: string;
  routineType: "PROCEDURE" | "FUNCTION";
}

export function RoutineViewer({
  connectionId,
  database,
  routineName,
  routineType,
}: RoutineViewerProps) {
  // The DDL, its loading and its error are the DDL store's, shared with the
  // DDL tab for the same routine (#862).
  const target = useMemo(
    (): DdlTarget => ({ connectionId, database, objectName: routineName, objectType: routineType }),
    [connectionId, database, routineName, routineType],
  );
  const entry = useDdlStore((s) => s.entries[ddlKey(target)]);
  const ddl = entry?.ddl ?? "";
  const loading = entry?.loading ?? true;
  const error = entry?.error ?? null;
  const [showDdl, setShowDdl] = useState(true);
  const effectiveTheme = useThemeStore((s) => s.effectiveTheme);
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [executing, setExecuting] = useState(false);
  const [results, setResults] = useState<QueryResult[] | null>(null);
  const [execError, setExecError] = useState<string | null>(null);
  const [execTime, setExecTime] = useState<number | null>(null);
  const [outParamResults, setOutParamResults] = useState<
    Record<string, string>
  >({});

  const loadDdl = useCallback(() => useDdlStore.getState().load(target), [target]);

  useEffect(() => {
    void loadDdl();
  }, [loadDdl]);

  const metadata = useMemo(() => parseRoutineMetadata(ddl), [ddl]);
  const params = metadata.parameters;

  const inParams = useMemo(
    () => params.filter((p) => p.direction === "IN" || p.direction === "INOUT"),
    [params],
  );
  // Checked as the user types, so the answer is beside the input rather than
  // an error after clicking Execute (#398).
  const paramProblems = useMemo(
    () => validateParams(params, paramValues),
    [params, paramValues],
  );
  const hasInvalidParam = Object.keys(paramProblems).length > 0;

  const outParams = useMemo(
    () => params.filter((p) => p.direction === "OUT" || p.direction === "INOUT"),
    [params],
  );

  const handleParamChange = (name: string, value: string) => {
    setParamValues((prev) => ({ ...prev, [name]: value }));
  };

  const handleExecute = async () => {
    setExecuting(true);
    setExecError(null);
    setResults(null);
    setOutParamResults({});

    const startTime = performance.now();

    try {
      if (routineType === "PROCEDURE") {
        await executeProcedure();
      } else {
        await executeFunction();
      }
      setExecTime(Math.round(performance.now() - startTime));
    } catch (e) {
      setExecError(String(e));
      setExecTime(Math.round(performance.now() - startTime));
    } finally {
      setExecuting(false);
    }
  };

  const executeProcedure = async () => {
    const batch = buildProcedureBatch(database, routineName, params, paramValues);
    if (!batch.ok) throw new Error(batch.reason);
    const sql = batch.sql;

    const queryResults = await runStatement({ connectionId, sql, origin: "routine", limit: shownRowLimit() });
    setResults(queryResults);

    // Extract OUT param values from the last result set
    if (outParams.length > 0 && queryResults.length > 0) {
      const lastResult = queryResults[queryResults.length - 1];
      if (lastResult.rows.length > 0) {
        const outVals: Record<string, string> = {};
        lastResult.columns.forEach((col, idx) => {
          const val = lastResult.rows[0][idx];
          outVals[col.name] = val === null ? "NULL" : String(val);
        });
        setOutParamResults(outVals);
      }
    }
  };

  const executeFunction = async () => {
    const args = inParams.map((p) => {
      const val = paramValues[p.name];
      if (val === undefined || val === "") return "NULL";
      const formatted = formatParamValue(val, p.dataType);
      if (!formatted.ok) {
        throw new Error(`${p.name}: ${formatted.reason}`);
      }
      return formatted.sql;
    });

    const sql = buildFunctionCall(database, routineName, args);
    const queryResults = await runStatement({ connectionId, sql, origin: "routine", limit: shownRowLimit() });
    setResults(queryResults);
  };

  const handleEditDdl = () => {
    const tabId = useEditorStore.getState().addTab(connectionId, database);
    useEditorStore.getState().updateTabContent(tabId, ddl);
  };

  const handleDrop = async () => {
    const subject = `${routineType.toLowerCase()} \`${database}\`.\`${routineName}\``;
    if (!(await confirmDrop(connectionId, subject))) return;
    // Through `resultStore.executeQuery`, not `runStatement`. The store is where the
    // production gate lives: on a connection marked production a destructive
    // statement raises the app's own confirmation before anything runs. Going
    // straight to the IPC layer skipped it, so dropping a routine on
    // production was one unstyled browser prompt away (#393).
    try {
      // The outcome of this run, not the store's `error`: that is the shown
      // tab's, and another tab's run may have set it meanwhile (#842).
      const outcome = await useResultStore.getState().executeQuery(
        connectionId,
        buildDropRoutine(routineType, database, routineName),
        database,
      );
      if (outcome.status === "failed") {
        setExecError(outcome.error);
        return;
      }
      // Still open when the production gate is waiting on the user, or when
      // the drop was cancelled. Closing the tab now would hide its subject.
      if (outcome.status !== "succeeded") return;
      const tabId = useEditorStore
        .getState()
        .tabs.find(
          (t) =>
            t.type === "routine"
            && t.routineName === routineName
            && t.database === database,
        )?.id;
      if (tabId) useEditorStore.getState().closeTab(tabId);
    } catch (e) {
      setExecError(String(e));
    }
  };

  const isProcedure = routineType === "PROCEDURE";
  const typeIcon = isProcedure ? <Cog className="h-4 w-4" /> : <FunctionSquare className="h-4 w-4" />;

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center bg-[var(--color-bg-primary)]">
        <Loader2 className="h-6 w-6 animate-spin text-[var(--color-text-muted)]" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 bg-[var(--color-bg-primary)]">
        <AlertCircle className="h-6 w-6 text-[var(--color-error)]" />
        <p className="text-sm text-[var(--color-error)]">{error}</p>
        <button
          onClick={loadDdl}
          className="rounded bg-[var(--color-bg-tertiary)] px-3 py-1 text-xs text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--color-bg-primary)]">
      {/* Top bar */}
      <div className="flex items-center gap-2 border-b border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-3 py-2">
        <span className="flex items-center gap-1.5 text-sm font-medium text-[var(--color-text-primary)]">
          {typeIcon}
          <span className="uppercase text-[10px] font-semibold text-[var(--color-text-muted)]">
            {routineType}
          </span>
          <code className="text-sm text-brand-400">{routineName}</code>
        </span>

        {metadata.returnsType && (
          <span className="ml-2 rounded bg-[var(--color-bg-tertiary)] px-1.5 py-0.5 text-[10px] text-[var(--color-text-muted)]">
            → {metadata.returnsType}
          </span>
        )}

        <div className="ml-auto flex items-center gap-1">
          <button
            onClick={handleExecute}
            disabled={executing || hasInvalidParam}
            title={hasInvalidParam
              ? "Fix the parameter values below first"
              : `Run this ${routineType.toLowerCase()}`}
            className="flex items-center gap-1 rounded bg-brand-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-brand-700 disabled:opacity-50"
          >
            {executing ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
            Execute
          </button>
          <button
            onClick={handleEditDdl}
            className="flex items-center gap-1 rounded px-2 py-1 text-xs text-[var(--color-text-muted)] hover:bg-[var(--color-bg-tertiary)] hover:text-[var(--color-text-secondary)]"
            title="Edit DDL in query tab"
          >
            <Pencil className="h-3 w-3" />
            Edit
          </button>
          <button
            onClick={handleDrop}
            className="flex items-center gap-1 rounded px-2 py-1 text-xs text-[var(--color-error)] hover:surface-error"
            title={`Drop ${routineType.toLowerCase()}`}
          >
            <Trash2 className="h-3 w-3" />
          </button>
          <button
            onClick={loadDdl}
            className="flex items-center gap-1 rounded px-2 py-1 text-xs text-[var(--color-text-muted)] hover:bg-[var(--color-bg-tertiary)] hover:text-[var(--color-text-secondary)]"
            title="Refresh DDL"
          >
            <RefreshCw className="h-3 w-3" />
          </button>
        </div>
      </div>

      {/* Scrollable content */}
      <div className="flex-1 overflow-y-auto">
        {/* DDL Section */}
        <div className="border-b border-[var(--color-border)]">
          <button
            onClick={() => setShowDdl(!showDdl)}
            className="flex w-full items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-secondary)]"
          >
            {showDdl ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            DDL Definition
            {metadata.isDeterministic !== undefined && (
              <span className="ml-2 rounded bg-[var(--color-bg-tertiary)] px-1 py-0.5 text-[9px] text-[var(--color-text-muted)]">
                {metadata.isDeterministic ? "DETERMINISTIC" : "NOT DETERMINISTIC"}
              </span>
            )}
            {metadata.sqlSecurity && (
              <span className="rounded bg-[var(--color-bg-tertiary)] px-1 py-0.5 text-[9px] text-[var(--color-text-muted)]">
                {metadata.sqlSecurity}
              </span>
            )}
          </button>
          {showDdl && (
            <div className="h-[250px] border-t border-[var(--color-border)]">
              <Editor
                value={ddl}
                language="sql"
                // The app's theme, not a fixed dark one: on a light theme the
                // DDL panel was the only black rectangle on the screen.
                theme={effectiveTheme === "dark" ? "vs-dark" : "vs"}
                options={{
                  readOnly: true,
                  minimap: { enabled: false },
                  lineNumbers: "on",
                  scrollBeyondLastLine: false,
                  fontSize: 12,
                  wordWrap: "on",
                  folding: true,
                  renderLineHighlight: "none",
                  overviewRulerLanes: 0,
                  hideCursorInOverviewRuler: true,
                  scrollbar: {
                    verticalScrollbarSize: 8,
                    horizontalScrollbarSize: 8,
                  },
                }}
              />
            </div>
          )}
        </div>

        {/* Parameters Section */}
        {params.length > 0 && (
          <div className="border-b border-[var(--color-border)] px-3 py-2">
            <h3 className="mb-2 text-xs font-medium text-[var(--color-text-secondary)]">
              Parameters
            </h3>
            <div className="space-y-1.5">
              {params.map((p) => (
                <ParameterRow
                  key={p.name}
                  param={p}
                  value={paramValues[p.name] ?? ""}
                  outValue={outParamResults[p.name]}
                  problem={paramProblems[p.name]}
                  onChange={(v) => handleParamChange(p.name, v)}
                />
              ))}
            </div>
          </div>
        )}

        {/* Metadata badges */}
        {metadata.comment && (
          <div className="border-b border-[var(--color-border)] px-3 py-2">
            <p className="text-xs italic text-[var(--color-text-muted)]">
              {metadata.comment}
            </p>
          </div>
        )}

        {/* Execution error */}
        {execError && (
          <div className="mx-3 mt-2 flex items-start gap-2 rounded border edge-error surface-error px-3 py-2">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--color-error)]" />
            <pre className="flex-1 whitespace-pre-wrap text-xs text-[var(--color-error)]">
              {execError}
            </pre>
          </div>
        )}

        {/* Results Section */}
        {results && results.length > 0 && (
          <div className="px-3 py-2">
            <div className="mb-2 flex items-center gap-3">
              <h3 className="text-xs font-medium text-[var(--color-text-secondary)]">
                Results
              </h3>
              {execTime !== null && (
                <span className="flex items-center gap-1 text-[10px] text-[var(--color-text-muted)]">
                  <Clock className="h-3 w-3" />
                  {execTime}ms
                </span>
              )}
            </div>
            {results.map((result, idx) => <ResultTable key={idx} result={result} index={idx} />)}
          </div>
        )}
      </div>
    </div>
  );
}

function ParameterRow({
  param,
  value,
  outValue,
  problem,
  onChange,
}: {
  param: RoutineParameter;
  value: string;
  outValue?: string;
  /** Why this value cannot be sent, if it cannot. */
  problem?: string;
  onChange: (v: string) => void;
}) {
  const isReadOnly = param.direction === "OUT";
  const displayValue = isReadOnly && outValue !== undefined ? outValue : value;

  const directionColor = {
    IN: "text-[var(--color-accent)] surface-accent edge-accent",
    OUT: "text-[var(--color-warning)] surface-warning edge-warning",
    INOUT: "text-purple-400 bg-purple-500/10 border-purple-500/30",
  }[param.direction];

  const inputType = getInputType(param.dataType);

  const errorId = `param-error-${param.name}`;

  return (
    <div>
      <div className="flex items-center gap-2">
        <span
          className={cn(
            "w-12 shrink-0 rounded border px-1.5 py-0.5 text-center text-[9px] font-bold",
            directionColor,
          )}
        >
          {param.direction}
        </span>
        <label
          className="w-28 shrink-0 truncate text-xs font-medium text-[var(--color-text-primary)]"
          htmlFor={`param-${param.name}`}
        >
          {param.name}
        </label>
        <span className="w-32 shrink-0 truncate text-[10px] text-[var(--color-text-muted)]">
          {param.dataType}
        </span>
        <input
          id={`param-${param.name}`}
          type={inputType}
          // A numeric keypad on a phone, without the browser's own parsing.
          inputMode={inputType === "text" && isNumericSqlType(param.dataType)
            ? "numeric"
            : undefined}
          value={displayValue}
          onChange={(e) => onChange(e.target.value)}
          readOnly={isReadOnly}
          placeholder={isReadOnly ? "(output)" : `Enter ${param.name}...`}
          aria-invalid={problem !== undefined}
          aria-describedby={problem ? errorId : undefined}
          className={cn(
            "flex-1 rounded border border-[var(--color-border)] bg-[var(--color-bg-tertiary)] px-2 py-1 text-xs text-[var(--color-text-primary)] placeholder-[var(--color-text-muted)] focus:border-brand-500 focus:outline-none",
            isReadOnly && "cursor-default opacity-70",
            outValue !== undefined
              && isReadOnly
              && "edge-warning surface-warning text-[var(--color-warning)]",
            problem && "edge-error surface-error",
          )}
        />
      </div>
      {problem && (
        <p id={errorId} className="ml-[13.5rem] mt-0.5 text-[10px] text-[var(--color-error)]">
          {problem}
        </p>
      )}
    </div>
  );
}

/**
 * The row limit the editor applies, for the routine viewer's result tables.
 * They draw every row they are given, unlike the results grid, which reads
 * from the backend's result store a window at a time; without a limit a
 * procedure returning a million rows would fill the window.
 */
function shownRowLimit(): number {
  const { limitEnabled, maxResultRows } = useSettingsStore.getState().querySettings;
  return limitEnabled ? maxResultRows : ROUTINE_ROW_CEILING;
}

/** The cap when the user has turned the editor's row limit off. */
const ROUTINE_ROW_CEILING = 10_000;

function ResultTable({
  result,
  index,
}: {
  result: QueryResult;
  index: number;
}) {
  if (result.columns.length === 0) {
    return (
      <div className="mb-2 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-3 py-2">
        <div className="flex items-center gap-2 text-xs text-[var(--color-text-muted)]">
          <Rows3 className="h-3 w-3" />
          Statement {index + 1}: {result.rows_affected} row(s) affected
          <span className="ml-auto text-[10px]">
            {result.execution_time_ms}ms
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="mb-2 overflow-hidden rounded border border-[var(--color-border)]">
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="bg-[var(--color-bg-tertiary)]">
              {result.columns.map((col) => (
                <th
                  key={col.name}
                  className="whitespace-nowrap border-b border-r border-[var(--color-border)] px-2 py-1 text-left font-medium text-[var(--color-text-secondary)]"
                >
                  {col.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.rows.map((row, rowIdx) => (
              <tr
                key={rowIdx}
                className="hover:bg-[var(--color-bg-secondary)]"
              >
                {row.map((cell, colIdx) => (
                  <td
                    key={colIdx}
                    className={cn(
                      "whitespace-nowrap border-b border-r border-[var(--color-border)] px-2 py-1",
                      cell === null
                        ? "italic text-[var(--color-text-muted)]"
                        : "text-[var(--color-text-primary)]",
                    )}
                  >
                    {cell === null ? "NULL" : String(cell)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex items-center gap-2 bg-[var(--color-bg-tertiary)] px-2 py-1 text-[10px] text-[var(--color-text-muted)]">
        <Rows3 className="h-3 w-3" />
        {result.rows.length} row(s)
        {result.rows_truncated
          && " shown: the rest are past the row limit; run the CALL in an editor tab to page through them"}
        <span className="ml-auto">{result.execution_time_ms}ms</span>
      </div>
    </div>
  );
}

/**
 * The input a parameter gets.
 *
 * Exact numerics deliberately get a text box rather than `type="number"`. A
 * number input silently discards what the browser cannot parse — the value
 * reads back as `""`, which this dialog sends as NULL, so a mistyped id
 * became a call with no id rather than an error. Its spinner also rounds a
 * BIGINT past 2^53, which is the precision the type exists for. Text plus the
 * numeric keypad plus the inline check below keeps the value the user typed
 * and says what is wrong with it (#398).
 */
function getInputType(dataType: string): string {
  const upper = dataType.toUpperCase();
  if (/^(TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT|DECIMAL|NUMERIC)\b/.test(upper)) {
    return "text";
  }
  if (/^(FLOAT|DOUBLE|REAL)\b/.test(upper)) {
    return "number";
  }
  if (/^DATE$/.test(upper)) {
    return "date";
  }
  if (/^(DATETIME|TIMESTAMP)\b/.test(upper)) {
    return "datetime-local";
  }
  if (/^TIME\b/.test(upper)) {
    return "time";
  }
  return "text";
}
