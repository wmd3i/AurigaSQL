# Writable test sources (development only)

AurigaSQL's agent is read-only on every connection a user saves. To develop and test
the write path (the "AurigaSQL wants to change data" confirm card, Cancel / Apply change,
and Revert), you can turn on up to two **writable test sources**: one SQLite file and
one Postgres database. They are defined only by environment variables. They never come
from saved connections, and the packaged desktop app ships neither the fixture nor the
variables.

`build_orders.py` builds the fixture these sources expect: an `orders` table with a
primary key and 30 rows (`id, status, amount, shipped_at, note`).

## 1. Build the fixture

SQLite only:

```bash
python tools/write_fixtures/build_orders.py --sqlite /path/to/orders.sqlite
```

SQLite and Postgres. The admin DSN must point at an existing, disposable database. Use
your own database here, not one that automated tests or other people also write to:

```bash
python tools/write_fixtures/build_orders.py --sqlite /path/to/orders.sqlite \
    --pg-admin-dsn postgresql://postgres:<admin-password>@127.0.0.1:5432/orders_test \
    [--writer-password <password>]   # default: writer-pass
```

Re-running drops and recreates `orders`, which restores the original 30 rows. For
Postgres, the script also creates or updates two login roles: `writer`, which owns
`orders` so the write path can create its temporary audit triggers, and `reader`
(`--reader-password`, default `reader-pass`), which may only `SELECT` from `orders`. At
the end it prints the variables to export, including both DSNs (with their passwords).

## 2. Start the backend with the test sources on

| Variable | Meaning |
|---|---|
| `AURIGASQL_ENABLE_TEST_WRITES=true` | Master switch. Without exactly `true`, no test source appears and the agent never gets the write tools. |
| `AURIGASQL_TEST_WRITE_SQLITE=/path/to/orders.sqlite` | Defines the SQLite test source (id `test-write:sqlite`). The file must exist. |
| `AURIGASQL_TEST_WRITE_DUCKDB=/path/to/orders.duckdb` | Defines the DuckDB test source (id `test-write:duckdb`). The file must exist. Writes can't change a primary-key column, and while a write runs the agent's read tools on this file wait for it to finish. Another process that has the file open (a DuckDB CLI, say) makes writes wait up to 30 s and then fail, because DuckDB lets only one process open a file for writing. |
| `AURIGASQL_TEST_WRITE_PG_DSN=<writer DSN>` | Defines the Postgres test source (id `test-write:postgres`). Use the `writer` DSN printed by the builder, not the admin DSN. Only the approved write path and the schema panel use it; the agent's own tools always connect with `default_transaction_read_only=on` and a 60 s statement timeout added, and take one statement at a time. |
| `AURIGASQL_TEST_WRITE_PG_RO_DSN=<reader DSN>` | Optional, recommended. The agent's read tools and the final SQL connect with this DSN (the `reader` role) instead of the writer DSN, so even a bypass of the read-only session setting cannot write. |
| `AURIGASQL_TEST_WRITE_LABEL=<name>` | Optional. Display name of the SQLite source. Default: `<file stem> · test, writable`. |
| `AURIGASQL_TEST_WRITE_MAX_ROWS=<n>` | Optional. Most rows one write may change (a positive integer). Default: `1000`. |

Set either source variable, or both. Example:

```bash
export AURIGASQL_ENABLE_TEST_WRITES=true
export AURIGASQL_TEST_WRITE_SQLITE=/path/to/orders.sqlite
export AURIGASQL_TEST_WRITE_PG_DSN="host=127.0.0.1 port=5432 dbname=orders_test user=writer password=writer-pass"
bash backend/scripts/start_services.sh
```

The sources show up under **Test data (writable)** in the data-source list. Ask for a
change, for example "Set the note of orders 3, 6 and 9 to 'checked'". The agent previews
the change, and nothing is written until you click **Apply**. Applied changes can be
reverted with the ↺ icon in chat, the **Revert** pill (or `R`) on a selected canvas card,
or by asking the agent to revert.

## Notes

- Development only. Do not set these variables on a shared or production machine, and
  never point them at data you care about.
- The SQLite and DuckDB sources use the file in place (it is not copied per chat), so every chat
  and canvas thread sees the same data.
- Writes are limited to one INSERT, UPDATE or DELETE on one table that has a primary key,
  touching at most 1000 rows (`AURIGASQL_TEST_WRITE_MAX_ROWS`). An UPDATE that would not
  change any value is rejected. DDL, multi-statement and multi-table SQL is rejected, a
  write or revert may run for at most 60 seconds, and Temporary Chat never gets the write
  tools.
- A change still waiting for Apply when the backend stops can never be applied: on the
  next start it is marked discarded.
- The record of writes, used for reverts, is kept per source in
  `<AURIGASQL_USER_DATA_DIR>/write_logs/`. After rebuilding the fixture, delete that
  folder (with the backend stopped) so old records don't refer to rows that changed
  under them.
- Backend tests that need Postgres read `AURIGASQL_TEST_PG_ADMIN_DSN`, an admin DSN of a
  disposable database. Those tests drop and recreate `orders` there.
