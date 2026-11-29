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
use mas_core::error::Completed;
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
}

fn store() -> Arc<ResultStore> {
    Arc::new(ResultStore::in_memory(BUDGET).expect("a test result store"))
}

/// Every result of a run read back whole and released. A failure keeps its
/// shape, with what completed before it read back as whole results.
fn read_back(
    store: &ResultStore,
    ran: Result<Vec<ResultHandle>, CoreError>,
) -> Result<Vec<QueryResult>, CoreError> {
    match ran {
        Ok(handles) => Ok(whole(store, &handles)),
        Err(CoreError::AtStatement {
            index,
            source,
            completed,
            transaction,
        }) => {
            let completed = match completed {
                Completed::Handles(handles) => Completed::Results(whole(store, &handles)),
                other => other,
            };
            Err(CoreError::AtStatement {
                index,
                source,
                completed,
                transaction,
            })
        }
        Err(other) => Err(other),
    }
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
