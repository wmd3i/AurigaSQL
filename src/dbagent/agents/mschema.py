"""Read-only schema renderers, compatible with the XiYan M-Schema text format.

SQLite: the whole database from the live schema, sample rows, and (by default)
adjacent public database_description CSVs. PostgreSQL: one table or the whole
database from the live catalog and sample rows. Callers may pass ``descriptions``
explicitly instead of reading adjacent CSVs.

Benchmark questions, reference SQL, and previous answers are never inputs.
"""
from __future__ import annotations

import csv
import io
import json
import logging
import re
import time
from pathlib import Path

from dbagent.agents import dbtools
from dbagent.agents.dbtools import _connect_readonly

logger = logging.getLogger(__name__)

# table name -> column name (casefold) -> CSV row (column_name, column_description, value_description)
Descriptions = dict[str, dict[str, dict[str, str]]]

# Whole-database M-Schema longer than this is not put in the system prompt; the
# agent falls back to the DDL section. Above the largest BIRD dev database.
MSCHEMA_PROMPT_MAX_CHARS = 100_000

SQLITE_MSCHEMA_TOOL_DESCRIPTION = (
    "Describe every table in the SQLite database in M-Schema format: column types, "
    "primary keys, foreign keys, column descriptions when available, and up to 3 "
    "example values per column."
)

DUCKDB_MSCHEMA_TOOL_DESCRIPTION = (
    "Describe every table and view in the DuckDB database in M-Schema format: column "
    "types, primary keys, foreign keys, and up to 3 example values per column."
)


def _quote(identifier: str) -> str:
    return '"' + identifier.replace('"', '""') + '"'


def load_description_csv(path: Path) -> dict[str, dict[str, str]]:
    if not path.is_file():
        return {}
    raw = path.read_bytes()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.decode("cp1252", errors="replace")
    descriptions = {}
    for row in csv.DictReader(io.StringIO(text)):
        clean = {
            key.strip().lower(): " ".join(value.split())
            for key, value in row.items()
            if key and isinstance(value, str)
        }
        name = clean.get("original_column_name") or clean.get("column_name")
        if name:
            descriptions[name.casefold()] = clean
    return descriptions


def _format_examples(values: list, sql_type: str, limit: int) -> list[str]:
    if any("http://" in str(value) or "https://" in str(value) for value in values):
        return []
    examples = [str(value) for value in values if value is not None and str(value)][:limit]
    if sql_type in ("DATE", "TIME", "DATETIME", "TIMESTAMP"):
        return examples[:1]
    if any(len(value) > 100 for value in examples):
        return []
    if any(len(value) > 50 for value in examples):
        return examples[:1]
    return examples


def render_sqlite_db(
    db_path: str, *, descriptions: Descriptions | None = None, sample_rows: int = 3
) -> str:
    """Render every user table/view with descriptions, examples, and key links.

    The original SQL identifiers are retained. CSV metadata enriches their
    descriptions; it never renames columns or supplies a query answer. With
    ``descriptions=None`` the adjacent ``database_description/<table>.csv`` files
    are read; otherwise only the given descriptions are used.
    """
    if not 0 <= sample_rows <= 10:
        raise ValueError("sample_rows must be between 0 and 10")
    path = Path(db_path)
    output = [f"【DB_ID】 {path.stem}", "【Schema】"]
    foreign_keys = []
    conn = _connect_readonly(db_path)
    deadline = time.monotonic() + 30
    conn.set_progress_handler(lambda: int(time.monotonic() > deadline), 10000)
    try:
        objects = conn.execute(
            "SELECT name, type, sql FROM sqlite_master "
            "WHERE type IN ('table', 'view') AND substr(name, 1, 7) != 'sqlite_' "
            "ORDER BY name"
        ).fetchall()
        columns_by_table = {}
        for table, kind, ddl in objects:
            columns_by_table[table] = [
                col for col in conn.execute(f"PRAGMA table_xinfo({_quote(table)})")
                if col[6] != 1  # Keep generated columns, omit virtual-table internals.
            ]
        table_by_ci = {name.casefold(): name for name in columns_by_table}
        description_dir = path.parent / "database_description"
        for table, kind, _ in objects:
            field_lines = []
            columns = columns_by_table[table]
            if descriptions is None:
                table_descriptions = load_description_csv(description_dir / f"{table}.csv")
            else:
                table_descriptions = descriptions.get(table, {})
            rows = []
            if sample_rows and columns:
                try:
                    selected = ", ".join(_quote(col[1]) for col in columns)
                    rows = conn.execute(
                        f"SELECT {selected} FROM {_quote(table)} LIMIT ?", (sample_rows,)
                    ).fetchall()
                except Exception as exc:
                    # A broken view must not hide its schema or other tables.
                    logger.warning("schema_samples_unavailable table=%s error=%s", table, exc)
            for position, col in enumerate(columns):
                _, name, sql_type, not_null, default, primary_key, _ = col
                description = table_descriptions.get(name.casefold(), {})
                label = description.get("column_name", "")
                comment = description.get("column_description", "")
                if label and label.casefold() not in (name.casefold(), comment.casefold()):
                    comment = f"{label}; {comment}".strip("; ")
                examples = []
                for row in rows:
                    value = row[position]
                    if value is None or isinstance(value, (bytes, bytearray, memoryview)):
                        continue
                    if isinstance(value, str):
                        value = value.replace("\r", " ").replace("\n", " ")[:120]
                    if value not in examples:
                        examples.append(value)
                field_type = (sql_type or "UNKNOWN").split("(")[0]
                parts = [f"{name}:{field_type.upper()}"]
                if comment:
                    parts.append(comment.strip())
                if primary_key:
                    parts.append("Primary Key")
                rendered_examples = _format_examples(examples, field_type, sample_rows)
                if rendered_examples:
                    parts.append(f"Examples: [{', '.join(rendered_examples)}]")
                if description.get("value_description"):
                    parts.append(description["value_description"].replace("\n", ""))
                field_lines.append(f"({', '.join(parts)})")
            output.extend([f"# Table: {table}", "[", ",\n".join(field_lines), "]"])
            if kind == "table":
                for fk in conn.execute(f"PRAGMA foreign_key_list({_quote(table)})"):
                    _, sequence, target, source_col, target_col, *_ = fk
                    target = table_by_ci.get(target.casefold())
                    if target is None:
                        continue
                    if target_col is None:
                        primary = sorted(
                            (c for c in columns_by_table.get(target, []) if c[5]),
                            key=lambda c: c[5],
                        )
                        target_col = primary[sequence][1] if sequence < len(primary) else None
                    if target_col is not None:
                        foreign_keys.append((table, source_col, target, target_col))
        if foreign_keys:
            output.append("【Foreign keys】")
            output.extend(
                f"{table}.{source}={target}.{column}"
                for table, source, target, column in foreign_keys
                if target in columns_by_table
            )
        return "\n".join(output)
    finally:
        conn.close()



# ---------------------------------------------------------------------------
# PostgreSQL (BIRD-Interact-a)
# ---------------------------------------------------------------------------

POSTGRES_MSCHEMA_TOOL_DESCRIPTION = (
    "Describe a PostgreSQL table in M-Schema format: column types, primary key, "
    "foreign keys to and from the table, and up to 3 example values per column."
)

_PG_TABLE_SQL = """
SELECT c.oid, n.nspname, c.relname
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relname = %s
  AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND (%s::text IS NULL OR n.nspname = %s::text)
ORDER BY (n.nspname = 'public') DESC, n.nspname
LIMIT 1
"""

_PG_ALL_TABLES_SQL = """
SELECT c.oid, n.nspname, c.relname
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg\\_toast%'
  AND n.nspname NOT LIKE 'pg\\_temp\\_%'
ORDER BY n.nspname, c.relname
"""

_PG_COLUMNS_SQL = """
SELECT a.attname, format_type(a.atttypid, a.atttypmod)
FROM pg_attribute a
WHERE a.attrelid = %s AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum
"""

_PG_PRIMARY_KEY_SQL = """
SELECT a.attname
FROM pg_index i
JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
WHERE i.indrelid = %s AND i.indisprimary
"""

# Foreign keys in both directions, one row per column pair of a (possibly
# composite) constraint.
_PG_FOREIGN_KEYS_SQL = """
SELECT src_ns.nspname, src.relname, sa.attname, dst_ns.nspname, dst.relname, da.attname
FROM pg_constraint con
CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(src_att, dst_att, ord)
JOIN pg_class src ON src.oid = con.conrelid
JOIN pg_namespace src_ns ON src_ns.oid = src.relnamespace
JOIN pg_class dst ON dst.oid = con.confrelid
JOIN pg_namespace dst_ns ON dst_ns.oid = dst.relnamespace
JOIN pg_attribute sa ON sa.attrelid = con.conrelid AND sa.attnum = k.src_att
JOIN pg_attribute da ON da.attrelid = con.confrelid AND da.attnum = k.dst_att
WHERE con.contype = 'f' AND (con.conrelid = %s OR con.confrelid = %s)
ORDER BY src.relname, con.conname, k.ord
"""


def _strip_type_params(sql_type: str) -> str:
    return re.sub(r"\(.*?\)", "", sql_type).strip().upper()


def _pg_label(schema: str, table: str) -> str:
    return table if schema == "public" else f"{schema}.{table}"


def _pg_example_value(value):
    """Normalize one sampled value the way the SQLite renderer does, or None to skip it."""
    if value is None or isinstance(value, (bytes, bytearray, memoryview)):
        return None
    if isinstance(value, (dict, list)):
        value = json.dumps(value, ensure_ascii=False, default=str)
    if isinstance(value, str):
        value = value.replace("\r", " ").replace("\n", " ")[:120]
    return value


def render_postgres_table_text(
    table_label: str,
    columns: list[tuple[str, str]],
    primary_keys: set[str],
    rows: list[tuple],
    foreign_keys: list[tuple[str, str, str, str]],
    *,
    descriptions: dict[str, dict[str, str]] | None = None,
    sample_rows: int = 3,
    normalize_type=None,
) -> str:
    """Render one table as an M-Schema block (pure function).

    ``normalize_type`` maps a raw type string to the displayed (upper-case)
    type; the default drops any parenthesised suffix, as Postgres needs.

    ``columns`` is ``(name, format_type)`` in table order, ``rows`` are sampled
    rows aligned with ``columns``, ``foreign_keys`` is
    ``(source_table, source_column, target_table, target_column)``, and
    ``descriptions`` maps column name (casefold) to a CSV row.
    """
    descriptions = descriptions or {}
    field_lines = []
    for position, (name, pg_type) in enumerate(columns):
        # "character varying(40)" -> "CHARACTER VARYING", like the SQLite
        # renderer drops the length/precision suffix.
        field_type = (normalize_type or _strip_type_params)(pg_type or "UNKNOWN")
        description = descriptions.get(name.casefold(), {})
        label = description.get("column_name", "")
        comment = description.get("column_description", "")
        if label and label.casefold() not in (name.casefold(), comment.casefold()):
            comment = f"{label}; {comment}".strip("; ")
        examples = []
        for row in rows:
            value = _pg_example_value(row[position])
            if field_type == "CHARACTER" and isinstance(value, str):
                # character(n) is blank-padded on read and the padding is
                # insignificant in comparisons; showing it only adds noise.
                value = value.rstrip(" ")
            if value is not None and value not in examples:
                examples.append(value)
        parts = [f"{name}:{field_type}"]
        if comment:
            parts.append(comment.strip())
        if name in primary_keys:
            parts.append("Primary Key")
        # _format_examples keeps one example for temporal types; Postgres spells
        # them "timestamp without time zone" etc.
        base_type = re.split(r"[ (\[]", field_type, maxsplit=1)[0]
        rendered_examples = _format_examples(examples, base_type, sample_rows)
        if rendered_examples:
            parts.append(f"Examples: [{', '.join(rendered_examples)}]")
        if description.get("value_description"):
            parts.append(description["value_description"].replace("\n", ""))
        field_lines.append(f"({', '.join(parts)})")
    output = [f"# Table: {table_label}", "[", ",\n".join(field_lines), "]"]
    if foreign_keys:
        output.append("【Foreign keys】")
        output.extend(
            f"{source}.{source_col}={target}.{target_col}"
            for source, source_col, target, target_col in foreign_keys
        )
    return "\n".join(output)


def _fetch_postgres_table(conn, cur, oid, schema: str, table: str, sample_rows: int):
    """Return ``(columns, primary_keys, foreign_keys, rows)`` for one table oid."""
    cur.execute(_PG_COLUMNS_SQL, (oid,))
    columns = [(name, pg_type) for name, pg_type in cur.fetchall()]
    cur.execute(_PG_PRIMARY_KEY_SQL, (oid,))
    primary_keys = {row[0] for row in cur.fetchall()}
    cur.execute(_PG_FOREIGN_KEYS_SQL, (oid, oid))
    foreign_keys = [
        (_pg_label(src_ns, src), src_col, _pg_label(dst_ns, dst), dst_col)
        for src_ns, src, src_col, dst_ns, dst, dst_col in cur.fetchall()
    ]
    rows = []
    if sample_rows and columns:
        selected = dbtools.pg_sql.SQL(", ").join(
            dbtools.pg_sql.Identifier(name) for name, _ in columns
        )
        query = dbtools.pg_sql.SQL("SELECT {} FROM {} LIMIT %s").format(
            selected, dbtools.pg_sql.Identifier(schema, table)
        )
        try:
            # A savepoint keeps a failed sample query from aborting the
            # surrounding transaction (and the rest of the render).
            with conn.transaction():
                cur.execute(query, (sample_rows,))
                rows = cur.fetchall()
        except Exception as exc:
            # A broken view must not hide its schema.
            logger.warning("schema_samples_unavailable table=%s error=%s", table, exc)
    return columns, primary_keys, foreign_keys, rows


def render_postgres_table(
    table_name: str,
    schema: str | None = None,
    *,
    descriptions: Descriptions | None = None,
    sample_rows: int = 3,
) -> str:
    """Query the live catalog for one table and render it as M-Schema.

    Returns an ``Error: ...`` string for a bad or unknown table, matching
    describe_postgres_table. Other failures raise so the caller can fall back.
    """
    if not 0 <= sample_rows <= 10:
        raise ValueError("sample_rows must be between 0 and 10")
    try:
        schema_name, table = dbtools._parse_table_ref(table_name, schema)
    except ValueError as exc:
        return f"Error: {exc}"
    with dbtools.connect_postgres() as conn:
        with conn.cursor() as cur:
            cur.execute(dbtools._postgres_timeout_sql())
            cur.execute(_PG_TABLE_SQL, (table, schema_name, schema_name))
            found = cur.fetchone()
            if found is None:
                return f"Error: table not found: {dbtools._table_label(schema_name, table)}"
            oid, resolved_schema, resolved_table = found
            columns, primary_keys, foreign_keys, rows = _fetch_postgres_table(
                conn, cur, oid, resolved_schema, resolved_table, sample_rows
            )
    return render_postgres_table_text(
        _pg_label(resolved_schema, resolved_table),
        columns,
        primary_keys,
        rows,
        foreign_keys,
        descriptions=(descriptions or {}).get(resolved_table),
        sample_rows=sample_rows,
    )


def render_postgres_db(
    *, descriptions: Descriptions | None = None, sample_rows: int = 3
) -> str:
    """Render every user table as M-Schema blocks plus one deduplicated FK section."""
    if not 0 <= sample_rows <= 10:
        raise ValueError("sample_rows must be between 0 and 10")
    blocks: list[str] = []
    foreign_keys: dict[tuple[str, str, str, str], None] = {}  # ordered set
    with dbtools.connect_postgres() as conn:
        with conn.cursor() as cur:
            cur.execute(dbtools._postgres_timeout_sql())
            cur.execute(_PG_ALL_TABLES_SQL)
            tables = cur.fetchall()
            for oid, schema_name, table in tables:
                columns, primary_keys, fks, rows = _fetch_postgres_table(
                    conn, cur, oid, schema_name, table, sample_rows
                )
                foreign_keys.update(dict.fromkeys(fks))
                blocks.append(
                    render_postgres_table_text(
                        _pg_label(schema_name, table),
                        columns,
                        primary_keys,
                        rows,
                        [],
                        descriptions=(descriptions or {}).get(table),
                        sample_rows=sample_rows,
                    )
                )
    if foreign_keys:
        blocks.append(
            "\n".join(
                ["【Foreign keys】"]
                + [f"{s}.{sc}={t}.{tc}" for s, sc, t, tc in foreign_keys]
            )
        )
    return "\n\n".join(blocks)


# ---------------------------------------------------------------------------
# DuckDB (Spider2-DBT)
# ---------------------------------------------------------------------------

_DUCKDB_TABLES_SQL = """
SELECT table_schema, table_name
FROM information_schema.tables
WHERE table_schema NOT IN ('information_schema', 'pg_catalog')
  AND table_type IN ('BASE TABLE', 'VIEW')
ORDER BY table_schema, table_name
"""

_DUCKDB_COLUMNS_SQL = """
SELECT column_name, data_type
FROM information_schema.columns
WHERE table_schema = ? AND table_name = ?
ORDER BY ordinal_position
"""

_DUCKDB_CONSTRAINTS_SQL = """
SELECT schema_name, table_name, constraint_type, constraint_column_names,
       referenced_table, referenced_column_names
FROM duckdb_constraints()
WHERE constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY')
ORDER BY schema_name, table_name, constraint_index
"""


_DUCKDB_NESTED_TYPE = re.compile(r"^(STRUCT|MAP|UNION)\b", re.IGNORECASE)


def _duckdb_display_type(sql_type: str) -> str:
    """Keep nested type structure; drop only scalar precision/length like DECIMAL(10,2)."""
    if _DUCKDB_NESTED_TYPE.match(sql_type):
        return sql_type.strip()
    return _strip_type_params(sql_type)


def _duckdb_label(schema: str, table: str) -> str:
    return table if schema == "main" else f"{schema}.{table}"


def render_duckdb_db(
    db_path: str, *, descriptions: Descriptions | None = None, sample_rows: int = 3
) -> str:
    """Render every user table/view of a DuckDB file as M-Schema blocks.

    Opens the file read-only. Returns the same error string as
    ``list_duckdb_tables`` when the database cannot be opened or read.
    """
    if not 0 <= sample_rows <= 10:
        raise ValueError("sample_rows must be between 0 and 10")
    try:
        with dbtools._connect_duckdb_readonly(db_path) as conn:
            tables = conn.execute(_DUCKDB_TABLES_SQL).fetchall()
            primary_keys: dict[tuple[str, str], set[str]] = {}
            foreign_keys: dict[tuple[str, str, str, str], None] = {}  # ordered set
            for schema, table, kind, cols, ref_table, ref_cols in conn.execute(
                _DUCKDB_CONSTRAINTS_SQL
            ).fetchall():
                if kind == "PRIMARY KEY":
                    primary_keys.setdefault((schema, table), set()).update(cols)
                elif ref_table:
                    # duckdb_constraints() reports no schema for the referenced table.
                    for col, ref_col in zip(cols, ref_cols):
                        foreign_keys[(
                            _duckdb_label(schema, table), col,
                            _duckdb_label(schema, ref_table), ref_col,
                        )] = None
            blocks = []
            for schema, table in tables:
                columns = conn.execute(_DUCKDB_COLUMNS_SQL, [schema, table]).fetchall()
                rows = []
                if sample_rows and columns:
                    selected = ", ".join(dbtools._duckdb_identifier(name) for name, _ in columns)
                    try:
                        rows = conn.execute(
                            f"SELECT {selected} FROM {dbtools._duckdb_qualified_table(f'{schema}.{table}')} "
                            f"LIMIT {int(sample_rows)}"
                        ).fetchall()
                    except Exception as exc:
                        # A broken view must not hide its schema or other tables.
                        logger.warning("schema_samples_unavailable table=%s error=%s", table, exc)
                blocks.append(
                    render_postgres_table_text(
                        _duckdb_label(schema, table),
                        columns,
                        primary_keys.get((schema, table), set()),
                        rows,
                        [],
                        descriptions=(descriptions or {}).get(table),
                        sample_rows=sample_rows,
                        normalize_type=_duckdb_display_type,
                    )
                )
    except Exception as exc:
        return f"Error fetching duckdb tables: {exc}"
    if foreign_keys:
        blocks.append(
            "\n".join(
                ["【Foreign keys】"] + [f"{s}.{sc}={t}.{tc}" for s, sc, t, tc in foreign_keys]
            )
        )
    return "\n\n".join(blocks)
