"""Run with PYTHONPATH=backend:src python -m unittest discover -s backend/tests.

Ported from FangzhiLi/dbAgent@bdc4664 (tests/test_sql_extraction.py), without the BIRD
evaluator cases.
"""
from __future__ import annotations

import unittest

from dbagent.agents.sql_agent import SQLAgent


class ExtractSqlTests(unittest.TestCase):
    def test_plain_sql_is_kept(self) -> None:
        self.assertEqual(SQLAgent._extract_sql("  SELECT 1  "), "SELECT 1")

    def test_fenced_sql_only(self) -> None:
        self.assertEqual(SQLAgent._extract_sql("```sql\nSELECT 1\n```"), "SELECT 1")

    def test_prose_before_fenced_block_is_dropped(self) -> None:
        text = (
            "\n\nThe query works correctly. The highest rate is 1.0.\n\n"
            "```sql\nSELECT MAX(a / b)\nFROM frpm\nWHERE c = 'Alameda'\n```"
        )
        self.assertEqual(SQLAgent._extract_sql(text), "SELECT MAX(a / b)\nFROM frpm\nWHERE c = 'Alameda'")

    def test_last_fenced_block_wins(self) -> None:
        text = "Draft:\n```sql\nSELECT 1\n```\nFinal:\n```sql\nSELECT 2\n```\nDone."
        self.assertEqual(SQLAgent._extract_sql(text), "SELECT 2")

    def test_unlabeled_and_sqlite_fences(self) -> None:
        self.assertEqual(SQLAgent._extract_sql("Answer:\n```\nSELECT 3\n```"), "SELECT 3")
        self.assertEqual(SQLAgent._extract_sql("Answer:\n```SQLite\nSELECT 4\n```"), "SELECT 4")

    def test_empty_fence_falls_back_to_text(self) -> None:
        self.assertEqual(SQLAgent._extract_sql("SELECT 5\n```\n```"), "SELECT 5")


if __name__ == "__main__":
    unittest.main()
