//! Integration tests for mas-core against a real MySQL 8 database.
//!
//! Prerequisites:
//!   docker compose -f docker-compose.test.yml up -d mysql-8
//!   # Wait for health check, then seed:
//!   docker exec -i mas-mysql-8 mysql -u root -ptest_root_password < tests/fixtures/sql/seed.sql

mod common;
use chrono::Utc;
use common::Collect;
use mas_core::connection::{self, ConnectionManager, ConnectionStore};
use mas_core::models::{ConnectionProfile, TruncationReason};
use mas_core::query::QueryExecutor;
use mas_core::schema::SchemaInspector;
use std::sync::Arc;

fn setup_keyring() {
    use std::sync::OnceLock;
    static INIT: OnceLock<()> = OnceLock::new();
    INIT.get_or_init(|| {
        let config = db_keystore::DbKeyStoreConfig {
            path: "".into(),
            vfs: Some("memory".into()),
            ..Default::default()
        };
        let store = db_keystore::DbKeyStore::new(config).expect("Failed to init keyring store");
        connection::init_keyring(store);
    });
}

fn test_profile() -> ConnectionProfile {
    ConnectionProfile {
        id: uuid::Uuid::new_v4().to_string(),
        name: "Test MySQL 8".to_string(),
        group: None,
        color: None,
        host: "127.0.0.1".to_string(),
        // MySQL by default; `MAS_TEST_PORT=13308` runs the same tests against
        // MariaDB. Running a suite against both is what found #658.
        port: std::env::var("MAS_TEST_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(13306),
        username: "test_user".to_string(),
        password: "test_password".to_string(),
        default_database: Some("test_db".to_string()),
        ssh_config: None,
        ssl_config: None,
        pool_min: 1,
        pool_max: 5,
        read_only: false,
        connect_timeout_secs: None,
        query_timeout_secs: None,
        charset: None,
        environment: None,
        created_at: Utc::now(),
        updated_at: Utc::now(),
    }
}

fn root_profile() -> ConnectionProfile {
    let mut p = test_profile();
    p.username = "root".to_string();
    p.password = "test_root_password".to_string();
    p
}

// ====== CONNECTION TESTS ======

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_connect_mysql8() {
    let manager = ConnectionManager::new();
    let profile = test_profile();
    let info = manager.connect(&profile).await.unwrap();
    assert!(info.server_version.contains("8."));
    assert!(!info.id.is_empty());
    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_connect_invalid_credentials() {
    let manager = ConnectionManager::new();
    let mut profile = test_profile();
    profile.password = "wrong_password".to_string();
    let result = manager.connect(&profile).await;
    assert!(result.is_err());
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_connect_invalid_host() {
    let manager = ConnectionManager::new();
    let mut profile = test_profile();
    profile.host = "nonexistent.invalid".to_string();
    let result = manager.connect(&profile).await;
    assert!(result.is_err());
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_test_connection_success() {
    let profile = test_profile();
    let result = ConnectionManager::test_connection(&profile).await.unwrap();
    assert!(result.success);
    assert!(result.server_version.is_some());
    assert!(result.latency_ms > 0);
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_test_connection_failure() {
    let mut profile = test_profile();
    profile.password = "wrong".to_string();
    let result = ConnectionManager::test_connection(&profile).await.unwrap();
    assert!(!result.success);
    let msg_lower = result.message.to_lowercase();
    assert!(
        msg_lower.contains("fail")
            || msg_lower.contains("denied")
            || msg_lower.contains("access")
            || msg_lower.contains("error"),
        "Expected failure message, got: {}",
        result.message
    );
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_disconnect_cleanup() {
    let manager = ConnectionManager::new();
    let profile = test_profile();
    let info = manager.connect(&profile).await.unwrap();
    assert_eq!(manager.list_connections().len(), 1);
    manager.disconnect(&info.id).await.unwrap();
    assert_eq!(manager.list_connections().len(), 0);
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_disconnect_nonexistent() {
    let manager = ConnectionManager::new();
    let result = manager.disconnect("nonexistent").await;
    assert!(result.is_err());
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_concurrent_connections() {
    let manager = ConnectionManager::new();
    let profile1 = test_profile();
    let mut profile2 = test_profile();
    profile2.name = "Second connection".to_string();

    let info1 = manager.connect(&profile1).await.unwrap();
    let info2 = manager.connect(&profile2).await.unwrap();
    assert_eq!(manager.list_connections().len(), 2);
    assert_ne!(info1.id, info2.id);

    manager.disconnect(&info1.id).await.unwrap();
    manager.disconnect(&info2.id).await.unwrap();
}

// ====== CONNECTION STORE TESTS ======

#[test]
fn test_connection_store_crud() {
    setup_keyring();
    let dir = tempfile::tempdir().unwrap();
    let store = ConnectionStore::new(&dir.path().join("test.db")).unwrap();

    let profile = test_profile();
    store.save(&profile).unwrap();

    let profiles = store.list().unwrap();
    assert_eq!(profiles.len(), 1);
    assert_eq!(profiles[0].name, "Test MySQL 8");
    assert_eq!(profiles[0].host, "127.0.0.1");
    assert_eq!(profiles[0].port, 13306);

    let fetched = store.get(&profile.id).unwrap();
    assert_eq!(fetched.id, profile.id);

    store.delete(&profile.id).unwrap();
    let profiles = store.list().unwrap();
    assert_eq!(profiles.len(), 0);
}

#[test]
fn test_connection_store_get_nonexistent() {
    setup_keyring();
    let dir = tempfile::tempdir().unwrap();
    let store = ConnectionStore::new(&dir.path().join("test.db")).unwrap();
    let result = store.get("nonexistent");
    assert!(result.is_err());
}

#[test]
fn test_connection_store_update() {
    setup_keyring();
    let dir = tempfile::tempdir().unwrap();
    let store = ConnectionStore::new(&dir.path().join("test.db")).unwrap();

    let mut profile = test_profile();
    store.save(&profile).unwrap();

    profile.name = "Updated Name".to_string();
    profile.port = 3307;
    store.save(&profile).unwrap();

    let profiles = store.list().unwrap();
    assert_eq!(profiles.len(), 1);
    assert_eq!(profiles[0].name, "Updated Name");
    assert_eq!(profiles[0].port, 3307);
}

// ====== QUERY TESTS ======

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_execute_select() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT 1 AS num, 'hello' AS greeting",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].columns.len(), 2);
    assert_eq!(results[0].columns[0].name, "num");
    assert_eq!(results[0].columns[1].name, "greeting");
    assert_eq!(results[0].rows.len(), 1);

    manager.disconnect(&info.id).await.unwrap();
}

// ====== THE ROW LIMIT ======
//
// The setting was applied to anything starting SELECT, SHOW, DESCRIBE or
// EXPLAIN. No SHOW form takes a LIMIT and neither does DESCRIBE, so with the
// limit on — which is the default — those statements came back as ERROR 1064
// (#520).

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn a_row_limit_does_not_break_show_and_describe() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    for sql in [
        "SHOW TABLES",
        "SHOW DATABASES",
        "SHOW CREATE TABLE users",
        "SHOW COLUMNS FROM users",
        "SHOW VARIABLES",
        "DESCRIBE users",
        "DESC users",
    ] {
        let result = executor.collect(&info.id, sql, None, Some(2), None).await;
        assert!(
            result.is_ok(),
            "`{sql}` with a row limit set should run: {:?}",
            result.err()
        );
    }

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn a_row_limit_still_bounds_the_statements_it_should() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    // SELECT, and the two row-returning forms the old prefix check missed —
    // TABLE and VALUES came back unbounded. `TABLE` is MySQL 8.0.19 and
    // later; MariaDB has no such statement, so it is left out there rather
    // than asserted to be bounded.
    let mariadb = manager
        .get_server_version(&info.id)
        .is_some_and(|v| v.to_lowercase().contains("mariadb"));
    let forms: &[&str] = if mariadb {
        &["SELECT * FROM users"]
    } else {
        &["SELECT * FROM users", "TABLE users"]
    };

    for sql in forms {
        let results = executor
            .collect(&info.id, sql, None, Some(2), None)
            .await
            .unwrap();
        assert!(
            results[0].rows.len() <= 2,
            "`{sql}` should have been limited to 2, got {}",
            results[0].rows.len()
        );
    }

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn a_cte_is_bounded_too() {
    // starts_with("SELECT") did not match a WITH, so a CTE-prefixed SELECT
    // ignored the setting entirely.
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "WITH everyone AS (SELECT * FROM users) SELECT * FROM everyone",
            None,
            Some(2),
            None,
        )
        .await
        .unwrap();
    assert!(results[0].rows.len() <= 2, "a CTE should respect the limit");

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn a_limit_the_user_wrote_is_not_overridden() {
    // The setting is a ceiling on what the app volunteers, not an override of
    // what was asked for.
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT * FROM users LIMIT 1",
            None,
            Some(50),
            None,
        )
        .await
        .unwrap();
    assert_eq!(results[0].rows.len(), 1);

    manager.disconnect(&info.id).await.unwrap();
}

// ====== WHAT REWRITING THE STATEMENT COULD NOT DO ======
//
// Each of these was a failure of appending `LIMIT n` to the user's SQL: two
// where the statement stopped parsing, two where the cap silently did not
// apply. Capping the read instead cannot fail any of those ways (#520).

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn a_locking_read_still_runs_under_a_row_limit() {
    // `SELECT ... FOR UPDATE LIMIT 2` is ERROR 1064: the LIMIT has to precede
    // the locking clause, and appending puts it after.
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT * FROM users FOR UPDATE",
            None,
            Some(2),
            None,
        )
        .await
        .expect("a locking read should run");
    assert!(results[0].rows.len() <= 2);

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn a_trailing_comment_no_longer_swallows_the_limit() {
    // The worst of the old failures, because it was silent: the appended
    // LIMIT landed after `--`, so the statement ran unbounded while the
    // toolbar said rows were capped.
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT * FROM users -- everyone",
            None,
            Some(2),
            None,
        )
        .await
        .unwrap();
    assert!(
        results[0].rows.len() <= 2,
        "expected at most 2 rows, got {}",
        results[0].rows.len()
    );
    assert!(results[0].rows_truncated);

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn a_limit_inside_a_subquery_does_not_count_as_the_outer_one() {
    // The old check saw any LIMIT anywhere and concluded the statement was
    // already bounded, so this came back whole.
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT * FROM (SELECT * FROM users LIMIT 4) AS inner_rows",
            None,
            Some(2),
            None,
        )
        .await
        .unwrap();
    assert!(results[0].rows.len() <= 2);

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn show_output_is_bounded_too() {
    // No LIMIT could have done this: SHOW does not take one. The setting now
    // means what it says for every statement, not only the ones whose syntax
    // happens to allow a bound.
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(&info.id, "SHOW VARIABLES", None, Some(3), None)
        .await
        .unwrap();
    assert_eq!(results[0].rows.len(), 3);
    assert!(results[0].rows_truncated);

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn a_result_exactly_the_limit_long_is_not_called_truncated() {
    // Nothing was withheld, so saying otherwise would send the user looking
    // for rows that do not exist.
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(&info.id, "SELECT 1 UNION ALL SELECT 2", None, Some(2), None)
        .await
        .unwrap();
    assert_eq!(results[0].rows.len(), 2);
    assert!(
        !results[0].rows_truncated,
        "exactly at the limit with nothing left over is not truncation"
    );

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn the_statement_reaches_the_server_as_written() {
    // The point of the change: nothing edits the user's SQL. A statement that
    // would not survive having text appended to it runs unchanged.
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    for sql in [
        "SELECT * FROM users LOCK IN SHARE MODE",
        "SELECT COUNT(*) FROM users -- how many",
        "DESCRIBE users",
    ] {
        assert!(
            executor
                .collect(&info.id, sql, None, Some(2), None)
                .await
                .is_ok(),
            "`{sql}` should run untouched"
        );
    }

    manager.disconnect(&info.id).await.unwrap();
}

// ====== FOREIGN KEY INSPECTION ======

async fn foreign_keys_come_back_with_their_actions(profile: ConnectionProfile) {
    // ForeignKeyInfo existed with nothing producing it, so the designer's
    // Foreign Keys tab was empty for every table (#386).
    let manager = Arc::new(ConnectionManager::new());
    let inspector = SchemaInspector::new(manager.clone());
    let info = manager.connect(&profile).await.unwrap();

    let keys = inspector
        .get_foreign_keys(&info.id, "test_db", "order_items")
        .await
        .unwrap();

    assert_eq!(keys.len(), 2, "order_items has two foreign keys");

    let to_orders = keys
        .iter()
        .find(|k| k.referenced_table == "orders")
        .expect("a key referencing orders");
    assert_eq!(to_orders.columns, vec!["order_id".to_string()]);
    assert_eq!(to_orders.referenced_columns, vec!["id".to_string()]);
    assert_eq!(to_orders.on_delete, "CASCADE");

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_foreign_keys_mysql() {
    foreign_keys_come_back_with_their_actions(test_profile()).await;
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_foreign_keys_mariadb() {
    foreign_keys_come_back_with_their_actions(mariadb_profile()).await;
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_composite_foreign_key_keeps_its_column_order() {
    // A composite key spans several rows of KEY_COLUMN_USAGE, and the pairing
    // is positional — the wrong order would build a different constraint.
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let inspector = SchemaInspector::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    executor
        .collect(
            &info.id,
            "DROP TABLE IF EXISTS fk_child, fk_parent;\n\
             CREATE TABLE fk_parent (a INT, b INT, PRIMARY KEY (a, b));\n\
             CREATE TABLE fk_child (\n\
               x INT, y INT,\n\
               CONSTRAINT fk_two FOREIGN KEY (x, y) REFERENCES fk_parent (a, b) ON DELETE SET NULL\n\
             );",
            None,
            None,
            None,
        )
        .await
        .unwrap();

    let keys = inspector
        .get_foreign_keys(&info.id, "test_db", "fk_child")
        .await
        .unwrap();

    assert_eq!(keys.len(), 1, "one constraint, not one per column");
    assert_eq!(keys[0].columns, vec!["x".to_string(), "y".to_string()]);
    assert_eq!(
        keys[0].referenced_columns,
        vec!["a".to_string(), "b".to_string()]
    );
    assert_eq!(keys[0].on_delete, "SET NULL");

    executor
        .collect(&info.id, "DROP TABLE fk_child, fk_parent", None, None, None)
        .await
        .unwrap();
    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_table_without_foreign_keys_reports_none() {
    let manager = Arc::new(ConnectionManager::new());
    let inspector = SchemaInspector::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    assert!(inspector
        .get_foreign_keys(&info.id, "test_db", "users")
        .await
        .unwrap()
        .is_empty());

    manager.disconnect(&info.id).await.unwrap();
}

// ====== DESIGNER ATOMICITY ======
//
// The designer used to emit one ALTER TABLE per change and send them as one
// multi-statement string. A failure partway left the earlier ones applied.
//
// A transaction is not the answer: DDL commits implicitly, so START
// TRANSACTION / ALTER / ROLLBACK leaves the change in place. Putting every
// clause in a single ALTER is what makes it all-or-nothing (#379).

async fn column_names(
    inspector: &SchemaInspector,
    connection_id: &str,
    table: &str,
) -> Vec<String> {
    inspector
        .get_columns(connection_id, "test_db", table)
        .await
        .unwrap()
        .into_iter()
        .map(|c| c.name)
        .collect()
}

async fn a_failed_alter_changes_nothing(profile: ConnectionProfile) {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let inspector = SchemaInspector::new(manager.clone());
    let info = manager.connect(&profile).await.unwrap();

    executor
        .collect(
            &info.id,
            "DROP TABLE IF EXISTS alter_atomicity; CREATE TABLE alter_atomicity (id INT, dup INT)",
            None,
            None,
            None,
        )
        .await
        .unwrap();

    // The second clause collides with an existing column, so the statement
    // cannot succeed. What matters is what the first clause leaves behind.
    let combined =
        "ALTER TABLE `alter_atomicity`\n  ADD COLUMN `ok1` INT,\n  ADD COLUMN `dup` INT;";
    let result = executor.collect(&info.id, combined, None, None, None).await;
    assert!(result.is_err(), "the duplicate column should have failed");

    assert_eq!(
        column_names(&inspector, &info.id, "alter_atomicity").await,
        vec!["id".to_string(), "dup".to_string()],
        "a failed ALTER must leave the table exactly as it was"
    );

    executor
        .collect(&info.id, "DROP TABLE alter_atomicity", None, None, None)
        .await
        .unwrap();
    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_failed_alter_changes_nothing_mysql() {
    a_failed_alter_changes_nothing(test_profile()).await;
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_failed_alter_changes_nothing_mariadb() {
    a_failed_alter_changes_nothing(mariadb_profile()).await;
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_separate_alters_are_what_left_the_table_half_changed() {
    // The behaviour being moved away from, pinned so the reason for the
    // single-statement form does not have to be taken on trust.
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let inspector = SchemaInspector::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    executor
        .collect(
            &info.id,
            "DROP TABLE IF EXISTS alter_partial; CREATE TABLE alter_partial (id INT, dup INT)",
            None,
            None,
            None,
        )
        .await
        .unwrap();

    let separate = "ALTER TABLE `alter_partial` ADD COLUMN `ok1` INT;\n\
         ALTER TABLE `alter_partial` ADD COLUMN `dup` INT;";
    assert!(executor
        .collect(&info.id, separate, None, None, None)
        .await
        .is_err());

    assert_eq!(
        column_names(&inspector, &info.id, "alter_partial").await,
        vec!["id".to_string(), "dup".to_string(), "ok1".to_string()],
        "the first statement lands even though the second fails"
    );

    executor
        .collect(&info.id, "DROP TABLE alter_partial", None, None, None)
        .await
        .unwrap();
    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_ddl_ignores_a_rollback() {
    // Why the issue's proposed transaction wrapper cannot work.
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let inspector = SchemaInspector::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    executor
        .collect(
            &info.id,
            "DROP TABLE IF EXISTS ddl_rollback; CREATE TABLE ddl_rollback (id INT);\n\
             START TRANSACTION;\n\
             ALTER TABLE ddl_rollback ADD COLUMN a INT;\n\
             ROLLBACK;",
            None,
            None,
            None,
        )
        .await
        .unwrap();

    assert_eq!(
        column_names(&inspector, &info.id, "ddl_rollback").await,
        vec!["id".to_string(), "a".to_string()],
        "DDL commits implicitly; the rollback does not undo it"
    );

    executor
        .collect(&info.id, "DROP TABLE ddl_rollback", None, None, None)
        .await
        .unwrap();
    manager.disconnect(&info.id).await.unwrap();
}

// ====== DESIGNER DDL ROUND-TRIP ======
//
// The designer rebuilds a column definition from parsed pieces when the user
// edits any part of a column. It used to rebuild only the type name and
// length, so UNSIGNED, ZEROFILL, CHARACTER SET, COLLATE and ON UPDATE were
// dropped — turning an unsigned column signed, which then rejects the values
// it used to hold, or clamps them where strict mode is off (#377).
//
// The statements here are exactly what the generator now emits; the
// TypeScript side asserts it produces them, and this asserts the server
// accepts them and reports the column back unchanged.

async fn designer_ddl_preserves_column_modifiers(profile: ConnectionProfile) {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&profile).await.unwrap();

    let setup = "DROP TABLE IF EXISTS ddl_roundtrip;\n\
         CREATE TABLE ddl_roundtrip (\n\
           big INT UNSIGNED ZEROFILL NOT NULL,\n\
           s VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,\n\
           ts TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP\n\
         );\n\
         INSERT INTO ddl_roundtrip (big, s) VALUES (4000000000, 'x');";
    executor
        .collect(&info.id, setup, None, None, None)
        .await
        .unwrap();

    // What the designer emits for an edit to each column's comment.
    let altered = "ALTER TABLE `ddl_roundtrip` MODIFY COLUMN `big` INT(10) UNSIGNED ZEROFILL NOT NULL COMMENT 'edited';\n\
         ALTER TABLE `ddl_roundtrip` MODIFY COLUMN `s` VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL COMMENT 'edited';\n\
         ALTER TABLE `ddl_roundtrip` MODIFY COLUMN `ts` TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'edited';";
    executor
        .collect(&info.id, altered, None, None, None)
        .await
        .unwrap();

    let inspector = SchemaInspector::new(manager.clone());
    let cols = inspector
        .get_columns(&info.id, "test_db", "ddl_roundtrip")
        .await
        .unwrap();

    let big = cols.iter().find(|c| c.name == "big").unwrap();
    assert!(
        big.column_type.to_lowercase().contains("unsigned"),
        "UNSIGNED lost: {}",
        big.column_type
    );
    assert!(
        big.column_type.to_lowercase().contains("zerofill"),
        "ZEROFILL lost: {}",
        big.column_type
    );

    let s_col = cols.iter().find(|c| c.name == "s").unwrap();
    assert_eq!(s_col.collation.as_deref(), Some("utf8mb4_bin"));

    let ts = cols.iter().find(|c| c.name == "ts").unwrap();
    assert!(
        ts.extra.to_lowercase().contains("on update"),
        "ON UPDATE lost: {}",
        ts.extra
    );

    // And the value that only fits in an unsigned column is still there.
    let rows = executor
        .collect(&info.id, "SELECT big FROM ddl_roundtrip", None, None, None)
        .await
        .unwrap();
    assert_eq!(rows[0].rows.len(), 1);
    assert!(
        format!("{:?}", rows[0].rows[0][0]).contains("4000000000"),
        "value changed: {:?}",
        rows[0].rows[0][0]
    );

    executor
        .collect(&info.id, "DROP TABLE ddl_roundtrip", None, None, None)
        .await
        .unwrap();
    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_designer_ddl_preserves_column_modifiers_mysql() {
    designer_ddl_preserves_column_modifiers(test_profile()).await;
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_designer_ddl_preserves_column_modifiers_mariadb() {
    designer_ddl_preserves_column_modifiers(mariadb_profile()).await;
}

// ====== CALL / MULTI-RESULT-SET TESTS ======
//
// A CALL does not map one-to-one onto protocol messages. MySQL sends one
// result set per SELECT in the procedure body and then an OK packet closing
// the call, so N+1 completion markers arrive for a single statement. The
// fetch loop assumed one marker per statement and indexed `statements` with
// the running count, which ran off the end and panicked — on any procedure
// that returns rows (#544).

fn mariadb_profile() -> ConnectionProfile {
    ConnectionProfile {
        name: "Test MariaDB 11".to_string(),
        port: 13308,
        ..test_profile()
    }
}

async fn call_returns_the_procedures_rows(profile: ConnectionProfile) {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&profile).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "CALL `test_db`.`proc_one_result_set`()",
            None,
            None,
            None,
        )
        .await
        .unwrap();

    // One set, carrying the procedure's rows. Before the fix this panicked;
    // had it not, CALL is absent from the row-returning verb list, so the
    // rows would have been dropped and reported as a count.
    assert_eq!(results.len(), 1, "one CALL, one result set");
    assert_eq!(results[0].columns.len(), 1);
    assert_eq!(results[0].columns[0].name, "a");
    assert_eq!(results[0].rows.len(), 1);

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_call_with_one_result_set_mysql() {
    call_returns_the_procedures_rows(test_profile()).await;
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_call_with_one_result_set_mariadb() {
    call_returns_the_procedures_rows(mariadb_profile()).await;
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_call_with_no_result_set_still_reports_a_count() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "CALL `test_db`.`proc_no_result_set`()",
            None,
            None,
            None,
        )
        .await
        .unwrap();

    assert_eq!(results.len(), 1);
    assert!(results[0].columns.is_empty(), "no rows to describe");

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_procedure_batch_attributes_every_set_to_its_statement() {
    // The shape the routine viewer sends: initialise the OUT parameter, call,
    // then read it back.
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SET @p_out = NULL;\nCALL `test_db`.`proc_two_result_sets`(@p_out);\nSELECT @p_out AS `p_out`;",
            None,
            None,
            None,
        )
        .await
        .unwrap();

    let shape: Vec<(usize, Vec<String>)> = results
        .iter()
        .map(|r| {
            (
                r.statement_index,
                r.columns.iter().map(|c| c.name.clone()).collect(),
            )
        })
        .collect();

    // Both of the procedure's result sets belong to the CALL, which is
    // statement 1 — not to whatever follows it. The OK packet that closes the
    // call is a marker, not a fourth statement, so it produces nothing.
    assert_eq!(
        shape,
        vec![
            (0, vec![]),
            (1, vec!["greeting".to_string()]),
            (1, vec!["s".to_string()]),
            (2, vec!["p_out".to_string()]),
        ]
    );

    // And the OUT parameter really did come back.
    let out = &results[3].rows[0][0];
    assert!(format!("{:?}", out).contains("42"), "got {:?}", out);

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_select_matching_nothing_is_still_a_result_set() {
    // Guards the other half of the change: "did rows arrive" now helps decide
    // whether a completion marker is a result set, and a SELECT that matched
    // nothing must not become a rows-affected report because of it.
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT 1 AS n FROM (SELECT 1) t WHERE 1 = 0",
            None,
            None,
            None,
        )
        .await
        .unwrap();

    assert_eq!(results.len(), 1);
    assert_eq!(results[0].rows.len(), 0);

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_plain_batch_keeps_one_statement_index_each() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(&info.id, "SELECT 1 AS a; SELECT 2 AS b", None, None, None)
        .await
        .unwrap();

    assert_eq!(results.len(), 2);
    assert_eq!(results[0].statement_index, 0);
    assert_eq!(results[1].statement_index, 1);

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_row_limit_is_reported_as_the_reason() {
    // The banner tells the user what to do about a short result set, so the
    // reason has to survive the round trip and not just the boolean (#413).
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3",
            None,
            Some(2),
            None,
        )
        .await
        .unwrap();

    assert_eq!(results[0].rows.len(), 2);
    assert!(results[0].rows_truncated);
    assert_eq!(
        results[0].truncation_reason,
        Some(TruncationReason::RowLimit)
    );

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_result_within_the_limit_has_no_truncation_reason() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT 1 AS n UNION ALL SELECT 2",
            None,
            Some(10),
            None,
        )
        .await
        .unwrap();

    assert_eq!(results[0].rows.len(), 2);
    assert!(!results[0].rows_truncated);
    assert_eq!(results[0].truncation_reason, None);

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_execute_select_from_table() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT id, username, email FROM users ORDER BY id",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(results.len(), 1);
    assert!(
        results[0].rows.len() >= 5,
        "Expected at least 5 users, got {}",
        results[0].rows.len()
    );
    assert_eq!(results[0].columns.len(), 3);

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_execute_insert_update_delete() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&root_profile()).await.unwrap();

    // Insert
    let results = executor
        .collect(
            &info.id,
            "INSERT INTO categories (name, description) VALUES ('Test Category', 'For testing')",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].rows_affected, 1);

    // Update
    let results = executor
        .collect(
            &info.id,
            "UPDATE categories SET description = 'Updated' WHERE name = 'Test Category'",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(results[0].rows_affected, 1);

    // Delete
    let results = executor
        .collect(
            &info.id,
            "DELETE FROM categories WHERE name = 'Test Category'",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(results[0].rows_affected, 1);

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_execute_multi_statement() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(&info.id, "SELECT 1; SELECT 2; SELECT 3", None, None, None)
        .await
        .unwrap();
    assert_eq!(
        results.len(),
        3,
        "Expected 3 result sets for 3 statements, got {}",
        results.len()
    );

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_execute_show_commands() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(&info.id, "SHOW DATABASES", None, None, None)
        .await
        .unwrap();
    assert_eq!(results.len(), 1);
    assert!(!results[0].rows.is_empty());

    let results = executor
        .collect(&info.id, "SHOW TABLES", None, None, None)
        .await
        .unwrap();
    assert_eq!(results.len(), 1);
    assert!(!results[0].rows.is_empty());

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_execute_with_error() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let result = executor
        .collect(
            &info.id,
            "SELECT * FROM nonexistent_table",
            None,
            None,
            None,
        )
        .await;
    assert!(result.is_err());

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_execute_ddl() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&root_profile()).await.unwrap();

    // Create table
    let _ = executor
        .collect(&info.id, "DROP TABLE IF EXISTS test_temp", None, None, None)
        .await;
    let results = executor
        .collect(
            &info.id,
            "CREATE TABLE test_temp (id INT PRIMARY KEY, name VARCHAR(50))",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(results.len(), 1);

    // Insert and select
    executor
        .collect(
            &info.id,
            "INSERT INTO test_temp VALUES (1, 'test')",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    let results = executor
        .collect(&info.id, "SELECT * FROM test_temp", None, None, None)
        .await
        .unwrap();
    assert_eq!(results[0].rows.len(), 1);

    // Clean up
    executor
        .collect(&info.id, "DROP TABLE test_temp", None, None, None)
        .await
        .unwrap();

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_null_handling() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT NULL AS null_val, 'not null' AS str_val",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(results[0].rows.len(), 1);
    // First value should be null
    let null_val = &results[0].rows[0][0];
    match null_val {
        mas_core::models::SqlValue::Null => {}
        _ => panic!("Expected Null, got {:?}", null_val),
    }

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_data_types() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT * FROM data_types_test WHERE id = 1",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(results[0].rows.len(), 1);
    assert!(
        results[0].columns.len() > 20,
        "Expected many columns, got {}",
        results[0].columns.len()
    );

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_unicode_data() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT id, content_utf8, content_emoji FROM unicode_test",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert!(
        results[0].rows.len() >= 6,
        "Expected at least 6 unicode rows, got {}",
        results[0].rows.len()
    );

    // Check that unicode content is preserved
    let has_japanese = results[0].rows.iter().any(|row| {
        row.iter().any(|v| match v {
            mas_core::models::SqlValue::String(s) => s.contains("日本語"),
            mas_core::models::SqlValue::Bytes(b) => String::from_utf8_lossy(b).contains("日本語"),
            _ => false,
        })
    });
    assert!(has_japanese, "Japanese unicode data should be preserved");

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_json_data() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT metadata FROM products WHERE metadata IS NOT NULL LIMIT 1",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert!(!results[0].rows.is_empty());

    // Text on both servers. MariaDB has no JSON type of its own — a JSON
    // column is LONGTEXT with a check constraint, and its wire metadata says
    // BLOB — so every JSON value there used to arrive as a byte array and
    // render as hex.
    let val = &results[0].rows[0][0];
    match val {
        mas_core::models::SqlValue::String(s) => {
            assert!(
                s.contains('{'),
                "JSON should come back as its text, got: {s}"
            );
        }
        other => panic!("expected text for a JSON column, got {other:?}"),
    }

    manager.disconnect(&info.id).await.unwrap();
}

// ====== SCHEMA TESTS ======

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_list_databases() {
    let manager = Arc::new(ConnectionManager::new());
    let inspector = SchemaInspector::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let dbs = inspector.get_databases(&info.id).await.unwrap();
    let db_names: Vec<&str> = dbs.iter().map(|d| d.name.as_str()).collect();
    assert!(
        db_names.contains(&"test_db"),
        "Should contain test_db, got: {:?}",
        db_names
    );
    assert!(
        db_names.contains(&"test_db_empty"),
        "Should contain test_db_empty, got: {:?}",
        db_names
    );

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_list_tables() {
    let manager = Arc::new(ConnectionManager::new());
    let inspector = SchemaInspector::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let tables = inspector.get_tables(&info.id, "test_db").await.unwrap();
    let table_names: Vec<&str> = tables.iter().map(|t| t.name.as_str()).collect();
    assert!(
        table_names.contains(&"users"),
        "Should contain users table, got: {:?}",
        table_names
    );
    assert!(
        table_names.contains(&"orders"),
        "Should contain orders table, got: {:?}",
        table_names
    );
    assert!(
        table_names.contains(&"products"),
        "Should contain products table, got: {:?}",
        table_names
    );
    assert!(
        table_names.contains(&"categories"),
        "Should contain categories table, got: {:?}",
        table_names
    );

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_list_views() {
    let manager = Arc::new(ConnectionManager::new());
    let inspector = SchemaInspector::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let tables = inspector.get_tables(&info.id, "test_db").await.unwrap();
    let views: Vec<&str> = tables
        .iter()
        .filter(|t| t.table_type == "VIEW")
        .map(|t| t.name.as_str())
        .collect();
    assert!(
        views.contains(&"active_users"),
        "Should contain active_users view, got: {:?}",
        views
    );
    assert!(
        views.contains(&"order_summary"),
        "Should contain order_summary view, got: {:?}",
        views
    );

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_list_columns() {
    let manager = Arc::new(ConnectionManager::new());
    let inspector = SchemaInspector::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let columns = inspector
        .get_columns(&info.id, "test_db", "users")
        .await
        .unwrap();
    assert!(
        columns.len() >= 10,
        "Expected at least 10 columns, got {}",
        columns.len()
    );

    let id_col = columns
        .iter()
        .find(|c| c.name == "id")
        .expect("Should have id column");
    assert!(id_col.is_primary_key, "id should be primary key");
    assert_eq!(id_col.data_type, "bigint");

    let email_col = columns
        .iter()
        .find(|c| c.name == "email")
        .expect("Should have email column");
    assert!(!email_col.nullable, "email should not be nullable");

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_list_indexes() {
    let manager = Arc::new(ConnectionManager::new());
    let inspector = SchemaInspector::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let indexes = inspector
        .get_indexes(&info.id, "test_db", "users")
        .await
        .unwrap();
    assert!(!indexes.is_empty(), "Should have at least one index");

    let pk = indexes
        .iter()
        .find(|i| i.name == "PRIMARY")
        .expect("Should have PRIMARY index");
    assert!(pk.is_unique);
    assert!(pk.columns.contains(&"id".to_string()));

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_get_table_ddl() {
    let manager = Arc::new(ConnectionManager::new());
    let inspector = SchemaInspector::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let ddl = inspector
        .get_table_ddl(&info.id, "test_db", "users")
        .await
        .unwrap();
    assert!(
        ddl.contains("CREATE TABLE"),
        "DDL should contain CREATE TABLE, got: {}",
        &ddl[..100.min(ddl.len())]
    );
    assert!(ddl.contains("username"), "DDL should contain username");
    assert!(ddl.contains("email"), "DDL should contain email");

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_schema_empty_database() {
    let manager = Arc::new(ConnectionManager::new());
    let inspector = SchemaInspector::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let tables = inspector
        .get_tables(&info.id, "test_db_empty")
        .await
        .unwrap();
    assert_eq!(tables.len(), 0, "Empty database should have no tables");

    manager.disconnect(&info.id).await.unwrap();
}

// ====== EXPORT TESTS ======

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_export_csv() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT id, username, email FROM users LIMIT 3",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    let csv = mas_export::export_csv(&results[0]);

    assert!(
        csv.starts_with("id,username,email\n"),
        "CSV should start with header, got: {}",
        &csv[..50.min(csv.len())]
    );
    let lines: Vec<&str> = csv.trim().lines().collect();
    assert_eq!(
        lines.len(),
        4,
        "Expected header + 3 data rows, got {} lines",
        lines.len()
    );

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_export_json() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT id, username FROM users LIMIT 2",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    let json = mas_export::export_json(&results[0]);

    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert!(parsed.is_array());
    assert_eq!(parsed.as_array().unwrap().len(), 2);

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_export_sql_insert() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT id, username FROM users LIMIT 1",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    let sql = mas_export::export_sql_insert(&results[0], "users");

    assert!(
        sql.contains("INSERT INTO `users`"),
        "SQL should contain INSERT INTO `users`, got: {}",
        sql
    );
    assert!(sql.contains("`id`"), "SQL should contain `id` column");
    assert!(
        sql.contains("`username`"),
        "SQL should contain `username` column"
    );

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_export_markdown() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(
            &info.id,
            "SELECT id, username FROM users LIMIT 2",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    let md = mas_export::export_markdown(&results[0]);

    assert!(
        md.contains("| id | username |"),
        "Markdown should contain header, got: {}",
        md
    );
    assert!(
        md.contains("| --- | --- |"),
        "Markdown should contain separator"
    );

    manager.disconnect(&info.id).await.unwrap();
}

// ====== ADMIN TESTS ======

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_get_process_list() {
    let manager = Arc::new(ConnectionManager::new());
    let admin = mas_admin::AdminService::new(manager.clone());
    let info = manager.connect(&root_profile()).await.unwrap();

    let processes = admin.get_process_list(&info.id).await.unwrap();
    assert!(!processes.is_empty(), "Should have at least one process");
    assert!(
        processes.iter().any(|p| p.user.contains("root")),
        "Should see root user process"
    );

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn test_get_server_variables() {
    let manager = Arc::new(ConnectionManager::new());
    let admin = mas_admin::AdminService::new(manager.clone());
    let info = manager.connect(&root_profile()).await.unwrap();

    let vars = admin.get_server_variables(&info.id).await.unwrap();
    assert!(!vars.is_empty(), "Should have server variables");
    assert!(
        vars.iter().any(|v| v.name == "version"),
        "Should have version variable"
    );

    manager.disconnect(&info.id).await.unwrap();
}

// ── SSH credential persistence (issue #505) ──────────────────────────────
//
// SSHConfig marks password and passphrase #[serde(skip_serializing)] so they
// never cross the IPC boundary. The same attribute also kept them out of the
// JSON blob the store persists, and nothing put them in the keyring, so they
// were silently dropped on save. These pin the round-trip.

fn ssh_profile() -> ConnectionProfile {
    let mut p = test_profile();
    p.ssh_config = Some(mas_core::models::SSHConfig {
        host: "bastion.example.com".to_string(),
        port: 22,
        username: "tunnel".to_string(),
        password: Some("ssh_secret".to_string()),
        private_key_path: None,
        passphrase: Some("key_passphrase".to_string()),
    });
    p
}

#[test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
fn ssh_credentials_survive_a_save_load_round_trip() {
    setup_keyring();
    let dir = tempfile::tempdir().unwrap();
    let store = ConnectionStore::new(&dir.path().join("ssh.db")).unwrap();

    let profile = ssh_profile();
    store.save(&profile).unwrap();

    let loaded = store.get(&profile.id).unwrap();
    let ssh = loaded.ssh_config.expect("ssh config should round-trip");
    assert_eq!(ssh.password.as_deref(), Some("ssh_secret"));
    assert_eq!(ssh.passphrase.as_deref(), Some("key_passphrase"));
    // non-secret fields still come from the JSON column
    assert_eq!(ssh.host, "bastion.example.com");
    assert_eq!(ssh.username, "tunnel");
}

#[test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
fn ssh_credentials_are_not_written_to_the_database_file() {
    setup_keyring();
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("ssh_plaintext.db");
    let store = ConnectionStore::new(&db_path).unwrap();

    store.save(&ssh_profile()).unwrap();
    drop(store);

    // They belong in the keyring, not in the SQLite file.
    let raw = std::fs::read(&db_path).unwrap();
    let haystack = String::from_utf8_lossy(&raw);
    assert!(
        !haystack.contains("ssh_secret"),
        "ssh password found in the database file"
    );
    assert!(
        !haystack.contains("key_passphrase"),
        "ssh passphrase found in the database file"
    );
}

#[test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
fn clearing_an_ssh_credential_removes_it() {
    setup_keyring();
    let dir = tempfile::tempdir().unwrap();
    let store = ConnectionStore::new(&dir.path().join("ssh_clear.db")).unwrap();

    let mut profile = ssh_profile();
    store.save(&profile).unwrap();

    // An explicitly empty credential means clear, as opposed to an absent one
    // which save_connection_profile treats as "keep the stored value".
    profile.ssh_config.as_mut().unwrap().password = Some(String::new());
    store.save(&profile).unwrap();

    let loaded = store.get(&profile.id).unwrap();
    let ssh = loaded.ssh_config.unwrap();
    assert_eq!(ssh.password, None);
    assert_eq!(ssh.passphrase.as_deref(), Some("key_passphrase"));
}

#[test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
fn deleting_a_profile_removes_its_ssh_credentials() {
    setup_keyring();
    let dir = tempfile::tempdir().unwrap();
    let store = ConnectionStore::new(&dir.path().join("ssh_delete.db")).unwrap();

    let profile = ssh_profile();
    store.save(&profile).unwrap();
    store.delete(&profile.id).unwrap();

    // Re-saving under the same id must not inherit the deleted secrets.
    let mut revived = profile.clone();
    revived.ssh_config.as_mut().unwrap().password = None;
    revived.ssh_config.as_mut().unwrap().passphrase = None;
    store.save(&revived).unwrap();

    let loaded = store.get(&revived.id).unwrap();
    let ssh = loaded.ssh_config.unwrap();
    assert_eq!(ssh.password, None, "deleted ssh password came back");
    assert_eq!(ssh.passphrase, None, "deleted ssh passphrase came back");
}

/// A profile that has never been saved is not the same thing as a keyring that
/// will not answer.
///
/// `save_connection_profile` fills in credentials the frontend did not send by
/// reading the stored profile. It used `if let Ok(..)`, which treated a locked
/// or unavailable keyring exactly like "no password stored", left the field
/// empty, and let the save delete the credential while reporting success
/// (#274). `get_existing` makes the two outcomes different types so the call
/// site has to choose.
#[test]
fn get_existing_reports_a_missing_profile_as_none() {
    setup_keyring();
    let dir = tempfile::tempdir().unwrap();
    let store = ConnectionStore::new(&dir.path().join("test.db")).unwrap();

    assert!(
        store.get_existing("never-saved").unwrap().is_none(),
        "a profile that does not exist is None, not an error"
    );
}

#[test]
fn get_existing_returns_a_saved_profile_with_its_password() {
    setup_keyring();
    let dir = tempfile::tempdir().unwrap();
    let store = ConnectionStore::new(&dir.path().join("test.db")).unwrap();

    let mut profile = test_profile();
    profile.password = "s3cret".to_string();
    store.save(&profile).unwrap();

    let found = store
        .get_existing(&profile.id)
        .unwrap()
        .expect("a saved profile is Some");
    assert_eq!(found.password, "s3cret");
}

/// Saving with the password left empty must not wipe the stored one.
#[test]
fn an_edit_that_omits_the_password_keeps_the_stored_one() {
    setup_keyring();
    let dir = tempfile::tempdir().unwrap();
    let store = ConnectionStore::new(&dir.path().join("test.db")).unwrap();

    let mut profile = test_profile();
    profile.password = "s3cret".to_string();
    store.save(&profile).unwrap();

    // What the command layer does: read the stored profile, fill the blank.
    let mut edit = profile.clone();
    edit.name = "renamed".to_string();
    edit.password = String::new();
    if edit.password.is_empty() {
        if let Some(stored) = store.get_existing(&edit.id).unwrap() {
            edit.password = stored.password;
        }
    }
    store.save(&edit).unwrap();

    let after = store.get(&profile.id).unwrap();
    assert_eq!(after.name, "renamed");
    assert_eq!(
        after.password, "s3cret",
        "the stored password must survive an edit that did not touch it"
    );
}

// ====== STRUCTURED QUERY ERRORS ======
//
// The executor used to flatten a failure to `CoreError::Query(e.to_string())`,
// which threw away the driver's error number and SQLSTATE before anything
// could read them. The history panel could then only say that a query failed,
// not which failure it was (#324).

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn a_failed_query_keeps_the_driver_error_number() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let err = executor
        .collect(
            &info.id,
            "SELECT * FROM definitely_not_a_table",
            None,
            None,
            None,
        )
        .await
        .unwrap_err();

    let reported = mas_core::QueryError::from_core(&err);
    assert_eq!(reported.code, Some(1146), "unknown table");
    assert_eq!(reported.sql_state.as_deref(), Some("42S02"));
    assert!(
        reported.message.contains("definitely_not_a_table"),
        "the message should name the table: {}",
        reported.message
    );

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn a_syntax_error_is_distinguishable_from_a_missing_table() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let err = executor
        .collect(&info.id, "SELECT FROM WHERE", None, None, None)
        .await
        .unwrap_err();

    let reported = mas_core::QueryError::from_core(&err);
    assert_eq!(reported.code, Some(1064), "parse error");
    assert_eq!(reported.sql_state.as_deref(), Some("42000"));

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn a_multi_statement_run_says_which_statement_failed() {
    // One entry for a whole batch meant a script whose third statement failed
    // showed as one opaque failure (#329).
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let err = executor
        .collect(
            &info.id,
            "SELECT 1; SELECT 2; SELECT * FROM definitely_not_a_table",
            None,
            None,
            None,
        )
        .await
        .unwrap_err();

    let reported = mas_core::QueryError::from_core(&err);
    assert_eq!(reported.statement_index, Some(2), "the third statement");
    assert_eq!(reported.code, Some(1146));

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn a_failed_script_returns_what_ran_before_the_failure() {
    // The error was all a failed script returned, so the results of the
    // statements before it were lost (#845).
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let err = executor
        .collect(
            &info.id,
            "SELECT 'first' AS label; SELECT * FROM definitely_not_a_table; SELECT 'never'",
            None,
            None,
            None,
        )
        .await
        .unwrap_err();

    let reported = mas_core::QueryError::from_core(&err);
    assert_eq!(reported.statement_index, Some(1), "the second statement");
    assert_eq!(reported.code, Some(1146));
    let completed = reported
        .completed_results
        .clone()
        .expect("the first statement's result is kept");
    assert_eq!(completed.len(), 1, "only the statement before the failure");
    assert_eq!(completed[0].statement_index, 0);
    assert_eq!(completed[0].columns[0].name, "label");
    assert_eq!(
        completed[0].rows,
        vec![vec![mas_core::models::SqlValue::String("first".into())]]
    );

    let json = serde_json::to_value(&reported).unwrap();
    assert_eq!(
        json["completedResults"][0]["sql"],
        "SELECT 'first' AS label"
    );

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn a_script_failing_at_its_first_statement_returns_no_results() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let err = executor
        .collect(
            &info.id,
            "SELECT * FROM definitely_not_a_table; SELECT 1",
            None,
            None,
            None,
        )
        .await
        .unwrap_err();

    let reported = mas_core::QueryError::from_core(&err);
    assert_eq!(reported.statement_index, Some(0));
    assert!(reported.completed_results.is_none());

    manager.disconnect(&info.id).await.unwrap();
}

#[tokio::test]
#[ignore = "needs a live MySQL/MariaDB server: just test-integration"]
async fn each_result_carries_the_statement_it_came_from() {
    let manager = Arc::new(ConnectionManager::new());
    let executor = QueryExecutor::new(manager.clone());
    let info = manager.connect(&test_profile()).await.unwrap();

    let results = executor
        .collect(&info.id, "SELECT 1 AS a; SELECT 2 AS b", None, None, None)
        .await
        .unwrap();

    assert_eq!(results.len(), 2);
    assert!(
        results[0].sql.contains("SELECT 1"),
        "got {}",
        results[0].sql
    );
    assert!(
        results[1].sql.contains("SELECT 2"),
        "got {}",
        results[1].sql
    );

    manager.disconnect(&info.id).await.unwrap();
}
