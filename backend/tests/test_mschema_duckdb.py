"""Ported from FangzhiLi/dbAgent#31 (tests/test_mschema_duckdb.py)."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import duckdb

from dbagent.agents.dbtools import list_duckdb_tables
from dbagent.agents.mschema import render_duckdb_db


class RenderDuckdbTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.db = self.tmp / "t.duckdb"
        with duckdb.connect(str(self.db)) as conn:
            conn.execute("CREATE TABLE a(id INTEGER PRIMARY KEY, name VARCHAR)")
            conn.execute("CREATE TABLE b(aid INTEGER REFERENCES a(id), d DATE)")
            conn.execute("CREATE SCHEMA s")
            conn.execute("CREATE TABLE s.c(x INTEGER)")
            conn.execute("CREATE VIEW v AS SELECT * FROM a")
            conn.execute("INSERT INTO a VALUES (1, 'x'), (2, 'y')")
            conn.execute("INSERT INTO b VALUES (1, '2026-01-01'), (2, '2026-02-02')")
            conn.execute("INSERT INTO s.c VALUES (7)")

    def test_tables_views_keys_examples(self) -> None:
        rendered = render_duckdb_db(str(self.db))
        self.assertIn("# Table: a\n[", rendered)
        self.assertIn("(id:INTEGER, Primary Key, Examples: [1, 2])", rendered)
        self.assertIn("# Table: s.c", rendered)
        self.assertIn("# Table: v", rendered)
        self.assertIn("(d:DATE, Examples: [2026-01-01])", rendered)
        self.assertIn("【Foreign keys】\nb.aid=a.id", rendered)

    def test_descriptions_placed_after_type(self) -> None:
        descriptions = {"a": {"name": {"column_name": "name", "column_description": "the name",
                                       "value_description": "free text"}}}
        rendered = render_duckdb_db(str(self.db), descriptions=descriptions)
        self.assertIn("(name:VARCHAR, the name, Examples: [x, y], free text)", rendered)

    def test_nested_and_scalar_types(self) -> None:
        path = self.tmp / "types.duckdb"
        with duckdb.connect(str(path)) as conn:
            conn.execute(
                "CREATE TABLE t(s STRUCT(a INTEGER), n STRUCT(a STRUCT(b INTEGER)), "
                "m MAP(VARCHAR, INTEGER), l INTEGER[], p DECIMAL(10,2))"
            )
        rendered = render_duckdb_db(str(path))
        self.assertIn("(s:STRUCT(a INTEGER)", rendered)
        self.assertIn("(n:STRUCT(a STRUCT(b INTEGER))", rendered)
        self.assertIn("(m:MAP(VARCHAR, INTEGER)", rendered)
        self.assertIn("(l:INTEGER[]", rendered)
        self.assertIn("(p:DECIMAL)", rendered)

    def test_missing_file_matches_list_duckdb_tables_error(self) -> None:
        missing = str(self.tmp / "nope.duckdb")
        self.assertEqual(render_duckdb_db(missing), list_duckdb_tables(missing))

    def test_readonly(self) -> None:
        render_duckdb_db(str(self.db))
        with duckdb.connect(str(self.db)) as conn:
            self.assertEqual(conn.execute("SELECT count(*) FROM a").fetchone()[0], 2)


if __name__ == "__main__":
    unittest.main()
