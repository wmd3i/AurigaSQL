"""Capture the agent's system prompt and tool list through the real run() path.

``fixtures/agent_ddl_baseline.json`` was recorded with this module from the code
before the schema plan existed; ``test_agent_schema_plan`` compares the current
code (``schema=None``) against it. Regenerate only on purpose, from the
repository root::

    PYTHONPATH=backend:src:backend/tests python backend/tests/agent_baseline.py

Adapted from FangzhiLi/dbAgent#31 (tests/agent_baseline.py): AurigaSQL has no
yolo mode or workdir, and adds MySQL.
"""

from __future__ import annotations

import json
import sqlite3
import tempfile
from pathlib import Path
from typing import Any

from dbagent.agents.dbtools import DBType
from dbagent.agents.sql_agent import SQLAgent
from dbagent.config import AgentConfig
from dbagent.connectors.base import LLMResponse

FIXTURE = Path(__file__).parent / "fixtures" / "agent_ddl_baseline.json"
POSTGRES_DSN = "postgresql://x"
MYSQL_DSN = "mysql://x"


class RecordingConnector:
    """Fake connector: records the first call's messages/tools, then answers."""

    provider_name = "fake"
    model_name = "fake"

    def __init__(self, answer: str = "```sql\nSELECT 1\n```") -> None:
        self.answer = answer
        self.calls: list[tuple[list[dict[str, Any]], list[dict[str, Any]]]] = []

    def complete(self, messages, tools):
        self.calls.append(([dict(m) for m in messages], list(tools)))
        return LLMResponse(content=self.answer, finish_reason="stop",
                           raw_message={"role": "assistant", "content": self.answer})


def build_sqlite_db(root: Path) -> str:
    db = root / "demo.sqlite"
    with sqlite3.connect(db) as conn:
        conn.executescript(
            """
            CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, city TEXT);
            CREATE TABLE orders(id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id), total REAL);
            INSERT INTO customers VALUES (1, 'Ann', 'Oslo'), (2, 'Bo', 'Rome');
            INSERT INTO orders VALUES (10, 1, 9.5), (11, 2, 3.25);
            """
        )
    conn.close()
    return str(db)


def build_duckdb_db(root: Path) -> str:
    import duckdb

    db = root / "demo.duckdb"
    conn = duckdb.connect(str(db))
    try:
        conn.execute("CREATE TABLE customers(id INTEGER PRIMARY KEY, name VARCHAR, city VARCHAR)")
        conn.execute("CREATE TABLE orders(id INTEGER PRIMARY KEY, customer_id INTEGER, total DECIMAL(10,2))")
        conn.execute("INSERT INTO customers VALUES (1, 'Ann', 'Oslo'), (2, 'Bo', 'Rome')")
        conn.execute("INSERT INTO orders VALUES (10, 1, 9.5), (11, 2, 3.25)")
    finally:
        conn.close()
    return str(db)


def capture(db_type: DBType, db_path: str | None, root: Path, **run_kwargs) -> dict[str, Any]:
    """Run the agent for one turn and return its prompt (db paths normalised) and tools."""
    connector = RecordingConnector()
    SQLAgent(connector, AgentConfig()).run(prompt="question", db_type=db_type, db_path=db_path, **run_kwargs)
    messages, tools = connector.calls[0]
    return {
        "system_prompt": messages[0]["content"].replace(str(root), "<ROOT>"),
        "tool_names": [tool["function"]["name"] for tool in tools],
        "tool_descriptions": {tool["function"]["name"]: tool["function"]["description"] for tool in tools},
    }


def capture_all(root: Path, **run_kwargs) -> dict[str, Any]:
    """Every engine, keyed like the fixture."""
    dbs = {
        DBType.SQLITE: build_sqlite_db(root),
        DBType.DUCKDB: build_duckdb_db(root),
        DBType.POSTGRES: POSTGRES_DSN,
        DBType.MYSQL: MYSQL_DSN,
    }
    return {db_type.value: capture(db_type, db, root, **run_kwargs) for db_type, db in dbs.items()}


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        baseline = capture_all(Path(tmp))
    FIXTURE.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE.write_text(json.dumps(baseline, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {FIXTURE} ({len(baseline)} entries)")
