//! The live app, behind the workspace trait.
//!
//! Everything here is a forward: the schema questions go to the inspector the
//! UI uses, and `run` goes to the executor the editor uses. That is deliberate
//! — an agent running a different query path from the one a person runs would
//! mean two sets of timeouts, two row caps and two sets of bugs, and the
//! agent's set would be the one nobody noticed was wrong.
//!
//! One thing is translated rather than forwarded: the connection id. An agent
//! addresses a connection by its **profile** id, which is stable across
//! restarts, because a harness config that names a connection has to keep
//! meaning the same connection tomorrow. The manager and the executor work in
//! per-session connection ids, so every method here resolves one to the other,
//! and a profile that is not connected right now fails with a sentence saying
//! exactly that rather than with "not found".
//!
//! No policy decisions happen in this file. By the time a method here is
//! called, `mas-mcp` has already decided the call is permitted; a check
//! repeated here would be a second rule to keep in step with the first.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use mas_core::connection::{ConnectionManager, ConnectionStore, Route};
use mas_core::error::{Completed, CoreError};
use mas_core::history::{HistoryEntry, HistoryQuery, HistoryStore};
use mas_core::models::query::QueryResult;
use mas_core::models::ResultHandle;
use mas_core::query::staged::{
    CancelReach, StageError, StagedWrite as CoreStagedWrite, DEFAULT_DEADLINE,
};
use mas_core::query::{ExplainFormat, ExplainResponse, QueryExecutor};
use mas_core::results::ResultStore;
use mas_core::schema::inspector::{
    ColumnInfo, DatabaseInfo, ForeignKeyInfo, IndexInfo, ReferencingKey, RoutineInfo, SchemaMatch,
    TableInfo, TriggerInfo, ViewInfo,
};
use mas_core::schema::SchemaInspector;
use mas_mcp::grants::{ConnectionFacts, Grants};
use mas_mcp::workspace::{HistoryFilter, LiveConnection, ObjectKind, Workspace};

use crate::mcp::state::McpState;

/// How long a staged write waits for an answer.
///
/// The dialog's own deadline is longer, so the wait that ends first is the one
/// holding database locks rather than the one holding a window open.
const STAGE_DEADLINE: std::time::Duration = DEFAULT_DEADLINE;

pub struct AppWorkspace {
    connections: Arc<ConnectionManager>,
    /// Writes that have run and are waiting for the user to answer.
    ///
    /// Held here rather than in the tool call, because the call that stages a
    /// write and the call that commits it are two different awaits and the
    /// transaction has to outlive the first.
    staged: Arc<Mutex<HashMap<String, CoreStagedWrite>>>,
    history: Arc<HistoryStore>,
    /// The saved profiles, so a shared connection has a policy whether or not
    /// it is connected right now.
    store: Arc<ConnectionStore>,
    /// Schema reads, on this agent session's own connections.
    inspector: Arc<SchemaInspector>,
    executor: Arc<QueryExecutor>,
    /// Where the rows of what an agent runs are written, as the editor's
    /// are: the app's one result store (`docs/design/RESULT_STORE.md`). A
    /// result lives there only while the tool call reads it.
    results: Arc<ResultStore>,
    state: McpState,
    /// Which agent session this is. Everything it runs goes to connections of
    /// its own, keyed by this, so neither the editor nor another agent waits
    /// on it (#731, FR-6.3.2).
    session: String,
    /// The in-app agent session this belongs to, when the harness said so.
    /// Set once, and linked to `session` in [`McpState`] so the panel's Stop
    /// can reach what this runs (#868). Unset for an external client.
    owner: OnceLock<String>,
}

impl AppWorkspace {
    /// The live connection for a profile, or why there is not one.
    ///
    /// "Shared but not connected" is an ordinary state — the user shares a
    /// connection once and connects to it when they need it — so it gets its
    /// own message rather than being reported as a missing connection, which
    /// would send an agent looking for a typo that is not there.
    fn live(&self, profile_id: &str) -> Result<String, CoreError> {
        self.connections
            .list_connections()
            .into_iter()
            .find(|info| info.profile_id == profile_id)
            .map(|info| info.id)
            .ok_or_else(|| {
                CoreError::NotFound(format!(
                    "The connection \"{profile_id}\" is shared with agents but is not connected \
                     right now. Ask the user to connect it in SQLPilot."
                ))
            })
    }

    /// Take a staged write out of the register, or say it is gone.
    ///
    /// Gone means answered already, or expired: either way there is nothing to
    /// commit, and saying which is more useful than a missing-key error.
    fn take_staged(&self, id: &str) -> Result<CoreStagedWrite, CoreError> {
        self.staged
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id)
            .ok_or_else(|| {
                CoreError::Query(
                    "That change is no longer waiting — it was already answered, or it timed out \
                     and was rolled back. Nothing was applied. Try it again if you still want it."
                        .to_string(),
                )
            })
    }

    pub fn new(
        connections: Arc<ConnectionManager>,
        store: Arc<ConnectionStore>,
        history: Arc<HistoryStore>,
        executor: Arc<QueryExecutor>,
        results: Arc<ResultStore>,
        state: McpState,
    ) -> Self {
        Self::in_session(
            connections,
            Arc::new(Mutex::new(HashMap::new())),
            store,
            history,
            executor,
            results,
            state,
        )
    }

    /// A workspace for a new agent session, sharing everything but the
    /// database connections.
    fn in_session(
        connections: Arc<ConnectionManager>,
        staged: Arc<Mutex<HashMap<String, CoreStagedWrite>>>,
        store: Arc<ConnectionStore>,
        history: Arc<HistoryStore>,
        executor: Arc<QueryExecutor>,
        results: Arc<ResultStore>,
        state: McpState,
    ) -> Self {
        let session = format!("agent-{}", uuid::Uuid::new_v4());
        Self {
            // Tracked, so the agent panel's Stop reaches a schema read the
            // way it reaches a query (#894).
            inspector: Arc::new(
                SchemaInspector::for_route(connections.clone(), Route::Agent(session.clone()))
                    .tracked_by(executor.tracker()),
            ),
            connections,
            staged,
            history,
            store,
            executor,
            results,
            state,
            session,
            owner: OnceLock::new(),
        }
    }

    /// Run `sql` on this session's connections, its rows written to the
    /// result store, and read every result back whole.
    ///
    /// The row cap is the `limit` the statement ran with, so what is read
    /// back is bounded by it (or by the store's budget, which reports
    /// `StoreFull`). Every result is released however the call ends: after
    /// reading, when reading fails, when the run fails part way with results
    /// already stored, and when the tool call is dropped while reading.
    async fn run_and_read(
        &self,
        connection_id: &str,
        database: Option<&str>,
        sql: &str,
        limit: Option<u64>,
    ) -> Result<Vec<QueryResult>, CoreError> {
        let held = self.run_held(connection_id, database, sql, limit).await?;
        let store = Arc::clone(&self.results);
        let handles = held.handles.clone();
        tokio::task::spawn_blocking(move || {
            handles
                .iter()
                .map(|handle| store.query_result(handle))
                .collect::<Result<Vec<QueryResult>, CoreError>>()
        })
        .await
        .map_err(|e| CoreError::Storage(format!("Reading a result back failed: {e}")))?
    }

    /// Run `sql` on this session's connections into the result store. The
    /// results are released when what this returns is dropped; on a failure,
    /// the ones that completed before it are released at once.
    async fn run_held(
        &self,
        connection_id: &str,
        database: Option<&str>,
        sql: &str,
        limit: Option<u64>,
    ) -> Result<Held, CoreError> {
        let ran = self
            .executor
            .run_in(
                self.route(),
                connection_id,
                sql,
                database.map(str::to_string),
                limit,
                None,
                &self.results,
            )
            .await;
        match ran {
            Ok(handles) => Ok(Held {
                store: Arc::clone(&self.results),
                handles,
            }),
            Err(e) => {
                if let CoreError::AtStatement {
                    completed: Completed::Handles(handles),
                    ..
                } = &e
                {
                    drop(Held {
                        store: Arc::clone(&self.results),
                        handles: handles.clone(),
                    });
                }
                Err(e)
            }
        }
    }

    /// Where this session's statements run.
    fn route(&self) -> Route {
        Route::Agent(self.session.clone())
    }
}

impl Drop for AppWorkspace {
    /// The agent session is over: give its connections back now rather than
    /// when they next sit idle for a minute.
    fn drop(&mut self) {
        if let Some(owner) = self.owner.get() {
            self.state.unlink_route(owner, &self.session);
        }
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let connections = self.connections.clone();
            let session = self.session.clone();
            runtime.spawn(async move { connections.close_agent_session(&session).await });
        }
    }
}

#[async_trait::async_trait]
impl Workspace for AppWorkspace {
    fn for_session(&self) -> Option<Arc<dyn Workspace>> {
        Some(Arc::new(Self::in_session(
            self.connections.clone(),
            self.staged.clone(),
            self.store.clone(),
            self.history.clone(),
            self.executor.clone(),
            self.results.clone(),
            self.state.clone(),
        )))
    }

    fn bind_owner(&self, owner: &str) {
        // Once: the server calls this only for the first owner it sees, and a
        // second would leave a stale link behind for the first.
        if self.owner.set(owner.to_string()).is_ok() {
            self.state.link_route(owner, &self.session);
        }
    }

    fn grants(&self) -> Grants {
        self.state.grants()
    }

    fn live_connections(&self) -> Vec<LiveConnection> {
        self.connections
            .list_connections()
            .into_iter()
            .map(|info| LiveConnection {
                read_only: self.connections.is_read_only(&info.id),
                // The profile id, not the session id: a harness config naming
                // this connection has to still mean it after a restart.
                id: info.profile_id,
                // Never silently "development": a profile with no environment
                // is an unlabelled one, and the policy treats it as such.
                environment: info
                    .environment
                    .map(|e| e.to_string())
                    .unwrap_or_else(|| "unknown".to_string()),
                name: info.name,
                server_version: info.server_version,
                default_database: info.database,
            })
            .collect()
    }

    fn facts(&self, connection_id: &str) -> Option<ConnectionFacts> {
        // Answered from the saved profiles rather than from the live
        // connections, so that a shared-but-not-connected profile still has a
        // policy. The refusal for "not connected" then comes from the call
        // that needs the server, and says so.
        let profile = self.store.get_existing(connection_id).ok().flatten()?;
        Some(ConnectionFacts {
            id: profile.id,
            name: profile.name,
            environment: profile.environment.map(|e| e.to_string()),
            read_only: profile.read_only,
        })
    }

    async fn databases(&self, connection_id: &str) -> Result<Vec<DatabaseInfo>, CoreError> {
        let connection_id = &self.live(connection_id)?;
        self.inspector.get_databases(connection_id).await
    }

    async fn tables(
        &self,
        connection_id: &str,
        database: &str,
    ) -> Result<Vec<TableInfo>, CoreError> {
        let connection_id = &self.live(connection_id)?;
        self.inspector.get_tables(connection_id, database).await
    }

    async fn columns(
        &self,
        connection_id: &str,
        database: &str,
        table: &str,
    ) -> Result<Vec<ColumnInfo>, CoreError> {
        let connection_id = &self.live(connection_id)?;
        self.inspector
            .get_columns(connection_id, database, table)
            .await
    }

    async fn indexes(
        &self,
        connection_id: &str,
        database: &str,
        table: &str,
    ) -> Result<Vec<IndexInfo>, CoreError> {
        let connection_id = &self.live(connection_id)?;
        self.inspector
            .get_indexes(connection_id, database, table)
            .await
    }

    async fn foreign_keys(
        &self,
        connection_id: &str,
        database: &str,
        table: &str,
    ) -> Result<Vec<ForeignKeyInfo>, CoreError> {
        let connection_id = &self.live(connection_id)?;
        self.inspector
            .get_foreign_keys(connection_id, database, table)
            .await
    }

    async fn referencing_keys(
        &self,
        connection_id: &str,
        database: &str,
        table: &str,
    ) -> Result<Vec<ReferencingKey>, CoreError> {
        let connection_id = &self.live(connection_id)?;
        self.inspector
            .get_referencing_keys(connection_id, database, table)
            .await
    }

    async fn views(&self, connection_id: &str, database: &str) -> Result<Vec<ViewInfo>, CoreError> {
        let connection_id = &self.live(connection_id)?;
        self.inspector.get_views(connection_id, database).await
    }

    async fn routines(
        &self,
        connection_id: &str,
        database: &str,
    ) -> Result<Vec<RoutineInfo>, CoreError> {
        let connection_id = &self.live(connection_id)?;
        self.inspector.get_routines(connection_id, database).await
    }

    async fn triggers(
        &self,
        connection_id: &str,
        database: &str,
    ) -> Result<Vec<TriggerInfo>, CoreError> {
        let connection_id = &self.live(connection_id)?;
        self.inspector.get_triggers(connection_id, database).await
    }

    async fn ddl(
        &self,
        connection_id: &str,
        database: &str,
        object: &str,
        kind: ObjectKind,
    ) -> Result<String, CoreError> {
        let connection_id = &self.live(connection_id)?;
        match kind {
            ObjectKind::Table => {
                self.inspector
                    .get_table_ddl(connection_id, database, object)
                    .await
            }
            ObjectKind::View => {
                self.inspector
                    .get_view_ddl(connection_id, database, object)
                    .await
            }
            ObjectKind::Procedure => {
                self.inspector
                    .get_routine_ddl(connection_id, database, object, "PROCEDURE")
                    .await
            }
            ObjectKind::Function => {
                self.inspector
                    .get_routine_ddl(connection_id, database, object, "FUNCTION")
                    .await
            }
            ObjectKind::Trigger => {
                self.inspector
                    .get_trigger_ddl(connection_id, database, object)
                    .await
            }
        }
    }

    async fn search_schema(
        &self,
        connection_id: &str,
        database: &str,
        fragment: &str,
        limit: u32,
    ) -> Result<Vec<SchemaMatch>, CoreError> {
        let connection_id = &self.live(connection_id)?;
        self.inspector
            .search_schema(connection_id, database, fragment, limit)
            .await
    }

    async fn explain(
        &self,
        connection_id: &str,
        database: Option<&str>,
        sql: &str,
        analyze: bool,
        format: ExplainFormat,
    ) -> Result<ExplainResponse, CoreError> {
        let connection_id = self.live(connection_id)?;
        mas_core::query::explain_in(
            self.route(),
            &self.connections,
            &self.executor,
            &self.results,
            connection_id,
            sql.to_string(),
            database.map(str::to_string),
            analyze,
            format,
        )
        .await
    }

    async fn history(&self, filter: HistoryFilter) -> Result<Vec<HistoryEntry>, CoreError> {
        self.history.list(&HistoryQuery {
            search: filter.search,
            connection_names: Some(filter.connection_names),
            status: filter.failed_only.then(|| "error".to_string()),
            limit: Some(filter.limit),
            ..Default::default()
        })
    }

    async fn stage_write(
        &self,
        connection_id: &str,
        database: Option<&str>,
        sql: &str,
    ) -> Result<mas_mcp::workspace::StagedWrite, CoreError> {
        let connection_id = self.live(connection_id)?;
        // This session's own connections. A staged write takes its
        // connection, and its row locks, out of the pool until the user
        // answers; on the shared pool that was a slot the editor could not
        // use in the meantime (#731).
        let route = self.route();
        let pool = self.connections.route_pool(&connection_id, &route)?;
        // Registered with the executor while the statement runs, so the agent
        // panel's Stop reaches a long staged write as it does a query (#894).
        let tracker = self.executor.tracker();
        let reach = CancelReach {
            tracker: &tracker,
            connection_id: &connection_id,
            route: &route,
        };
        // The connection's query timeout bounds the statement as it does any
        // query the executor runs (#902).
        let timeout = self.connections.get_query_timeout(&connection_id);
        let staged =
            CoreStagedWrite::begin_in(&pool, database, sql, STAGE_DEADLINE, Some(reach), timeout)
                .await
                .map_err(|e| match e {
                    StageError::Failed(e) => e,
                    other => CoreError::Query(other.to_string()),
                })?;

        let id = uuid::Uuid::new_v4().to_string();
        let rows_affected = staged.rows_affected;
        self.staged
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.clone(), staged);

        // A staged write holds row locks. If nobody answers, it rolls itself
        // back rather than blocking other sessions until the app closes.
        let staged_writes = self.staged.clone();
        let expiring = id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(STAGE_DEADLINE).await;
            let forgotten = staged_writes
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&expiring);
            if let Some(write) = forgotten {
                tracing::warn!("rolling back a staged write nobody answered");
                let _ = write.rollback().await;
            }
        });

        Ok(mas_mcp::workspace::StagedWrite { id, rows_affected })
    }

    async fn commit_write(&self, staged: &str) -> Result<u64, CoreError> {
        let write = self.take_staged(staged)?;
        write.commit().await
    }

    async fn rollback_write(&self, staged: &str) -> Result<(), CoreError> {
        let write = self.take_staged(staged)?;
        write.rollback().await
    }

    async fn run_ddl(
        &self,
        connection_id: &str,
        database: Option<&str>,
        sql: &str,
    ) -> Result<(), CoreError> {
        // Through the same executor as everything else: one set of timeouts,
        // one cancel path, and the statement lands in history where the user
        // can see what their agent did. On this session's own connections,
        // though, so it cannot take the editor's or another agent's (#731).
        let connection_id = self.live(connection_id)?;
        // Nothing of what it returns is wanted, so nothing is read back.
        self.run_held(&connection_id, database, sql, None).await?;
        Ok(())
    }

    async fn run(
        &self,
        connection_id: &str,
        database: Option<&str>,
        sql: &str,
        limit: Option<u32>,
    ) -> Result<QueryResult, CoreError> {
        let connection_id = &self.live(connection_id)?;
        let results = self
            .run_and_read(connection_id, database, sql, limit.map(u64::from))
            .await?;

        // One statement in, so one result out. An empty vector would mean the
        // splitter and the classifier disagreed about what a statement is,
        // which is worth an error rather than an empty table that reads as
        // "no rows".
        results
            .into_iter()
            .next()
            .ok_or_else(|| CoreError::Query("The statement produced no result at all.".to_string()))
    }
}

/// Results in the store that are released when this is dropped.
struct Held {
    store: Arc<ResultStore>,
    handles: Vec<ResultHandle>,
}

impl Drop for Held {
    fn drop(&mut self) {
        let ids: Vec<String> = self.handles.drain(..).map(|h| h.result_id).collect();
        if ids.is_empty() {
            return;
        }
        let store = Arc::clone(&self.store);
        // Off the async runtime when there is one: dropping a large result's
        // table is real work.
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn_blocking(move || store.release(&ids));
            }
            Err(_) => store.release(&ids),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mas_core::models::ConnectionProfile;

    fn workspace() -> (AppWorkspace, Arc<ConnectionStore>) {
        keyring_core::set_default_store(keyring_core::mock::Store::new().unwrap());
        let store = Arc::new(ConnectionStore::in_memory().unwrap());
        let manager = Arc::new(ConnectionManager::new());
        let workspace = AppWorkspace::new(
            manager.clone(),
            store.clone(),
            Arc::new(HistoryStore::in_memory().unwrap()),
            Arc::new(QueryExecutor::new(manager)),
            Arc::new(ResultStore::in_memory(1024 * 1024).unwrap()),
            McpState::default(),
        );
        (workspace, store)
    }

    fn profile(id: &str) -> ConnectionProfile {
        ConnectionProfile {
            id: id.to_string(),
            name: "shop".to_string(),
            read_only: true,
            ..Default::default()
        }
    }

    #[test]
    fn a_saved_connection_has_a_policy_before_it_is_connected() {
        // The grant is the user's standing decision. Making it evaporate until
        // they happen to connect would mean the settings screen and the agent
        // disagreed about what is shared.
        let (workspace, store) = workspace();
        store.save(&profile("p1")).unwrap();

        let facts = workspace.facts("p1").expect("a saved profile has facts");
        assert_eq!(facts.id, "p1", "addressed by profile id, not session id");
        assert!(facts.read_only, "and its read-only flag comes with it");
    }

    #[test]
    fn a_connection_that_was_never_saved_has_none() {
        let (workspace, _) = workspace();
        assert!(workspace.facts("nope").is_none());
    }

    #[tokio::test]
    async fn asking_about_a_disconnected_connection_says_so() {
        // Not "no such connection": the agent has the id because the user
        // shared it, and "not found" would send it hunting for a typo.
        let (workspace, store) = workspace();
        store.save(&profile("p1")).unwrap();

        let error = workspace.databases("p1").await.unwrap_err().to_string();
        assert!(error.contains("not connected"), "{error}");
        assert!(
            error.contains("SQLPilot"),
            "and says who can fix it: {error}"
        );
    }

    #[test]
    fn nothing_is_listed_when_nothing_is_connected() {
        let (workspace, store) = workspace();
        store.save(&profile("p1")).unwrap();
        assert!(workspace.live_connections().is_empty());
    }
}
