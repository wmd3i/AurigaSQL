"""Run with PYTHONPATH=backend:src python -m unittest discover -s backend/tests.

Ported from FangzhiLi/dbAgent@57b5da8 (tests/test_readonly_row_limit.py).
"""
from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from dbagent.agents import dbtools


def _make_sqlite(path: Path, rows: int, text_len: int = 5, text_cols: int = 1) -> None:
    conn = sqlite3.connect(path)
    cols = ", ".join(f"t{i} TEXT" for i in range(text_cols))
    conn.execute(f"CREATE TABLE items (id INTEGER, {cols})")
    placeholders = ", ".join("?" for _ in range(text_cols + 1))
    conn.executemany(
        f"INSERT INTO items VALUES ({placeholders})",
        [(i, *("x" * text_len for _ in range(text_cols))) for i in range(rows)],
    )
    conn.commit()
    conn.close()


class SqliteReadonlyLimitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "db.sqlite"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def run_query(self, sql: str) -> dict:
        return json.loads(dbtools.run_sqlite_readonly(str(self.db), sql))

    def test_small_result_is_complete(self) -> None:
        _make_sqlite(self.db, rows=3)
        payload = self.run_query("SELECT id, t0 FROM items ORDER BY id")
        self.assertEqual(payload["columns"], ["id", "t0"])
        self.assertEqual(payload["rows"], [[0, "xxxxx"], [1, "xxxxx"], [2, "xxxxx"]])
        self.assertEqual(payload["row_count"], 3)
        self.assertFalse(payload["truncated"])
        self.assertNotIn("note", payload)

    def test_rows_beyond_limit_are_cut_but_counted(self) -> None:
        _make_sqlite(self.db, rows=250)
        payload = self.run_query("SELECT id FROM items ORDER BY id")
        self.assertEqual(len(payload["rows"]), dbtools.READONLY_ROW_LIMIT)
        self.assertEqual(payload["rows"][0], [0])
        self.assertEqual(payload["returned_rows"], dbtools.READONLY_ROW_LIMIT)
        self.assertEqual(payload["row_count"], 250)
        self.assertTrue(payload["truncated"])
        self.assertIn("250", payload["note"])

    def test_long_cells_are_shortened(self) -> None:
        _make_sqlite(self.db, rows=1, text_len=1000)
        payload = self.run_query("SELECT t0 FROM items")
        cell = payload["rows"][0][0]
        self.assertTrue(cell.endswith("...[truncated]"))
        self.assertEqual(len(cell), dbtools.READONLY_CELL_CHARS + len("...[truncated]"))

    def test_total_output_is_capped(self) -> None:
        _make_sqlite(self.db, rows=100, text_len=200, text_cols=5)
        output = dbtools.run_sqlite_readonly(str(self.db), "SELECT * FROM items")
        payload = json.loads(output)
        self.assertLessEqual(len(output), dbtools.READONLY_OUTPUT_CHARS)
        self.assertLess(payload["returned_rows"], 100)
        self.assertEqual(len(payload["rows"]), payload["returned_rows"])
        self.assertEqual(payload["row_count"], 100)
        self.assertTrue(payload["truncated"])

    def test_errors_are_unchanged(self) -> None:
        _make_sqlite(self.db, rows=1)
        self.assertTrue(dbtools.run_sqlite_readonly(str(self.db), "SELECT nope FROM items").startswith("Error executing SQL"))


class _FakeCursor:
    def __init__(self, columns: list[str], rows: list[tuple]) -> None:
        self.description = [(name,) for name in columns]
        self._rows = rows
        self.rowcount = -1

    def __enter__(self):
        return self

    def __exit__(self, *exc) -> None:
        return None

    def execute(self, query: str) -> None:
        if not query.startswith("SET LOCAL"):
            self.rowcount = len(self._rows)

    def fetchmany(self, size: int) -> list[tuple]:
        return self._rows[:size]

    def fetchall(self) -> list[tuple]:
        return list(self._rows)


class _FakeConn:
    def __init__(self, cursor: _FakeCursor) -> None:
        self._cursor = cursor

    def __enter__(self):
        return self

    def __exit__(self, *exc) -> None:
        return None

    def cursor(self) -> _FakeCursor:
        return self._cursor


class PostgresReadonlyLimitTests(unittest.TestCase):
    def run_query(self, columns: list[str], rows: list[tuple]) -> dict:
        conn = _FakeConn(_FakeCursor(columns, rows))
        with mock.patch.object(dbtools, "connect_postgres", return_value=conn):
            return json.loads(dbtools.run_postgres_readonly("SELECT * FROM t"))

    def test_rows_beyond_limit_are_cut_but_counted(self) -> None:
        payload = self.run_query(["id", "name"], [(i, f"n{i}") for i in range(1000)])
        self.assertEqual(payload["dialect"], "postgres")
        self.assertEqual(payload["columns"], ["id", "name"])
        self.assertEqual(len(payload["rows"]), dbtools.READONLY_ROW_LIMIT)
        self.assertEqual(payload["rows"][1], [1, "n1"])
        self.assertEqual(payload["row_count"], 1000)
        self.assertTrue(payload["truncated"])

    def test_json_values_stay_json(self) -> None:
        payload = self.run_query(["meta"], [({"gps_strength": 3, "ok": True, "x": None},)])
        self.assertEqual(json.loads(payload["rows"][0][0]), {"gps_strength": 3, "ok": True, "x": None})

    def test_one_huge_aggregated_cell_is_shortened(self) -> None:
        payload = self.run_query(["agg"], [(json.dumps([{"k": i} for i in range(20000)]),)])
        self.assertEqual(payload["row_count"], 1)
        self.assertFalse(payload["truncated"])
        self.assertTrue(payload["rows"][0][0].endswith("...[truncated]"))


# AurigaSQL additions: the same cap on the DuckDB and MySQL query tools.


class DuckdbReadonlyLimitTests(unittest.TestCase):
    def setUp(self) -> None:
        if dbtools.duckdb is None:
            self.skipTest("duckdb is not installed")
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "db.duckdb"
        conn = dbtools.duckdb.connect(str(self.db))
        conn.execute("CREATE TABLE items AS SELECT range AS id, 'x' AS t0 FROM range(2500)")
        conn.close()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_rows_beyond_limit_are_cut_but_counted(self) -> None:
        payload = json.loads(dbtools.run_duckdb_readonly(str(self.db), "SELECT id, t0 FROM items ORDER BY id"))
        self.assertEqual(payload["dialect"], "duckdb")
        self.assertEqual(payload["columns"], ["id", "t0"])
        self.assertEqual(len(payload["rows"]), dbtools.READONLY_ROW_LIMIT)
        self.assertEqual(payload["rows"][1], [1, "x"])
        self.assertEqual(payload["row_count"], 2500)
        self.assertTrue(payload["truncated"])

    def test_small_result_is_complete(self) -> None:
        payload = json.loads(dbtools.run_duckdb_readonly(str(self.db), "SELECT count(*) AS n FROM items"))
        self.assertEqual(payload["rows"], [[2500]])
        self.assertEqual(payload["row_count"], 1)
        self.assertFalse(payload["truncated"])


class _FakeMysqlCursor(_FakeCursor):
    def execute(self, query: str) -> None:
        if not query.startswith(("SET ", "START TRANSACTION")):
            self.rowcount = len(self._rows)


class _FakeMysqlConn(_FakeConn):
    def rollback(self) -> None:
        return None

    def close(self) -> None:
        return None


class MysqlReadonlyLimitTests(unittest.TestCase):
    def run_query(self, columns: list[str], rows: list[tuple]) -> dict:
        conn = _FakeMysqlConn(_FakeMysqlCursor(columns, rows))
        with mock.patch.object(dbtools, "connect_mysql", return_value=conn):
            return json.loads(dbtools.run_mysql_readonly("SELECT * FROM t"))

    def test_rows_beyond_limit_are_cut_but_counted(self) -> None:
        payload = self.run_query(["id", "name"], [(i, f"n{i}") for i in range(1000)])
        self.assertEqual(payload["dialect"], "mysql")
        self.assertEqual(payload["columns"], ["id", "name"])
        self.assertEqual(len(payload["rows"]), dbtools.READONLY_ROW_LIMIT)
        self.assertEqual(payload["rows"][1], [1, "n1"])
        self.assertEqual(payload["row_count"], 1000)
        self.assertTrue(payload["truncated"])

    def test_small_result_is_complete(self) -> None:
        payload = self.run_query(["n"], [(3,)])
        self.assertEqual(payload["rows"], [[3]])
        self.assertFalse(payload["truncated"])


if __name__ == "__main__":
    unittest.main()
