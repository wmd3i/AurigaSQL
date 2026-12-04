"""Ported from FangzhiLi/dbAgent#31 (tests/test_mschema.py). The missing-database
case asserts AurigaSQL's rule: the run stops when no schema can be read."""
from __future__ import annotations

import csv
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from dbagent.agents.dbtools import DBType, list_sqlite_tables
from dbagent.agents.mschema import render_sqlite_db
from dbagent.agents.sql_agent import SQLAgent
from dbagent.config import AgentConfig

from agent_baseline import RecordingConnector

MSCHEMA_PROMPT_PLAN = {"format": "mschema", "placement": "prompt", "descriptions": None, "descriptions_source": None}


def _prompt(root: Path, db: Path, schema: dict | None) -> str:
    connector = RecordingConnector()
    SQLAgent(connector, AgentConfig()).run(
        prompt="question", db_type=DBType.SQLITE, db_path=str(db), schema=schema
    )
    return connector.calls[0][0][0]["content"]


class SchemaContextTests(unittest.TestCase):
    def test_mschema_failure_falls_back_to_ddl_with_warning(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db = root / "demo.sqlite"
            with sqlite3.connect(db) as conn:
                conn.execute("CREATE TABLE sample(id INTEGER PRIMARY KEY)")
            with patch("dbagent.agents.mschema.load_description_csv", side_effect=PermissionError("CSV unreadable")):
                with self.assertLogs("dbagent.agents.sql_agent", level="WARNING") as logs:
                    prompt = _prompt(root, db, MSCHEMA_PROMPT_PLAN)
            self.assertEqual(prompt.rsplit("Database schema:\n", 1)[1], list_sqlite_tables(str(db)))
            self.assertIn("mschema_failed_fallback_to_ddl", logs.output[0])
            self.assertIn("CSV unreadable", logs.output[0])
            self.assertIn(str(db), logs.output[0])

    def test_missing_database_fails_like_ddl(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db = root / "missing.sqlite"
            with self.assertLogs("dbagent.agents.sql_agent", level="WARNING"):
                with self.assertRaisesRegex(RuntimeError, "database file not found"):
                    _prompt(root, db, MSCHEMA_PROMPT_PLAN)
            self.assertFalse(db.exists())

    def test_case_insensitive_foreign_key_tables_explicit_and_implicit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "demo.sqlite"
            with sqlite3.connect(db) as conn:
                conn.executescript('''
                    PRAGMA foreign_keys=ON;
                    CREATE TABLE Parent(a INTEGER, b INTEGER, PRIMARY KEY(a,b));
                    CREATE TABLE implicit_child(x INTEGER, y INTEGER, FOREIGN KEY(x,y) REFERENCES parent);
                    CREATE TABLE explicit_child(x INTEGER, y INTEGER, FOREIGN KEY(x,y) REFERENCES PARENT(a,b));
                    INSERT INTO Parent VALUES(1,2);
                    INSERT INTO implicit_child VALUES(1,2);
                    INSERT INTO explicit_child VALUES(1,2);
                ''')
            rendered = render_sqlite_db(str(db))
            self.assertIn("# Table: Parent", rendered)
            for child in ("implicit_child", "explicit_child"):
                self.assertIn(f"{child}.x=Parent.a", rendered)
                self.assertIn(f"{child}.y=Parent.b", rendered)

    def test_sample_display_preserves_date_url_and_length_rules(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "demo.sqlite"
            with sqlite3.connect(db) as conn:
                conn.execute("CREATE TABLE samples(day DATE, label VARCHAR(20), long TEXT, huge TEXT, url TEXT, binary BLOB, blank TEXT)")
                conn.executemany("INSERT INTO samples VALUES (?,?,?,?,?,?,?)", [
                    ("2026-01-01", "first", "x" * 60, "x" * 110, "plain", b"data", ""),
                    ("2026-01-02", "second", "short", "short", "https://example.org", b"data", ""),
                ])
            rendered = render_sqlite_db(str(db))
            self.assertIn("(day:DATE, Examples: [2026-01-01])", rendered)
            self.assertIn("(label:VARCHAR, Examples: [first, second])", rendered)
            self.assertIn(f"(long:TEXT, Examples: [{'x' * 60}])", rendered)
            for field, kind in [("huge", "TEXT"), ("url", "TEXT"), ("binary", "BLOB"), ("blank", "TEXT")]:
                self.assertIn(f"({field}:{kind})", rendered)

    def test_descriptions_samples_and_implicit_composite_foreign_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db = root / "demo.sqlite"
            with sqlite3.connect(db) as conn:
                conn.executescript('''
                    CREATE TABLE parent (a INTEGER, b INTEGER, PRIMARY KEY (a,b));
                    CREATE TABLE child (
                        x INTEGER, y INTEGER, "odd""name" TEXT,
                        FOREIGN KEY(x,y) REFERENCES parent
                    );
                    INSERT INTO parent VALUES (1,2);
                    INSERT INTO child VALUES (1,2,'example');
                ''')
            descriptions = root / "database_description"
            descriptions.mkdir()
            with (descriptions / "child.csv").open("w", encoding="utf-8-sig", newline="") as f:
                writer = csv.DictWriter(f, fieldnames=["original_column_name", "column_name", "column_description", "value_description"])
                writer.writeheader()
                writer.writerow(dict(original_column_name='odd"name', column_name="Readable name", column_description="A public description", value_description="A documented value"))
            # The extractor must never read benchmark labels alongside the DB.
            (root / "dev.json").write_text('{"SQL":"SECRET_REFERENCE_SQL"}')
            before = db.read_bytes()
            rendered = render_sqlite_db(str(db))
            self.assertIn("A public description", rendered)
            self.assertIn("Readable name", rendered)
            self.assertIn("A documented value", rendered)
            self.assertIn('odd"name:TEXT', rendered)
            self.assertIn("Examples: [example]", rendered)
            self.assertIn("child.x=parent.a", rendered)
            self.assertIn("child.y=parent.b", rendered)
            self.assertNotIn("SECRET_REFERENCE_SQL", rendered)
            self.assertEqual(db.read_bytes(), before)

    def test_missing_descriptions_empty_table_view_and_generated_column(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "demo.sqlite"
            with sqlite3.connect(db) as conn:
                conn.executescript('''
                    CREATE TABLE empty (id INTEGER PRIMARY KEY, payload BLOB);
                    CREATE TABLE numbers (n INTEGER, twice INTEGER GENERATED ALWAYS AS (n*2));
                    INSERT INTO numbers(n) VALUES (4);
                    CREATE VIEW number_view AS SELECT twice FROM numbers;
                ''')
            rendered = render_sqlite_db(str(db))
            self.assertIn("# Table: empty", rendered)
            self.assertIn("id:INTEGER, Primary Key", rendered)
            self.assertIn("twice:INTEGER, Examples: [8]", rendered)
            self.assertIn("# Table: number_view", rendered)
            self.assertNotIn("Examples:", render_sqlite_db(str(db), sample_rows=0))

    def test_explicit_descriptions_replace_adjacent_csv(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db = root / "demo.sqlite"
            with sqlite3.connect(db) as conn:
                conn.execute("CREATE TABLE sample(id INTEGER PRIMARY KEY)")
            descriptions = root / "database_description"
            descriptions.mkdir()
            with (descriptions / "sample.csv").open("w", encoding="utf-8", newline="") as f:
                writer = csv.DictWriter(f, fieldnames=["original_column_name", "column_name", "column_description"])
                writer.writeheader()
                writer.writerow(dict(original_column_name="id", column_name="id", column_description="adjacent text"))
            self.assertIn("adjacent text", render_sqlite_db(str(db)))
            rendered = render_sqlite_db(str(db), descriptions={"sample": {"id": {"column_description": "explicit text"}}})
            self.assertIn("explicit text", rendered)
            self.assertNotIn("adjacent text", rendered)
            self.assertNotIn("adjacent text", render_sqlite_db(str(db), descriptions={}))

    def test_opt_in_prompt_and_config_roundtrip(self) -> None:
        from dataclasses import asdict

        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "demo.sqlite"
            with sqlite3.connect(db) as conn:
                conn.execute("CREATE TABLE values_table (n INTEGER)")
                conn.execute("INSERT INTO values_table VALUES (7)")
            baseline = _prompt(Path(tmp), db, None)
            variant = _prompt(Path(tmp), db, MSCHEMA_PROMPT_PLAN)
            self.assertEqual(baseline.rsplit("Database schema:\n", 1)[1], list_sqlite_tables(str(db)))
            self.assertIn("【DB_ID】 demo", variant)
            self.assertIn("Examples: [7]", variant)
            config = AgentConfig(schema_format="mschema")
            self.assertEqual(AgentConfig(**asdict(config)).schema_format, "mschema")
            with self.assertRaises(ValueError):
                AgentConfig(schema_format="unsupported")


if __name__ == "__main__":
    unittest.main()
