from __future__ import annotations

import json
import logging
import re
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable

logger = logging.getLogger(__name__)

_SQL_FENCE_RE = re.compile(r"```(?:sqlite|sql)?[ \t]*\n?(.*?)```", re.DOTALL | re.IGNORECASE)

from dbagent.agents import dbtools, mschema
from dbagent.agents.dbtools import (
    DBType,
    build_llm_tools,
    build_tool_handler_map,
    database_connection_scope,
    list_duckdb_tables,
    list_sqlite_tables,
)
from dbagent.agents.interaction_tools import (
    build_interaction_handlers,
    build_interaction_tool_schemas,
)
from dbagent.agents.trajectory import TrajectoryList
from dbagent.config import AgentConfig
from dbagent.connectors.base import LLMConnector, UsageStats


@dataclass(slots=True)
class AgentRunOutput:
    final_text: str
    final_sql: str
    trajectory: list[dict[str, Any]]
    llm_responses_path: str | None
    trajectory_path: str | None
    usage: UsageStats
    llm_call_count: int
    # What the caller-supplied schema plan actually produced (see
    # SQLAgent._apply_schema_plan); None when no plan was given.
    schema_applied: dict[str, Any] | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class SQLAgent:
    def __init__(self, connector: LLMConnector, config: AgentConfig) -> None:
        self.connector = connector
        self.config = config

    def run(
        self,
        *,
        prompt: str,
        db_type: DBType,
        db_path: str | None,
        log_dir: Path | None = None,
        task_id: str | None = None,
        kb_entries: list[dict[str, Any]] | None = None,
        column_meanings: dict[str, str] | None = None,
        resume_messages: list[dict[str, Any]] | None = None,
        ipc_dir: str | None = None,
        ask_callback: Callable[[str], str] | None = None,
        on_trajectory_item: Callable[[dict[str, Any]], None] | None = None,
        on_progress: Callable[[str, str | None], None] | None = None,
        enable_writes: bool = False,
        stop_after_tools: Callable[[], str | None] | None = None,
        schema: dict[str, Any] | None = None,
    ) -> AgentRunOutput:
        """``stop_after_tools`` is checked after each batch of tool calls. When it returns text,
        the run ends there with that text as the closing assistant message, without another model call.

        ``schema`` is an optional M-Schema plan (see ``_apply_schema_plan``); without one the
        prompt carries the default DDL schema section."""
        tool_handler_map = build_tool_handler_map()
        # Product interaction tools are optional: knowledge appears only when a
        # datasource ships metadata, while ask is available whenever the frontend
        # IPC bridge is active.
        extra_tools: list[dict[str, Any]] | None = None
        has_kb = bool(kb_entries)
        has_column_meanings = bool(column_meanings)
        has_ask = bool(ipc_dir) or ask_callback is not None
        has_writes = bool(enable_writes and ipc_dir)
        if has_kb or has_column_meanings or has_ask or has_writes:
            extra_tools = build_interaction_tool_schemas(
                include_ask=has_ask,
                include_column_meanings=has_column_meanings,
                include_knowledge=has_kb,
                include_writes=has_writes,
            )
            tool_handler_map.update(
                build_interaction_handlers(
                    kb_entries, column_meanings, ipc_dir, ask_callback,
                    include_writes=has_writes,
                )
            )
        tools = build_llm_tools(db_type=db_type, extra_tools=extra_tools)
        schema_applied, schema_reader = self._apply_schema_plan(
            db_type, db_path, schema, tools, tool_handler_map, resumed=bool(resume_messages)
        )
        system_prompt = self._build_system_prompt(
            db_type=db_type,
            db_path=db_path,
            on_progress=on_progress,
            schema_reader=schema_reader,
        )
        trajectory_path = str(log_dir / "trajectory.json") if log_dir else None
        llm_responses_path = str(log_dir / "llm_responses.jsonl") if log_dir else None
        trajectory = TrajectoryList(trajectory_path)
        if resume_messages:
            # Continue the same product conversation: replay the prior messages,
            # then append the newest user turn.
            trajectory.extend(resume_messages)
            trajectory.append({"role": "user", "content": prompt})
        else:
            trajectory.extend([
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": prompt},
            ])
        total_usage = UsageStats()
        turn = 0
        logger.info(
            "agent_started task_id=%s db_type=%s prompt_chars=%d tool_count=%d",
            task_id, db_type.value, len(prompt), len(tools),
        )

        while self.config.max_steps is None or turn < self.config.max_steps:
            turn += 1
            logger.info("llm_call_started task_id=%s turn=%d model=%s message_count=%d tool_count=%d", task_id, turn, self.connector.model_name, len(trajectory), len(tools))
            llm_t0 = time.monotonic()
            if on_progress:
                on_progress("waiting_for_model", None)
            response = self.connector.complete(
                messages=trajectory,
                tools=tools,
            )
            llm_duration = time.monotonic() - llm_t0
            self._add_usage(total_usage, response.usage)
            logger.info("llm_call_finished task_id=%s turn=%d duration_secs=%.2f finish_reason=%s prompt_tokens=%s completion_tokens=%s total_tokens=%s", task_id, turn, llm_duration, response.finish_reason, response.usage.prompt_tokens, response.usage.completion_tokens, response.usage.total_tokens)
            if llm_responses_path:
                with open(llm_responses_path, "a", encoding="utf-8") as handle:
                    handle.write(json.dumps(response.raw_response, ensure_ascii=False) + "\n")
                logger.info("llm_response_saved task_id=%s turn=%d file=%s", task_id, turn, Path(llm_responses_path).name)

            trajectory.append(response.raw_message)
            if on_trajectory_item:
                on_trajectory_item(response.raw_message)
            tool_calls = response.tool_calls

            if response.finish_reason != "tool_calls" and not tool_calls:
                final_text = response.content or ""
                if trajectory_path:
                    Path(trajectory_path).write_text(
                        json.dumps(trajectory, indent=2, ensure_ascii=False),
                        encoding="utf-8",
                    )
                    logger.info("trajectory_saved task_id=%s file=%s", task_id, Path(trajectory_path).name)
                final_sql = self._extract_sql(final_text)
                logger.info("agent_finished task_id=%s turns=%d final_text_chars=%d final_sql_chars=%d", task_id, turn, len(final_text), len(final_sql))
                return AgentRunOutput(
                    final_text=final_text,
                    final_sql=final_sql,
                    trajectory=trajectory,
                    llm_responses_path=llm_responses_path,
                    trajectory_path=trajectory_path,
                    usage=total_usage,
                    llm_call_count=turn,
                    schema_applied=schema_applied,
                )

            handled_any = False
            for block in tool_calls:
                if block.get("type") != "function":
                    continue
                handled_any = True
                function_info = block.get("function", {})
                tool_name = function_info.get("name")
                raw_arguments = function_info.get("arguments") or "{}"
                handler = tool_handler_map.get(tool_name)
                logger.info("tool_call_started task_id=%s turn=%d tool=%s", task_id, turn, tool_name)
                tool_t0 = time.monotonic()
                try:
                    args = json.loads(raw_arguments)
                    tool_response = handler(**args) if handler else f"Error: unknown tool {tool_name}"
                except Exception as exc:
                    tool_response = f"Error: invalid tool arguments for {tool_name}: {exc}"
                    error = type(exc).__name__ if ask_callback is not None else str(exc)
                    logger.warning("tool_call_exception task_id=%s turn=%d tool=%s error=%s", task_id, turn, tool_name, error)
                tool_status = "error" if str(tool_response).startswith("Error:") else "success"
                logger.info("tool_call_finished task_id=%s turn=%d tool=%s status=%s duration_secs=%.2f output_chars=%d", task_id, turn, tool_name, tool_status, time.monotonic() - tool_t0, len(str(tool_response)))
                tool_item = {
                    "tool_call_id": block.get("id"),
                    "role": "tool",
                    "name": tool_name,
                    "content": tool_response,
                }
                trajectory.append(tool_item)
                if on_trajectory_item:
                    on_trajectory_item(tool_item)

            if not handled_any:
                logger.warning("no_executable_tool_calls task_id=%s turn=%d finish_reason=tool_calls", task_id, turn)

            closing = stop_after_tools() if stop_after_tools else None
            if closing is not None:
                closing_item = {"role": "assistant", "content": closing}
                trajectory.append(closing_item)
                if on_trajectory_item:
                    on_trajectory_item(closing_item)
                if trajectory_path:
                    Path(trajectory_path).write_text(
                        json.dumps(trajectory, indent=2, ensure_ascii=False),
                        encoding="utf-8",
                    )
                logger.info("agent_stopped_after_tools task_id=%s turns=%d", task_id, turn)
                return AgentRunOutput(
                    final_text=closing,
                    final_sql="",
                    trajectory=trajectory,
                    llm_responses_path=llm_responses_path,
                    trajectory_path=trajectory_path,
                    usage=total_usage,
                    llm_call_count=turn,
                    schema_applied=schema_applied,
                )

        if trajectory_path:
            Path(trajectory_path).write_text(
                json.dumps(trajectory, indent=2, ensure_ascii=False),
                encoding="utf-8",
            )
            logger.info("trajectory_saved task_id=%s file=%s", task_id, Path(trajectory_path).name)
        logger.warning(
            "agent_stopped_max_steps task_id=%s turns=%d max_steps=%d",
            task_id,
            turn,
            self.config.max_steps,
        )
        return AgentRunOutput(
            final_text="",
            final_sql="",
            trajectory=trajectory,
            llm_responses_path=llm_responses_path,
            trajectory_path=trajectory_path,
            usage=total_usage,
            llm_call_count=turn,
            schema_applied=schema_applied,
        )

    def _build_system_prompt(
        self,
        db_type: DBType,
        db_path: str | None,
        on_progress: Callable[[str, str | None], None] | None = None,
        schema_reader: Callable[[str], str | None] | None = None,
    ) -> str:
        """``schema_reader`` replaces the default schema section (DDL for SQLite and
        DuckDB, none for Postgres and MySQL) when given; it may return None or an empty
        string for "no schema section"."""
        def inspect_schema(reader: Callable[[str], str | None], path: str) -> str:
            if on_progress:
                on_progress("reading_schema", None)
            try:
                schema = reader(path) or ""
                # The database readers return errors as text for tool callers.
                # A prompt must never treat that text as a successfully read schema.
                if schema.lstrip().startswith("Error fetching "):
                    raise RuntimeError(schema)
            except Exception as exc:
                detail = f"Database schema inspection failed: {exc}"
                if on_progress:
                    on_progress("schema_failed", detail)
                raise RuntimeError(detail) from exc
            if on_progress:
                on_progress("schema_ready", schema)
            return schema

        base = (
            "You are a SQL agent. "
            "You have access to SQL tools for schema inspection, sampling, read-only queries, EXPLAIN plans, and SQL validation. "
        )
        if self.config.max_steps is None:
            base += "Use as many iterations as needed before returning the final answer. "
        else:
            base += f"The maximum number of steps you can take is {self.config.max_steps}. "
        if db_type == DBType.SQLITE:
            base += (
                "Ground your filters in the actual data: before filtering on a string or date value, check how it "
                "is really stored in the column. Do not assume the question's wording matches the stored form. "
                "Before giving the final answer, verify your SQL by executing it with run_sqlite_readonly and "
                "inspecting the returned rows: confirm the result actually answers the question. "
                "An empty or surprising result usually means a wrong assumption in your choice of tables, joins, "
                "or filter literals -- re-check those first. "
                "You may use validate_sqlite_query as a final syntax check, but executing the query is the real test. "
                "Answer exactly what is asked -- no more, no less: do not add information, transformations, or "
                "conditions the question did not request, and do not omit anything it did. "
                "Unless asked to transform them, return values as they appear in the database. "
                "When in doubt, stay closer to the literal question. "
                "As a final audit before answering, re-read the question and check your SELECT list: every column "
                "you return is one the question asks for, and nothing it asks for is missing. "
                "The final answer must contain only one SQL query in a single fenced code block like ```sql ... ```, with no explanation before or after it. "
            )
        elif db_type == DBType.DUCKDB:
            base += (
                "Before giving the final answer for a DuckDB task, always validate the final SQL with the validate_duckdb_query tool. "
                "If validation fails, revise the SQL and validate again. "
                "The final answer must contain only one SQL query in a single fenced code block like ```sql ... ```, with no explanation before or after it. "
            )
        elif db_type == DBType.POSTGRES:
            base += (
                "For a PostgreSQL task, test your query before finalizing it: run it with run_postgres_readonly to confirm the results look "
                "correct, and validate it with validate_postgres_query, which resolves every table/column reference against the live schema "
                "and catches mistakes like double-quoting a mixed-case identifier (e.g. \"SiteTie\") when the real column is stored lowercase "
                "(sitetie). Always run and validate the final SQL before answering; if either reports an error or an unexpected result, revise "
                "the SQL and check again. "
            )
        elif db_type == DBType.MYSQL:
            base += (
                "For a MySQL task, test your query before finalizing it: run it with run_mysql_readonly to confirm the results look correct, "
                "and validate it with validate_mysql_query, which resolves table/column references against the live schema using EXPLAIN. "
                "Always run and validate the final SQL before answering; if either reports an error or an unexpected result, revise the SQL "
                "and check again. "
            )
        reader = schema_reader or self._ddl_schema_reader(db_type)
        if db_path and reader is not None:
            schema_text = inspect_schema(reader, db_path)
            if schema_text:
                base += f"\n\nDatabase schema:\n{schema_text}"
        return base

    @staticmethod
    def _ddl_schema_reader(db_type: DBType) -> Callable[[str], str] | None:
        """The default schema section: DDL for file databases, none for server databases."""
        # Looked up at call time so tests can patch the module-level readers.
        if db_type == DBType.SQLITE:
            return list_sqlite_tables
        if db_type == DBType.DUCKDB:
            return list_duckdb_tables
        return None

    @staticmethod
    def _apply_schema_plan(
        db_type: DBType,
        db_path: str | None,
        schema: dict[str, Any] | None,
        tools: list[dict[str, Any]],
        handlers: dict[str, Any],
        resumed: bool = False,
    ) -> tuple[dict[str, Any] | None, Callable[[str], str | None] | None]:
        """Apply a caller-supplied M-Schema plan.

        Returns ``(schema_applied, schema_reader)``. ``schema_reader`` renders the
        prompt's schema section, or is None to keep the default DDL section; the
        prompt builder runs it inside its schema-inspection step, so progress events
        and the stop-on-unreadable-schema rule apply to it as well. It falls back to
        DDL when M-Schema fails, is too large or is empty.
        With ``placement == "tool"`` the schema tool's handler and description are
        replaced in place (names unchanged) and ``schema_applied`` is filled in by
        the first call. ``resumed`` (a follow-up turn replaying an earlier
        conversation) skips the prompt rendering the model would never see and
        reports neutral values (``chars`` 0).
        """
        if schema is None:
            return None, None
        descriptions = schema.get("descriptions")
        if schema.get("descriptions_source") == "file":
            descriptions_source = "file"
        elif db_type == DBType.SQLITE and db_path and (Path(db_path).parent / "database_description").is_dir():
            descriptions_source = "adjacent"
        else:
            descriptions_source = "none"
        applied: dict[str, Any] = {
            "requested": schema.get("format", "mschema"),
            "applied": "mschema",
            "placement": schema.get("placement"),
            "descriptions_source": descriptions_source,
            "fallback_reason": None,
            "chars": 0,
        }
        if db_type not in (DBType.SQLITE, DBType.DUCKDB, DBType.POSTGRES):
            # M-Schema has no renderer for this engine (MySQL); keep the default tools and prompt.
            applied.update(applied="none", fallback_reason="unsupported_db_type")
            logger.warning("mschema_unsupported_db_type db_type=%s", db_type.value)
            return applied, None

        if applied["placement"] == "tool":
            # Distinguishes "M-Schema tool offered but never called" (0) from a real render.
            applied["tool_calls"] = 0
            if db_type == DBType.SQLITE:
                tool_name, description = "list_sqlite_tables", mschema.SQLITE_MSCHEMA_TOOL_DESCRIPTION
                render = lambda **kw: mschema.render_sqlite_db(kw["db_path"], descriptions=descriptions)
                fallback = lambda **kw: dbtools.list_sqlite_tables(kw["db_path"])
            elif db_type == DBType.DUCKDB:
                tool_name, description = "list_duckdb_tables", mschema.DUCKDB_MSCHEMA_TOOL_DESCRIPTION
                render = lambda **kw: mschema.render_duckdb_db(kw["db_path"], descriptions=descriptions)
                fallback = lambda **kw: dbtools.list_duckdb_tables(kw["db_path"])
            else:
                tool_name, description = "describe_postgres_table", mschema.POSTGRES_MSCHEMA_TOOL_DESCRIPTION
                render = lambda **kw: mschema.render_postgres_table(
                    kw["table_name"], kw.get("schema"), descriptions=descriptions
                )
                fallback = lambda **kw: dbtools.describe_postgres_table(kw["table_name"], kw.get("schema"))
            calls = 0
            # sqlite/duckdb renderers return "Error..." strings on failure; for
            # Postgres an "Error: ..." string is a genuine per-table answer.
            error_string_is_failure = db_type != DBType.POSTGRES

            def handler(**kw: Any) -> str:
                nonlocal calls
                calls += 1
                applied["tool_calls"] = calls
                try:
                    output, reason = render(**kw), None
                    if error_string_is_failure and isinstance(output, str) and output.startswith("Error"):
                        reason = f"render_error: {output}"
                        logger.warning("mschema_tool_failed_fallback_to_ddl tool=%s error=%s", tool_name, output)
                        output = fallback(**kw)
                except Exception as exc:
                    reason = f"render_error: {type(exc).__name__}: {exc}"
                    logger.warning("mschema_tool_failed_fallback_to_ddl tool=%s error=%s", tool_name, exc)
                    output = fallback(**kw)
                if applied["fallback_reason"] is None:
                    applied["fallback_reason"] = reason
                if calls == 1:
                    applied["chars"] = len(str(output))
                    if reason is not None:
                        applied["applied"] = "ddl"
                return output

            handlers[tool_name] = handler
            for index, tool in enumerate(tools):
                if tool.get("function", {}).get("name") == tool_name:
                    tools[index] = {**tool, "function": {**tool["function"], "description": description}}
            return applied, None

        # placement == "prompt": whole-database M-Schema in the system prompt.
        if resumed:
            return applied, None
        if not db_path:
            applied.update(applied="none", fallback_reason="no_db_path")
            logger.warning("mschema_skipped_no_db_path db_type=%s", db_type.value)
            return applied, None

        def read(path: str) -> str | None:
            rendered = ""
            try:
                if db_type == DBType.SQLITE:
                    rendered = mschema.render_sqlite_db(path, descriptions=descriptions)
                elif db_type == DBType.DUCKDB:
                    rendered = mschema.render_duckdb_db(path, descriptions=descriptions)
                else:
                    # path is the task DSN. Bind it for this render only: a process-wide
                    # POSTGRES_DSN would leak across concurrent chats.
                    with database_connection_scope(DBType.POSTGRES, path):
                        rendered = mschema.render_postgres_db(descriptions=descriptions)
            except Exception as exc:
                reason = f"render_error: {type(exc).__name__}: {exc}"
            else:
                if rendered.startswith("Error"):
                    reason = f"render_error: {rendered}"
                elif not rendered.strip():
                    reason = "empty_schema"  # nothing to show; never emit an empty schema section
                elif len(rendered) > mschema.MSCHEMA_PROMPT_MAX_CHARS:
                    reason = "too_large"
                else:
                    applied["chars"] = len(rendered)
                    return rendered
            if reason == "too_large":
                logger.warning(
                    "mschema_too_large_fallback_to_ddl db=%s chars=%d max_chars=%d",
                    path, len(rendered), mschema.MSCHEMA_PROMPT_MAX_CHARS,
                )
            else:
                logger.warning("mschema_failed_fallback_to_ddl db=%s error=%s", path, reason)
            # An unreadable DDL fallback still stops the run in the prompt builder.
            ddl_reader = SQLAgent._ddl_schema_reader(db_type)
            ddl = ddl_reader(path) if ddl_reader else None
            applied.update(applied="ddl" if ddl else "none", fallback_reason=reason, chars=len(ddl or ""))
            return ddl

        return applied, read

    @staticmethod
    def _sum_usage(usages: list[UsageStats]) -> UsageStats:
        total = UsageStats()
        for field in ("prompt_tokens", "completion_tokens", "reasoning_tokens", "total_tokens"):
            values = [getattr(usage, field) for usage in usages if getattr(usage, field) is not None]
            if values:
                setattr(total, field, sum(values))
        return total

    @staticmethod
    def _extract_sql(text: str) -> str:
        # Models often add a sentence before the ```sql block despite being told not to;
        # take the last fenced block so that prose never reaches the executed SQL.
        blocks = [block.strip() for block in _SQL_FENCE_RE.findall(text) if block.strip()]
        if blocks:
            return blocks[-1]
        return text.replace("```sql", "").replace("```", "").strip()

    @staticmethod
    def _add_usage(total: UsageStats, usage: UsageStats) -> None:
        for field in ("prompt_tokens", "completion_tokens", "reasoning_tokens", "total_tokens"):
            value = getattr(usage, field)
            if value is None:
                continue
            current = getattr(total, field)
            setattr(total, field, value if current is None else current + value)
