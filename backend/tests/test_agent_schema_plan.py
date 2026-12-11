"""The caller-supplied M-Schema plan in SQLAgent.run(schema=...).

Adapted from FangzhiLi/dbAgent#31 (tests/test_agent_schema_plan.py). AurigaSQL
differences covered here: an unreadable DDL fallback stops the run before the
model call, the Postgres render uses the per-chat connection scope instead of
the process environment, MySQL has no M-Schema renderer, and schema rendering
reports the same progress events as DDL inspection.
"""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from agent_baseline import (
    FIXTURE,
    MYSQL_DSN,
    POSTGRES_DSN,
    build_duckdb_db,
    build_sqlite_db,
    capture_all,
)
from dbagent.agents import dbtools
from dbagent.agents.dbtools import DBType, list_sqlite_tables
from dbagent.agents.mschema import (
    DUCKDB_MSCHEMA_TOOL_DESCRIPTION,
    POSTGRES_MSCHEMA_TOOL_DESCRIPTION,
    SQLITE_MSCHEMA_TOOL_DESCRIPTION,
    render_duckdb_db,
    render_sqlite_db,
)
from dbagent.agents.sql_agent import SQLAgent
from dbagent.config import AgentConfig
from dbagent.connectors.base import LLMResponse

TEST_DSN_ENV = "DBAGENT_TEST_POSTGRES_DSN"
SCHEMA_HEADER = "\n\nDatabase schema:\n"
BASELINE = json.loads(FIXTURE.read_text(encoding="utf-8"))
SCHEMA_TOOL = {
    DBType.SQLITE: "list_sqlite_tables",
    DBType.DUCKDB: "list_duckdb_tables",
    DBType.POSTGRES: "describe_postgres_table",
}
TOOL_DESCRIPTION = {
    DBType.SQLITE: SQLITE_MSCHEMA_TOOL_DESCRIPTION,
    DBType.DUCKDB: DUCKDB_MSCHEMA_TOOL_DESCRIPTION,
    DBType.POSTGRES: POSTGRES_MSCHEMA_TOOL_DESCRIPTION,
}
RENDERER = {
    DBType.SQLITE: "dbagent.agents.mschema.render_sqlite_db",
    DBType.DUCKDB: "dbagent.agents.mschema.render_duckdb_db",
    DBType.POSTGRES: "dbagent.agents.mschema.render_postgres_table",
}
DDL_TOOL = {
    DBType.SQLITE: "dbagent.agents.dbtools.list_sqlite_tables",
    DBType.DUCKDB: "dbagent.agents.dbtools.list_duckdb_tables",
    DBType.POSTGRES: "dbagent.agents.dbtools.describe_postgres_table",
}


def plan(placement: str, descriptions=None, descriptions_source=None) -> dict:
    return {
        "format": "mschema",
        "placement": placement,
        "descriptions": descriptions,
        "descriptions_source": descriptions_source,
    }


def tool_call(name: str, arguments: dict, call_id: str = "c1") -> LLMResponse:
    return LLMResponse(
        content="",
        finish_reason="tool_calls",
        raw_message={"role": "assistant", "content": ""},
        tool_calls=[{"id": call_id, "type": "function",
                     "function": {"name": name, "arguments": json.dumps(arguments)}}],
    )


def final_answer(text: str = "```sql\nSELECT 1\n```") -> LLMResponse:
    return LLMResponse(content=text, finish_reason="stop", raw_message={"role": "assistant", "content": text})


class ScriptedConnector:
    """Plays a fixed list of responses (repeating the last) and records each call."""

    provider_name = "fake"
    model_name = "fake"

    def __init__(self, *responses: LLMResponse) -> None:
        self.responses = list(responses) or [final_answer()]
        self.calls: list[tuple[list[dict], list[dict]]] = []

    def complete(self, messages, tools):
        self.calls.append(([dict(m) for m in messages], list(tools)))
        index = min(len(self.calls) - 1, len(self.responses) - 1)
        return self.responses[index]


def run_agent(db_type, db_path, *responses, config=None, **run_kwargs):
    connector = ScriptedConnector(*responses)
    agent = SQLAgent(connector, config or AgentConfig())
    output = agent.run(prompt="question", db_type=db_type, db_path=db_path, **run_kwargs)
    messages, tools = connector.calls[0]
    return output, messages[0]["content"], tools


def tool_messages(output) -> list[str]:
    return [m["content"] for m in output.trajectory if m.get("role") == "tool"]


class SchemaPlanTestCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.sqlite_db = build_sqlite_db(self.root)
        self.duck_db = build_duckdb_db(self.root)
        self.dbs = {DBType.SQLITE: self.sqlite_db, DBType.DUCKDB: self.duck_db, DBType.POSTGRES: POSTGRES_DSN}
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop(dbtools.POSTGRES_DSN_ENV, None)

    def baseline_prompt(self, db_type: DBType) -> str:
        return BASELINE[db_type.value]["system_prompt"].replace("<ROOT>", str(self.root))

    def add_adjacent_descriptions(self) -> None:
        folder = self.root / "database_description"
        folder.mkdir()
        (folder / "customers.csv").write_text(
            "original_column_name,column_name,column_description\ncity,city,adjacent city text\n",
            encoding="utf-8",
        )


class NonePlanTests(SchemaPlanTestCase):
    def test_none_plan_is_byte_identical(self) -> None:
        # Fixture was recorded from the code before the schema plan existed.
        fresh = self.root / "fresh"
        fresh.mkdir()
        self.assertEqual(capture_all(fresh, schema=None), BASELINE)

    def test_none_plan_reports_nothing(self) -> None:
        output, _, _ = run_agent(DBType.SQLITE, self.sqlite_db)
        self.assertIsNone(output.schema_applied)
        self.assertIsNone(output.to_dict()["schema_applied"])


class PromptPlacementTests(SchemaPlanTestCase):
    def test_sqlite_prompt_placement(self) -> None:
        self.add_adjacent_descriptions()
        output, prompt, tools = run_agent(DBType.SQLITE, self.sqlite_db, schema=plan("prompt"))
        rendered = render_sqlite_db(self.sqlite_db)
        self.assertIn("adjacent city text", rendered)
        self.assertTrue(prompt.endswith("Database schema:\n" + rendered))
        # Only the schema section changes; the instructions before it do not.
        self.assertEqual(
            prompt.rsplit(SCHEMA_HEADER, 1)[0],
            self.baseline_prompt(DBType.SQLITE).rsplit(SCHEMA_HEADER, 1)[0],
        )
        self.assertEqual([t["function"] for t in tools], [t["function"] for t in run_agent(DBType.SQLITE, self.sqlite_db)[2]])
        self.assertEqual(output.schema_applied, {
            "requested": "mschema", "applied": "mschema", "placement": "prompt",
            "descriptions_source": "adjacent", "fallback_reason": None, "chars": len(rendered),
        })

    def test_descriptions_source(self) -> None:
        output, _, _ = run_agent(DBType.SQLITE, self.sqlite_db, schema=plan("prompt"))
        self.assertEqual(output.schema_applied["descriptions_source"], "none")
        given = {"customers": {"city": {"column_description": "file city text"}}}
        self.add_adjacent_descriptions()
        output, prompt, _ = run_agent(DBType.SQLITE, self.sqlite_db, schema=plan("prompt", given, "file"))
        self.assertEqual(output.schema_applied["descriptions_source"], "file")
        self.assertIn("file city text", prompt)
        self.assertNotIn("adjacent city text", prompt)
        # Only SQLite has the adjacent-folder convention.
        output, _, _ = run_agent(DBType.DUCKDB, self.duck_db, schema=plan("prompt"))
        self.assertEqual(output.schema_applied["descriptions_source"], "none")

    def test_duckdb_prompt_placement(self) -> None:
        output, prompt, _ = run_agent(DBType.DUCKDB, self.duck_db, schema=plan("prompt"))
        rendered = render_duckdb_db(self.duck_db)
        self.assertIn("# Table: customers", rendered)
        self.assertEqual(
            prompt,
            self.baseline_prompt(DBType.DUCKDB).rsplit(SCHEMA_HEADER, 1)[0] + SCHEMA_HEADER + rendered,
        )
        self.assertEqual(output.schema_applied["applied"], "mschema")
        self.assertEqual(output.schema_applied["chars"], len(rendered))

    def test_postgres_prompt_placement_uses_the_chat_connection_scope(self) -> None:
        seen = {}

        def fake_render(**kwargs):
            seen["dsn"] = dbtools._connection_dsn(dbtools.POSTGRES_DSN_ENV)
            seen["kwargs"] = kwargs
            return "PG-MSCHEMA"

        given = {"t": {"c": {"column_description": "d"}}}
        with patch("dbagent.agents.mschema.render_postgres_db", side_effect=fake_render):
            output, prompt, _ = run_agent(DBType.POSTGRES, POSTGRES_DSN, schema=plan("prompt", given, "file"))
        self.assertEqual(prompt, self.baseline_prompt(DBType.POSTGRES) + SCHEMA_HEADER + "PG-MSCHEMA")
        self.assertEqual(seen["dsn"], POSTGRES_DSN)
        # The DSN is bound for the render only; the process environment is untouched.
        self.assertNotIn(dbtools.POSTGRES_DSN_ENV, os.environ)
        self.assertIsNone(dbtools._connection_dsn(dbtools.POSTGRES_DSN_ENV))
        self.assertEqual(seen["kwargs"]["descriptions"], given)
        self.assertEqual(output.schema_applied, {
            "requested": "mschema", "applied": "mschema", "placement": "prompt",
            "descriptions_source": "file", "fallback_reason": None, "chars": len("PG-MSCHEMA"),
        })

    def test_progress_events_carry_the_mschema_text(self) -> None:
        events = []
        run_agent(DBType.SQLITE, self.sqlite_db, schema=plan("prompt"), on_progress=lambda *e: events.append(e))
        schema_events = [e for e in events if e[0] != "waiting_for_model"]
        self.assertEqual(schema_events, [("reading_schema", None), ("schema_ready", render_sqlite_db(self.sqlite_db))])


class PromptFallbackTests(SchemaPlanTestCase):
    def test_render_exception_falls_back_to_ddl(self) -> None:
        with patch(RENDERER[DBType.SQLITE], side_effect=sqlite3.OperationalError("unreadable")):
            with self.assertLogs("dbagent.agents.sql_agent", level="WARNING") as logs:
                output, prompt, _ = run_agent(DBType.SQLITE, self.sqlite_db, schema=plan("prompt"))
        ddl = list_sqlite_tables(self.sqlite_db)
        self.assertEqual(prompt, self.baseline_prompt(DBType.SQLITE))
        applied = output.schema_applied
        self.assertEqual(applied["applied"], "ddl")
        self.assertEqual(applied["fallback_reason"], "render_error: OperationalError: unreadable")
        self.assertEqual(applied["chars"], len(ddl))
        self.assertIn("mschema_failed_fallback_to_ddl", logs.output[0])
        self.assertIn(self.sqlite_db, logs.output[0])

    def test_error_string_falls_back_to_ddl(self) -> None:
        with patch(RENDERER[DBType.DUCKDB], return_value="Error fetching duckdb tables: boom"):
            with self.assertLogs("dbagent.agents.sql_agent", level="WARNING"):
                output, prompt, _ = run_agent(DBType.DUCKDB, self.duck_db, schema=plan("prompt"))
        self.assertEqual(prompt, self.baseline_prompt(DBType.DUCKDB))
        self.assertEqual(output.schema_applied["applied"], "ddl")
        self.assertEqual(output.schema_applied["fallback_reason"], "render_error: Error fetching duckdb tables: boom")

    def test_unreadable_database_stops_before_the_model_call(self) -> None:
        # AurigaSQL rule: when neither M-Schema nor DDL can be read, the run stops.
        for db_type, name in ((DBType.SQLITE, "missing.sqlite"), (DBType.DUCKDB, "missing.duckdb")):
            with self.subTest(db_type=db_type):
                missing = str(self.root / name)
                connector = ScriptedConnector()
                events = []
                with self.assertLogs("dbagent.agents.sql_agent", level="WARNING"):
                    with self.assertRaises(RuntimeError) as raised:
                        SQLAgent(connector, AgentConfig()).run(
                            prompt="question", db_type=db_type, db_path=missing, schema=plan("prompt"),
                            on_progress=lambda *e: events.append(e),
                        )
                self.assertIn("Database schema inspection failed", str(raised.exception))
                self.assertEqual(connector.calls, [])
                self.assertEqual([e[0] for e in events], ["reading_schema", "schema_failed"])
                self.assertFalse(Path(missing).exists())

    def test_too_large_falls_back_to_ddl(self) -> None:
        with patch("dbagent.agents.mschema.MSCHEMA_PROMPT_MAX_CHARS", 10):
            with self.assertLogs("dbagent.agents.sql_agent", level="WARNING"):
                output, prompt, _ = run_agent(DBType.SQLITE, self.sqlite_db, schema=plan("prompt"))
        self.assertEqual(prompt, self.baseline_prompt(DBType.SQLITE))
        self.assertEqual(output.schema_applied["applied"], "ddl")
        self.assertEqual(output.schema_applied["fallback_reason"], "too_large")
        self.assertEqual(output.schema_applied["chars"], len(list_sqlite_tables(self.sqlite_db)))

    def test_postgres_render_failure_adds_nothing(self) -> None:
        with patch("dbagent.agents.mschema.render_postgres_db", side_effect=RuntimeError("no server")):
            with self.assertLogs("dbagent.agents.sql_agent", level="WARNING"):
                output, prompt, _ = run_agent(DBType.POSTGRES, POSTGRES_DSN, schema=plan("prompt"))
        self.assertEqual(prompt, self.baseline_prompt(DBType.POSTGRES))
        self.assertEqual(output.schema_applied["fallback_reason"], "render_error: RuntimeError: no server")
        # DDL mode shows nothing for Postgres, so no schema text reached the model.
        self.assertEqual(output.schema_applied["applied"], "none")
        self.assertEqual(output.schema_applied["chars"], 0)

    def test_empty_postgres_schema_adds_no_empty_section(self) -> None:
        with patch("dbagent.agents.mschema.render_postgres_db", return_value=""):
            with self.assertLogs("dbagent.agents.sql_agent", level="WARNING"):
                output, prompt, _ = run_agent(DBType.POSTGRES, POSTGRES_DSN, schema=plan("prompt"))
        self.assertEqual(prompt, self.baseline_prompt(DBType.POSTGRES))
        self.assertEqual(output.schema_applied["applied"], "none")
        self.assertEqual(output.schema_applied["fallback_reason"], "empty_schema")
        self.assertEqual(output.schema_applied["chars"], 0)

    def test_no_db_path_leaves_prompt_unchanged(self) -> None:
        for db_type in SCHEMA_TOOL:
            output, prompt, _ = run_agent(db_type, None, schema=plan("prompt"))
            self.assertEqual(prompt, run_agent(db_type, None)[1])
            self.assertEqual(output.schema_applied["applied"], "none")
            self.assertEqual(output.schema_applied["fallback_reason"], "no_db_path")
            self.assertEqual(output.schema_applied["chars"], 0)


class MysqlTests(SchemaPlanTestCase):
    def test_mysql_keeps_its_prompt_and_tools(self) -> None:
        # M-Schema has no MySQL renderer; it must never reach the Postgres one.
        for placement in ("prompt", "tool"):
            with self.subTest(placement=placement), \
                    patch("dbagent.agents.mschema.render_postgres_db") as pg_db, \
                    patch("dbagent.agents.mschema.render_postgres_table") as pg_table:
                with self.assertLogs("dbagent.agents.sql_agent", level="WARNING"):
                    output, prompt, tools = run_agent(DBType.MYSQL, MYSQL_DSN, schema=plan(placement))
                pg_db.assert_not_called()
                pg_table.assert_not_called()
                self.assertEqual(prompt, self.baseline_prompt(DBType.MYSQL))
                self.assertEqual(
                    {t["function"]["name"]: t["function"]["description"] for t in tools},
                    BASELINE["mysql"]["tool_descriptions"],
                )
                self.assertEqual(output.schema_applied["applied"], "none")
                self.assertEqual(output.schema_applied["fallback_reason"], "unsupported_db_type")


class ToolPlacementTests(SchemaPlanTestCase):
    def tool_args(self, db_type: DBType) -> dict:
        if db_type == DBType.POSTGRES:
            return {"table_name": "customers"}
        return {"db_path": self.dbs[db_type]}

    def test_tool_placement_keeps_names_and_prompt(self) -> None:
        for db_type, tool in SCHEMA_TOOL.items():
            with self.subTest(db_type=db_type):
                db = self.dbs[db_type]
                before = BASELINE[db_type.value]
                with patch(RENDERER[db_type], return_value="M") as render:
                    output, prompt, tools = run_agent(
                        db_type, db, tool_call(tool, self.tool_args(db_type)), final_answer(),
                        schema=plan("tool"),
                    )
                self.assertEqual(prompt, self.baseline_prompt(db_type))
                self.assertEqual([t["function"]["name"] for t in tools], before["tool_names"])
                descriptions = {t["function"]["name"]: t["function"]["description"] for t in tools}
                self.assertEqual(descriptions, {**before["tool_descriptions"], tool: TOOL_DESCRIPTION[db_type]})
                self.assertEqual(tool_messages(output), ["M"])
                render.assert_called_once()
                self.assertEqual(output.schema_applied, {
                    "requested": "mschema", "applied": "mschema", "placement": "tool",
                    "descriptions_source": "none", "fallback_reason": None, "chars": 1,
                    "tool_calls": 1,
                })

    def test_tool_calls_are_counted(self) -> None:
        tool = SCHEMA_TOOL[DBType.SQLITE]
        args = self.tool_args(DBType.SQLITE)
        with patch(RENDERER[DBType.SQLITE], return_value="M"):
            output, _, _ = run_agent(
                DBType.SQLITE, self.sqlite_db,
                tool_call(tool, args, "c1"), tool_call(tool, args, "c2"), final_answer(),
                schema=plan("tool"),
            )
        self.assertEqual(output.schema_applied["tool_calls"], 2)
        self.assertEqual(output.schema_applied["chars"], 1)

    def test_tool_never_called_is_visible(self) -> None:
        output, _, _ = run_agent(DBType.SQLITE, self.sqlite_db, final_answer(), schema=plan("tool"))
        self.assertEqual(output.schema_applied["applied"], "mschema")
        self.assertEqual(output.schema_applied["tool_calls"], 0)
        self.assertEqual(output.schema_applied["chars"], 0)

    def test_tool_handlers_render_real_mschema(self) -> None:
        for db_type, render in ((DBType.SQLITE, render_sqlite_db), (DBType.DUCKDB, render_duckdb_db)):
            with self.subTest(db_type=db_type):
                output, _, _ = run_agent(
                    db_type, self.dbs[db_type],
                    tool_call(SCHEMA_TOOL[db_type], self.tool_args(db_type)), final_answer(),
                    schema=plan("tool"),
                )
                self.assertEqual(tool_messages(output), [render(self.dbs[db_type])])
        self.add_adjacent_descriptions()
        output, _, _ = run_agent(
            DBType.SQLITE, self.sqlite_db,
            tool_call("list_sqlite_tables", {"db_path": self.sqlite_db}), final_answer(),
            schema=plan("tool"),
        )
        self.assertIn("adjacent city text", tool_messages(output)[0])
        self.assertEqual(output.schema_applied["descriptions_source"], "adjacent")

    def test_tool_descriptions_are_passed_to_renderer(self) -> None:
        given = {"customers": {"city": {"column_description": "file city text"}}}
        output, _, _ = run_agent(
            DBType.SQLITE, self.sqlite_db,
            tool_call("list_sqlite_tables", {"db_path": self.sqlite_db}), final_answer(),
            schema=plan("tool", given, "file"),
        )
        self.assertIn("file city text", tool_messages(output)[0])
        with patch(RENDERER[DBType.POSTGRES], return_value="M") as render:
            run_agent(
                DBType.POSTGRES, POSTGRES_DSN,
                tool_call("describe_postgres_table", {"table_name": "t", "schema": "s"}), final_answer(),
                schema=plan("tool", given, "file"),
            )
        render.assert_called_once_with("t", "s", descriptions=given)

    def test_tool_render_error_falls_back_to_ddl_tool(self) -> None:
        for db_type, tool in SCHEMA_TOOL.items():
            with self.subTest(db_type=db_type):
                with patch(RENDERER[db_type], side_effect=RuntimeError("boom")), \
                        patch(DDL_TOOL[db_type], return_value="DDL-OUT") as ddl:
                    with self.assertLogs("dbagent.agents.sql_agent", level="WARNING"):
                        output, _, _ = run_agent(
                            db_type, self.dbs[db_type],
                            tool_call(tool, self.tool_args(db_type)), final_answer(),
                            schema=plan("tool"),
                        )
                self.assertEqual(tool_messages(output), ["DDL-OUT"])
                ddl.assert_called_once()
                self.assertEqual(output.schema_applied["applied"], "ddl")
                self.assertEqual(output.schema_applied["fallback_reason"], "render_error: RuntimeError: boom")
                self.assertEqual(output.schema_applied["chars"], len("DDL-OUT"))

    def test_tool_error_string_is_returned_as_is(self) -> None:
        # e.g. "Error: table not found" is an answer for the agent, not a render failure.
        with patch(RENDERER[DBType.POSTGRES], return_value="Error: table not found: nope"), \
                patch(DDL_TOOL[DBType.POSTGRES]) as ddl:
            output, _, _ = run_agent(
                DBType.POSTGRES, POSTGRES_DSN,
                tool_call("describe_postgres_table", {"table_name": "nope"}), final_answer(),
                schema=plan("tool"),
            )
        self.assertEqual(tool_messages(output), ["Error: table not found: nope"])
        ddl.assert_not_called()
        self.assertIsNone(output.schema_applied["fallback_reason"])

    def test_renderer_error_string_falls_back_for_file_databases(self) -> None:
        for db_type in (DBType.SQLITE, DBType.DUCKDB):
            with self.subTest(db_type=db_type):
                tool = SCHEMA_TOOL[db_type]
                with patch(RENDERER[db_type], return_value="Error fetching tables: boom"), \
                        patch(DDL_TOOL[db_type], return_value="DDL-OUT") as ddl:
                    with self.assertLogs("dbagent.agents.sql_agent", level="WARNING"):
                        output, _, _ = run_agent(
                            db_type, self.dbs[db_type],
                            tool_call(tool, self.tool_args(db_type)), final_answer(),
                            schema=plan("tool"),
                        )
                self.assertEqual(tool_messages(output), ["DDL-OUT"])
                ddl.assert_called_once()
                self.assertEqual(output.schema_applied["applied"], "ddl")
                self.assertEqual(output.schema_applied["fallback_reason"], "render_error: Error fetching tables: boom")

    def test_resumed_prompt_placement_skips_rendering(self) -> None:
        resume = [{"role": "system", "content": "sys"}, {"role": "user", "content": "q1"}]
        with patch(RENDERER[DBType.SQLITE]) as render:
            output, _, _ = run_agent(DBType.SQLITE, self.sqlite_db, schema=plan("prompt"), resume_messages=resume)
        render.assert_not_called()
        self.assertEqual(output.schema_applied["chars"], 0)
        self.assertEqual(output.schema_applied["applied"], "mschema")
        self.assertIsNone(output.schema_applied["fallback_reason"])

    def test_chars_from_first_call_fallback_from_first_failure(self) -> None:
        call = tool_call("describe_postgres_table", {"table_name": "t"})
        with patch(RENDERER[DBType.POSTGRES], side_effect=["MS", RuntimeError("one"), RuntimeError("two")]), \
                patch(DDL_TOOL[DBType.POSTGRES], return_value="DDL-OUT"):
            with self.assertLogs("dbagent.agents.sql_agent", level="WARNING"):
                output, _, _ = run_agent(
                    DBType.POSTGRES, POSTGRES_DSN, call, call, call, final_answer(), schema=plan("tool"),
                )
        self.assertEqual(tool_messages(output), ["MS", "DDL-OUT", "DDL-OUT"])
        self.assertEqual(output.schema_applied["chars"], 2)
        self.assertEqual(output.schema_applied["applied"], "mschema")
        self.assertEqual(output.schema_applied["fallback_reason"], "render_error: RuntimeError: one")

    def test_tool_placement_without_db_path_still_replaces_tool(self) -> None:
        # The tool takes db_path from its own arguments, so no db_path is needed up front.
        with patch(RENDERER[DBType.DUCKDB], return_value="M"):
            output, _, _ = run_agent(
                DBType.DUCKDB, None,
                tool_call("list_duckdb_tables", {"db_path": self.duck_db}), final_answer(),
                schema=plan("tool"),
            )
        self.assertEqual(tool_messages(output), ["M"])
        self.assertIsNone(output.schema_applied["fallback_reason"])


class ReturnPathTests(SchemaPlanTestCase):
    def test_schema_applied_is_in_every_return_path(self) -> None:
        list_call = tool_call("list_sqlite_tables", {"db_path": self.sqlite_db})
        cases = {
            "final_sql": dict(responses=(final_answer(),), config=AgentConfig()),
            "max_steps": dict(responses=(list_call,), config=AgentConfig(max_steps=2)),
            "stop_after_tools": dict(
                responses=(list_call,), config=AgentConfig(),
                run_kwargs={"stop_after_tools": lambda: "stopped"},
            ),
        }
        for name, case in cases.items():
            with self.subTest(path=name):
                output, _, _ = run_agent(
                    DBType.SQLITE, self.sqlite_db, *case["responses"],
                    config=case["config"], schema=plan("tool"), **case.get("run_kwargs", {}),
                )
                self.assertIsNotNone(output.schema_applied)
                self.assertEqual(output.schema_applied["placement"], "tool")
                json.dumps(output.to_dict(), default=str)
        self.assertEqual(output.final_text, "stopped")



@unittest.skipUnless(os.getenv(TEST_DSN_ENV) and dbtools.psycopg, f"set {TEST_DSN_ENV} to a scratch Postgres DSN")
class LivePostgresPromptTests(SchemaPlanTestCase):
    """Renders the whole database into the prompt from the task DSN alone."""

    def setUp(self) -> None:
        super().setUp()
        self.dsn = os.environ[TEST_DSN_ENV]
        self.schema = f"schema_plan_test_{uuid.uuid4().hex[:8]}"
        with dbtools.psycopg.connect(self.dsn, autocommit=True) as conn:
            conn.execute(f'CREATE SCHEMA "{self.schema}"')
            conn.execute(f'CREATE TABLE "{self.schema}".gadgets (id integer PRIMARY KEY, label text)')
            conn.execute(f"INSERT INTO \"{self.schema}\".gadgets VALUES (1, 'sprocket')")
        self.addCleanup(self.drop_schema)

    def drop_schema(self) -> None:
        with dbtools.psycopg.connect(self.dsn, autocommit=True) as conn:
            conn.execute(f'DROP SCHEMA "{self.schema}" CASCADE')

    def test_live_prompt_render(self) -> None:
        self.assertNotIn(dbtools.POSTGRES_DSN_ENV, os.environ)
        output, prompt, _ = run_agent(DBType.POSTGRES, self.dsn, schema=plan("prompt"))
        self.assertTrue(prompt.startswith(self.baseline_prompt(DBType.POSTGRES) + SCHEMA_HEADER))
        self.assertIn(f"# Table: {self.schema}.gadgets", prompt)
        self.assertIn("Examples: [sprocket]", prompt)
        self.assertEqual(output.schema_applied["applied"], "mschema")
        self.assertIsNone(output.schema_applied["fallback_reason"])
        self.assertNotIn(dbtools.POSTGRES_DSN_ENV, os.environ)

if __name__ == "__main__":
    unittest.main()
