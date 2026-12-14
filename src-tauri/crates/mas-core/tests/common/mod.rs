//! Whole results for tests that check what a statement returned.
//!
//! The executor writes every result to the result store and hands back
//! handles (`docs/design/RESULT_STORE.md`). These run a statement the same
//! way, on a store of their own, and read each result back whole, so a test
//! can compare rows without managing handles. Nothing here is a second way
//! of running SQL: it is the store path, read to the end.
//!
//! Each test file that uses it says `mod common;`, and not every file uses
//! every helper.
#![allow(dead_code)]

use mas_core::connection::Route;
use mas_core::models::{QueryResult, ResultHandle};
use mas_core::query::QueryExecutor;
use mas_core::results::ResultStore;
use mas_core::CoreError;
use std::sync::Arc;

/// What a test's store may hold: far more than any test result.
const BUDGET: u64 = 4 * 1024 * 1024 * 1024;

/// Run statements on the store path and read the results back whole.
#[allow(async_fn_in_trait)]
pub trait Collect {
    /// `run_owned`, on the shared pool.
    async fn collect(
        &self,
        connection_id: &str,
        sql: &str,
        database: Option<String>,
        limit: Option<u64>,
        offset: Option<u64>,
    ) -> Result<Vec<QueryResult>, CoreError>;

    /// The same, taking owned arguments as `run_owned` does.
    async fn collect_owned(
        &self,
        connection_id: String,
        sql: String,
        database: Option<String>,
        limit: Option<u64>,
        offset: Option<u64>,
    ) -> Result<Vec<QueryResult>, CoreError>;

    /// `run_in`, on `route`.
    async fn collect_in(
        &self,
        route: Route,
        connection_id: &str,
        sql: &str,
        database: Option<String>,
        limit: Option<u64>,
        offset: Option<u64>,
    ) -> Result<Vec<QueryResult>, CoreError>;

    /// `run_in_session`, on an editor tab's session.
    async fn collect_in_session(
        &self,
        session: &str,
        connection_id: String,
        sql: String,
        database: Option<String>,
        limit: Option<u64>,
        offset: Option<u64>,
    ) -> Result<Vec<QueryResult>, CoreError>;

    /// `run_in` on `route`, for a run expected to fail: its error, and the
    /// results that completed before the failure, read back whole from the
    /// handles the error carries. Panics if the run succeeds.
    async fn collect_failure_in(
        &self,
        route: Route,
        connection_id: &str,
        sql: &str,
        database: Option<String>,
    ) -> (CoreError, Vec<QueryResult>);
}

impl Collect for QueryExecutor {
    async fn collect(
        &self,
        connection_id: &str,
        sql: &str,
        database: Option<String>,
        limit: Option<u64>,
        offset: Option<u64>,
    ) -> Result<Vec<QueryResult>, CoreError> {
        self.collect_in(
            Route::Interactive,
            connection_id,
            sql,
            database,
            limit,
            offset,
        )
        .await
    }

    async fn collect_owned(
        &self,
        connection_id: String,
        sql: String,
        database: Option<String>,
        limit: Option<u64>,
        offset: Option<u64>,
    ) -> Result<Vec<QueryResult>, CoreError> {
        self.collect(&connection_id, &sql, database, limit, offset)
            .await
    }

    async fn collect_in(
        &self,
        route: Route,
        connection_id: &str,
        sql: &str,
        database: Option<String>,
        limit: Option<u64>,
        offset: Option<u64>,
    ) -> Result<Vec<QueryResult>, CoreError> {
        let store = store();
        let ran = self
            .run_in(route, connection_id, sql, database, limit, offset, &store)
            .await;
        read_back(&store, ran)
    }

    async fn collect_in_session(
        &self,
        session: &str,
        connection_id: String,
        sql: String,
        database: Option<String>,
        limit: Option<u64>,
        offset: Option<u64>,
    ) -> Result<Vec<QueryResult>, CoreError> {
        let store = store();
        let ran = self
            .run_in_session(session, connection_id, sql, database, limit, offset, &store)
            .await;
        read_back(&store, ran)
    }

    async fn collect_failure_in(
        &self,
        route: Route,
        connection_id: &str,
        sql: &str,
        database: Option<String>,
    ) -> (CoreError, Vec<QueryResult>) {
        let store = store();
        let err = self
            .run_in(route, connection_id, sql, database, None, None, &store)
            .await
            .expect_err("the run fails");
        let completed = match &err {
            CoreError::AtStatement { completed, .. } => whole(&store, completed),
            _ => Vec::new(),
        };
        (err, completed)
    }
}

fn store() -> Arc<ResultStore> {
    Arc::new(ResultStore::in_memory(BUDGET).expect("a test result store"))
}

/// Every result of a run read back whole and released. A failure is
/// returned as it is; the results that completed before it are released
/// with the store. To read them, use `collect_failure_in`.
fn read_back(
    store: &ResultStore,
    ran: Result<Vec<ResultHandle>, CoreError>,
) -> Result<Vec<QueryResult>, CoreError> {
    ran.map(|handles| whole(store, &handles))
}

fn whole(store: &ResultStore, handles: &[ResultHandle]) -> Vec<QueryResult> {
    let results = handles
        .iter()
        .map(|handle| store.query_result(handle).expect("reads the result back"))
        .collect();
    let ids: Vec<String> = handles.iter().map(|h| h.result_id.clone()).collect();
    store.release(&ids);
    results
}
