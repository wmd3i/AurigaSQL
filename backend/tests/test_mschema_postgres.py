"""Ported from FangzhiLi/dbAgent#31 (tests/test_mschema_postgres.py)."""
from __future__ import annotations

import datetime
import os
import unittest
import uuid
from decimal import Decimal
from unittest.mock import patch

from dbagent.agents import dbtools
from dbagent.agents.mschema import (
    POSTGRES_MSCHEMA_TOOL_DESCRIPTION,
    render_postgres_db,
    render_postgres_table,
    render_postgres_table_text,
)

TEST_DSN_ENV = "DBAGENT_TEST_POSTGRES_DSN"


class RenderPostgresTextTests(unittest.TestCase):
    def test_types_keys_examples_and_foreign_keys(self) -> None:
        columns = [
            ("id", "integer"),
            ("name", "character varying(40)"),
            ("score", "numeric(5,3)"),
            ("seen_at", "timestamp without time zone"),
            ("meta", "jsonb"),
            ("blob", "bytea"),
            ("notes", "text"),
        ]
        rows = [
            (1, "alpha", Decimal("0.867"), datetime.datetime(2026, 1, 1, 8), {"k": "v"}, b"x", "y" * 110),
            (2, "beta", Decimal("0.5"), datetime.datetime(2026, 1, 2, 8), {"k": "w"}, b"x", None),
            (3, "alpha", None, None, None, None, None),
        ]
        rendered = render_postgres_table_text(
            "signals",
            columns,
            {"id"},
            rows,
            [("signals", "obs_ref", "observatories", "id"), ("readings", "signal_ref", "signals", "id")],
        )
        self.assertTrue(rendered.startswith("# Table: signals\n["))
        self.assertIn("(id:INTEGER, Primary Key, Examples: [1, 2, 3])", rendered)
        # Length/precision suffixes are dropped and duplicate values collapse.
        self.assertIn("(name:CHARACTER VARYING, Examples: [alpha, beta])", rendered)
        self.assertIn("(score:NUMERIC, Examples: [0.867, 0.5])", rendered)
        # Temporal types keep a single example.
        self.assertIn("(seen_at:TIMESTAMP WITHOUT TIME ZONE, Examples: [2026-01-01 08:00:00])", rendered)
        self.assertIn('(meta:JSONB, Examples: [{"k": "v"}, {"k": "w"}])', rendered)
        # Binary values are skipped and over-long values are not shown.
        self.assertIn("(blob:BYTEA)", rendered)
        self.assertIn("(notes:TEXT)", rendered)
        self.assertIn("【Foreign keys】\nsignals.obs_ref=observatories.id\nreadings.signal_ref=signals.id", rendered)

    def test_char_padding_trimmed_but_varchar_spaces_kept(self) -> None:
        rendered = render_postgres_table_text(
            "t", [("code", "character(10)"), ("label", "character varying(10)")], set(), [("AB        ", "x  ")], []
        )
        self.assertIn("(code:CHARACTER, Examples: [AB])", rendered)
        self.assertIn("(label:CHARACTER VARYING, Examples: [x  ])", rendered)

    def test_no_rows_no_foreign_keys(self) -> None:
        rendered = render_postgres_table_text("empty", [("id", "bigint")], set(), [], [])
        self.assertEqual(rendered, "# Table: empty\n[\n(id:BIGINT)\n]")

    def test_descriptions_become_column_comments(self) -> None:
        rendered = render_postgres_table_text("t", [("id", "integer")], {"id"}, [(1,)], [],
                                              descriptions={"id": {"column_description": "row key"}})
        self.assertIn("(id:INTEGER, row key, Primary Key, Examples: [1])", rendered)

    def test_tool_description_is_exported(self) -> None:
        self.assertIn("M-Schema", POSTGRES_MSCHEMA_TOOL_DESCRIPTION)


@unittest.skipUnless(os.getenv(TEST_DSN_ENV) and dbtools.psycopg, f"set {TEST_DSN_ENV} to a scratch Postgres DSN")
class LivePostgresRenderTests(unittest.TestCase):
    """Runs against a real server; creates and drops its own schema."""

    def setUp(self) -> None:
        self.dsn = os.environ[TEST_DSN_ENV]
        self.schema = f"mschema_test_{uuid.uuid4().hex[:8]}"
        with dbtools.psycopg.connect(self.dsn, autocommit=True) as conn:
            conn.execute(f'CREATE SCHEMA "{self.schema}"')
            conn.execute(f'SET search_path TO "{self.schema}"')
            conn.execute(
                "CREATE TABLE observatories (station character(60), zone smallint, "
                "PRIMARY KEY (station, zone))"
            )
            conn.execute(
                "CREATE TABLE signals (id integer PRIMARY KEY, station character(60), zone smallint, "
                "strength numeric(10,2), meta jsonb, seen timestamp, "
                "FOREIGN KEY (station, zone) REFERENCES observatories(station, zone))"
            )
            conn.execute("CREATE TABLE readings (rid bigint, signal_ref integer REFERENCES signals(id))")
            conn.execute("CREATE TABLE \"MixedCase\" (\"Col\" text)")
            conn.execute("INSERT INTO observatories VALUES ('East', 1)")
            conn.execute(
                "INSERT INTO signals VALUES (7, 'East', 1, 12.5, '{\"band\": \"L\"}', '2026-01-01 08:00')"
            )
            conn.execute("ALTER TABLE signals DROP COLUMN strength")
            conn.execute("CREATE VIEW a_broken_view AS SELECT 1/0 AS x")
        self.env = patch.dict(os.environ, {dbtools.POSTGRES_DSN_ENV: self.dsn})
        self.env.start()

    def tearDown(self) -> None:
        self.env.stop()
        with dbtools.psycopg.connect(self.dsn, autocommit=True) as conn:
            conn.execute(f'DROP SCHEMA "{self.schema}" CASCADE')

    def test_live_table(self) -> None:
        rendered = render_postgres_table("signals", self.schema)
        label = f"{self.schema}.signals"
        self.assertTrue(rendered.startswith(f"# Table: {label}\n["))
        self.assertIn("(id:INTEGER, Primary Key, Examples: [7])", rendered)
        # character(60) padding is trimmed for display.
        self.assertIn("(station:CHARACTER, Examples: [East])", rendered)
        self.assertIn('(meta:JSONB, Examples: [{"band": "L"}])', rendered)
        self.assertIn("(seen:TIMESTAMP WITHOUT TIME ZONE, Examples: [2026-01-01 08:00:00])", rendered)
        self.assertNotIn("strength", rendered)  # dropped columns are hidden
        # Composite outgoing key and an incoming key, both listed.
        self.assertIn(f"{label}.station={self.schema}.observatories.station", rendered)
        self.assertIn(f"{label}.zone={self.schema}.observatories.zone", rendered)
        self.assertIn(f"{self.schema}.readings.signal_ref={label}.id", rendered)
        composite = render_postgres_table(f"{self.schema}.observatories")
        self.assertIn("(station:CHARACTER, Primary Key", composite)
        self.assertIn("(zone:SMALLINT, Primary Key, Examples: [1])", composite)

    def test_errors_match_describe_postgres_table(self) -> None:
        self.assertEqual(
            render_postgres_table("nope", self.schema),
            f"Error: table not found: {self.schema}.nope",
        )
        self.assertEqual(render_postgres_table("  "), "Error: Empty table name")
        # Lookup is exact, like describe_postgres_table.
        self.assertTrue(render_postgres_table("mixedcase", self.schema).startswith("Error: table not found"))
        self.assertIn('(Col:TEXT)', render_postgres_table("MixedCase", self.schema))

    def test_does_not_write(self) -> None:
        render_postgres_table("signals", self.schema)
        with dbtools.psycopg.connect(self.dsn) as conn:
            count = conn.execute(f'SELECT count(*) FROM "{self.schema}".signals').fetchone()[0]
        self.assertEqual(count, 1)

    def test_live_whole_db_dedupes_foreign_keys(self) -> None:
        with patch.dict(os.environ, {"PGOPTIONS": f"-c search_path={self.schema}"}):
            rendered = render_postgres_db()
        fk = f"{self.schema}.readings.signal_ref={self.schema}.signals.id"
        self.assertEqual(rendered.count(fk), 1)
        self.assertEqual(rendered.count("【Foreign keys】"), 1)
        for table in ("observatories", "signals", "readings"):
            self.assertIn(f"# Table: {self.schema}.{table}", rendered)

    def test_live_broken_view_does_not_poison_whole_db_render(self) -> None:
        with patch.dict(os.environ, {"PGOPTIONS": f"-c search_path={self.schema}"}):
            with self.assertLogs("dbagent.agents.mschema", level="WARNING"):
                rendered = render_postgres_db()
        broken = f"# Table: {self.schema}.a_broken_view\n[\n(x:INTEGER)\n]"
        self.assertIn(broken, rendered)
        # Tables sorted after the broken view still render with examples.
        self.assertIn("(id:INTEGER, Primary Key, Examples: [7])", rendered)


if __name__ == "__main__":
    unittest.main()
