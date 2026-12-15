## v1.7.3 (2026-12-15)

### Fix

- **deps**: bump sqlx to 0.9.1 (#1032)

## v1.7.2 (2026-12-14)

### Fix

- **deps**: clear npm audit vulnerabilities (#1025)

### Refactor

- drop the unused completed_results field (#1030)

## v1.7.1 (2026-11-29)

### Refactor

- run EXPLAIN through the result store (#1010)
- drop the whole-result query path (#1009)
- run every statement through the result store (#1008)

## v1.7.0 (2026-11-28)

### Feat

- keep editor results in the store by default (#1000)

### Fix

- patch the url and cookie advisories (#1002)

### Refactor

- keep every grid result in the store (#1003)

## v1.6.0 (2026-11-20)

### Feat

- keep editor results in the backend, behind a setting (#984)

### Fix

- patch SQLite CVE and add a result store (#972)

### Refactor

- add views and row lookups to the result store (#982)
- read grid rows through a row source (#975)
- let the executor write to the result store (#974)

## v1.5.1 (2026-11-11)

### Fix

- drop stale profile when a tab moves to SQLite (#964)
- rebind orphaned tabs to the run connection (#961)

### Refactor

- share one live connection list (#965)

## v1.5.0 (2026-11-09)

### Feat

- let the standalone exe replace itself when it updates (#955)
- **sqlite**: transaction state per connection (#941)
- mock backend gaps; components go via stores (#918)
- report completed results and transaction state (#916)
- UX review fixes for connections and app shell (#891)
- UX review fixes for schema tree and designer (#888)
- UX review fixes for admin, history and agent panel (#886)

### Fix

- keep queries running if sysinfo cannot read memory (#956)
- reported tx state on failure; bind new tabs (#943)
- SQLite scripts, safe schema reads, row cap (#934)
- hook deps without exhaustive-deps disables (#931)
- SQLite foreign keys, mock version, import deps (#927)
- keep results on timeout; restore and startup bugs (#926)
- grid cell keys, tx switch prompt, CSV import (#922)
- in-flight key, staged write timeout, test seeds (#915)
- **ux**: editor, grid and results review fixes (#908)
- F5 refreshes the schema everywhere, never reloads (#907)
- cancel reaches staged writes; shared test DBs (#900)
- history count on delete, SQLite Design Table, tests (#899)
- build the macOS menu from the action list (#897)
- show hover-only controls on keyboard focus (#896)
- stop the agent's SQL on cancel, and name who asked (#893)
- credential follow-ups from the log redaction (#885)
- credentials, CSP and CI gaps from the docs review (#880)
