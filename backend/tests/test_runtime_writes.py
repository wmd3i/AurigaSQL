"""Run with PYTHONPATH=backend:src python -m unittest discover -s backend/tests -p test_runtime_writes.py."""
import asyncio
import json
import os
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

from api import handlers
from api.app import create_app
from data import resolve_data_source
from data.engines.models import AgentRunConfig, DataSourceSession
from data.writes import registry
from dbagent.agents import dbtools
from dbagent.connectors.base import LLMResponse
from runtime import writes_bridge
from runtime.runtime import DbAgentRuntime

SOURCE_ID = "test-write:sqlite"
BUMP_SQL = "UPDATE orders SET qty = qty + 1, status = 'shipped' WHERE id = 1"
FINAL = "```sql\nSELECT id, status, qty FROM orders WHERE id = 1\n```"
APPLIED_MSG = (
    "Applied update on orders: 1 row(s) updated (write W1). The app shows the changed rows, so don't SELECT them. "
    "If the request needs another write, propose it now; otherwise finish with one short sentence."
)


def tool_call(name, args, call_id="call-1"):
    call = {"id": call_id, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
    return LLMResponse("", "tool_calls", {"role": "assistant", "tool_calls": [call]}, [call])


def final(text=FINAL):
    return LLMResponse(text, "stop", {"role": "assistant", "content": text})


def scripted(*steps):
    """A connector class replaying the given responses in order, across turns."""
    class Connector:
        model_name = "test"
        remaining = list(steps)
        tool_names: list[list[str]] = []

        def __init__(self, _, *, temporary=False):
            pass

        def complete(self, messages, tools):
            Connector.tool_names.append([t["function"]["name"] for t in tools])
            return Connector.remaining.pop(0)

    return Connector


def make_orders(path):
    with sqlite3.connect(path) as conn:
        conn.execute("CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT, qty INTEGER)")
        conn.executemany("INSERT INTO orders VALUES (?, ?, ?)", [(1, "pending", 1), (2, "pending", 5)])
    conn.close()


class RuntimeWriteTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.db = self.root / "shop.db"
        make_orders(self.db)
        for patcher in (
            patch.dict(os.environ, {"AURIGASQL_ENABLE_TEST_WRITES": "true", "AURIGASQL_TEST_WRITE_SQLITE": str(self.db)}),
            patch.object(registry, "LOG_BASE_DIR", self.root / "state"),
            patch.object(writes_bridge, "CONFIRM_TIMEOUT_SECS", 5),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.runtime = DbAgentRuntime()
        self.runtime._ipc_dir_for_task = lambda task: self.mkdir(task + "-ipc")
        self.runtime._log_dir_for_task = lambda task: self.mkdir(task + "-log")
        patcher = patch.object(handlers, "AGENT_RUNTIME", self.runtime)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app()), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)
        self.source = resolve_data_source(SOURCE_ID)
        self.turns: list[asyncio.Task] = []
        self.addAsyncCleanup(self.stop_turns)

    async def stop_turns(self):
        for task_id in list(self.runtime._sessions):
            self.runtime.request_cancel(task_id)
        for turn in self.turns:
            try:
                await asyncio.wait_for(turn, 5)
            except Exception:
                pass

    def mkdir(self, name):
        path = self.root / name
        path.mkdir(exist_ok=True)
        return path

    async def add_session(self, task_id, *, writable=True):
        session = DataSourceSession(
            task_id, self.source, AgentRunConfig(dbtools.DBType.SQLITE, str(self.db), ""), self.root, writable=writable,
        )
        await self.runtime.init_session(task_id=task_id, data_session=session, user_query="ship order 1", model=None)

    def start_turn(self, task_id, message="ship order 1"):
        turn = asyncio.create_task(self.runtime.run_turn(task_id=task_id, message=message))
        self.turns.append(turn)
        return turn

    def events(self, task_id, kind):
        return [e for e in self.runtime._sessions[task_id].agent_events if e["type"] == kind]

    async def wait_for(self, predicate, timeout=5):
        deadline = time.monotonic() + timeout
        while not predicate():
            if time.monotonic() > deadline:
                self.fail("condition not reached in time")
            await asyncio.sleep(0.02)

    async def wait_for_event(self, task_id, kind):
        await self.wait_for(lambda: self.events(task_id, kind))
        return self.events(task_id, kind)[0]

    def row(self, order_id):
        with sqlite3.connect(self.db) as conn:
            found = conn.execute("SELECT status, qty FROM orders WHERE id = ?", (order_id,)).fetchone()
        conn.close()
        return found

    def tool_messages(self, result, name):
        return [m["content"] for m in result["state"]["tool_trajectory"] if m.get("role") == "tool" and m.get("name") == name]

    async def confirm(self, write_id, decision="apply", task_id="a"):
        return await self.client.post("/confirm_write", json={"task_id": task_id, "write_id": write_id, "decision": decision})

    async def list_writes(self, task_id="a"):
        response = await self.client.get("/writes", params={"task_id": task_id, "source_id": SOURCE_ID})
        self.assertEqual(response.status_code, 200)
        return response.json()["writes"]

    async def applied_turn(self, task_id="a"):
        turn = self.start_turn(task_id)
        request = await self.wait_for_event(task_id, "write_confirmation_request")
        self.assertEqual((await self.confirm(request["write_id"], task_id=task_id)).status_code, 200)
        return await asyncio.wait_for(turn, 5)

    async def test_apply_changes_data_and_the_agent_finishes_without_a_select(self):
        await self.add_session("a")
        # The client shows the changed rows from the write; the agent may go on, then closes in prose.
        connector = scripted(tool_call("write_data", {"sql": BUMP_SQL}), final("Order 1 is now shipped."))
        with patch("runtime.runtime.RegistryLiteLLMConnector", connector):
            turn = self.start_turn("a")
            request = await self.wait_for_event("a", "write_confirmation_request")
            self.assertEqual(request, {
                "type": "write_confirmation_request", "write_id": "W1", "turn": 0, "table": "orders",
                "kind": "update", "pk": ["id"], "row_count": 1,
                "rows": [{"before": {"id": 1, "status": "pending", "qty": 1},
                          "after": {"id": 1, "status": "shipped", "qty": 2}}],
            })
            self.assertEqual(self.row(1), ("pending", 1))
            response = await self.confirm("W1")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["status"], "applied")
            result = await asyncio.wait_for(turn, 5)
        self.assertEqual(self.row(1), ("shipped", 2))
        self.assertEqual(self.events("a", "write_applied"), [{
            "type": "write_applied", "write_id": "W1", "turn": 0, "table": "orders", "kind": "update", "row_count": 1,
        }])
        self.assertEqual(self.tool_messages(result, "write_data"), [APPLIED_MSG])
        self.assertTrue(result["state"]["task_done"])
        self.assertIsNone(result["state"]["error"])
        self.assertEqual(len(connector.tool_names), 2)
        self.assertEqual(self.events("a", "final_answer")[-1]["text"], "Order 1 is now shipped.")
        self.assertIsNone(result["state"]["pending_write_id"])

    async def test_the_agent_can_make_a_second_write_in_the_same_turn(self):
        await self.add_session("a")
        connector = scripted(
            tool_call("write_data", {"sql": "INSERT INTO orders VALUES (3, 'new', 4)"}),
            tool_call("write_data", {"sql": "DELETE FROM orders WHERE id = 2"}, "call-2"),
            final("Added order 3 and removed order 2."),
        )
        with patch("runtime.runtime.RegistryLiteLLMConnector", connector):
            turn = self.start_turn("a")
            await self.wait_for_event("a", "write_confirmation_request")
            await self.confirm("W1")
            await self.wait_for(lambda: len(self.events("a", "write_confirmation_request")) == 2)
            await self.confirm("W2")
            result = await asyncio.wait_for(turn, 5)
        self.assertTrue(self.tool_messages(result, "write_data")[0].startswith("Applied insert on orders: 1 row(s) added (write W1)."))
        self.assertTrue(self.tool_messages(result, "write_data")[1].startswith("Applied delete on orders: 1 row(s) deleted (write W2)."))
        self.assertEqual(self.row(3), ("new", 4))
        self.assertIsNone(self.row(2))
        self.assertEqual(self.events("a", "final_answer")[-1]["text"], "Added order 3 and removed order 2.")

    async def test_applied_delete_needs_no_final_select(self):
        await self.add_session("a")
        connector = scripted(tool_call("write_data", {"sql": "DELETE FROM orders WHERE id = 2"}), final("Order 2 is gone."))
        with patch("runtime.runtime.RegistryLiteLLMConnector", connector):
            turn = self.start_turn("a")
            await self.wait_for_event("a", "write_confirmation_request")
            self.assertEqual((await self.confirm("W1")).json()["status"], "applied")
            result = await asyncio.wait_for(turn, 5)
        self.assertIsNone(self.row(2))
        self.assertIsNone(result["state"]["error"])
        self.assertTrue(self.tool_messages(result, "write_data")[0].startswith("Applied delete on orders: 1 row(s) deleted (write W1)."))
        self.assertEqual(self.events("a", "final_answer")[-1]["text"], "Order 2 is gone.")

    async def test_rejected_write_publishes_write_rejected_with_turn(self):
        await self.add_session("a")
        steps = (tool_call("write_data", {"sql": "DROP TABLE orders"}), final())
        with patch("runtime.runtime.RegistryLiteLLMConnector", scripted(*steps)):
            result = await asyncio.wait_for(self.start_turn("a"), 5)
        self.assertEqual(self.events("a", "write_rejected"), [
            {"type": "write_rejected", "turn": 0, "category": "unsupported", "rows": None, "limit": None},
        ])
        self.assertEqual(self.tool_messages(result, "write_data"), ["Only INSERT, UPDATE and DELETE statements are allowed."])

    async def test_discard_leaves_data_unchanged(self):
        await self.add_session("a")
        # Only one model reply is scripted: Cancel ends the turn without asking the model again.
        with patch("runtime.runtime.RegistryLiteLLMConnector", scripted(tool_call("write_data", {"sql": BUMP_SQL}))):
            turn = self.start_turn("a")
            await self.wait_for_event("a", "write_confirmation_request")
            response = await self.confirm("W1", "discard")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["status"], "discarded")
            result = await asyncio.wait_for(turn, 5)
        self.assertEqual(self.row(1), ("pending", 1))
        self.assertEqual(self.events("a", "write_discarded"), [{"type": "write_discarded", "write_id": "W1", "reason": "declined"}])
        self.assertEqual(self.events("a", "write_applied"), [])
        self.assertEqual(
            self.tool_messages(result, "write_data"), ["Not applied (declined). Do not retry unless the user asks."]
        )
        self.assertEqual([(w["write_id"], w["status"]) for w in await self.list_writes()], [("W1", "discarded")])

    async def test_stop_ends_the_agent_run_after_the_current_tool(self):
        # Stop used to only hide events while the agent kept calling the model in the background,
        # so the session counted as running (and blocked a demo reset) for minutes.
        await self.add_session("a")
        later = [tool_call("run_sqlite_readonly", {"sql": "SELECT 1"}, "call-2"), final()]
        connector = scripted(tool_call("write_data", {"sql": BUMP_SQL}), *later)
        with patch("runtime.runtime.RegistryLiteLLMConnector", connector):
            turn = self.start_turn("a")
            await self.wait_for_event("a", "write_confirmation_request")
            self.runtime.request_cancel("a")
            result = await asyncio.wait_for(turn, 5)
        self.assertEqual(len(connector.tool_names), 1)
        self.assertEqual(connector.remaining, later)
        self.assertFalse(self.runtime._sessions["a"].running)
        self.assertTrue(result["state"]["_cancelled"])
        self.assertEqual(self.runtime._sessions["a"].trajectory[-1], {"role": "assistant", "content": "The user stopped this turn."})

    async def test_discard_ends_the_turn_and_the_chat_continues(self):
        await self.add_session("a")
        connector = scripted(tool_call("write_data", {"sql": BUMP_SQL}), final("```sql\nSELECT COUNT(*) AS n FROM orders\n```"))
        with patch("runtime.runtime.RegistryLiteLLMConnector", connector):
            turn = self.start_turn("a")
            await self.wait_for_event("a", "write_confirmation_request")
            await self.confirm("W1", "discard")
            result = await asyncio.wait_for(turn, 5)
            self.assertEqual(len(connector.tool_names), 1)
            self.assertIsNone(result["state"]["error"])
            self.assertTrue(result["state"]["task_done"])
            self.assertEqual(self.events("a", "final_answer")[-1]["text"], "The change was not applied.")
            self.assertEqual(self.events("a", "done")[-1], {"type": "done"})
            self.assertEqual(
                self.runtime._sessions["a"].trajectory[-1], {"role": "assistant", "content": "The change was not applied."}
            )
            # The same chat takes the next question, and the model sees the declined write in its history.
            follow_up = await asyncio.wait_for(self.start_turn("a", "how many orders are there?"), 5)
        self.assertIsNone(follow_up["state"]["error"])
        self.assertIn("2", follow_up["state"]["_freechat_result"])
        self.assertEqual(len(connector.tool_names), 2)
        self.assertEqual(self.row(1), ("pending", 1))

    async def test_unanswered_write_times_out_and_is_discarded(self):
        await self.add_session("a")
        with (
            patch.object(writes_bridge, "CONFIRM_TIMEOUT_SECS", 0.2),
            patch("runtime.runtime.RegistryLiteLLMConnector", scripted(tool_call("write_data", {"sql": BUMP_SQL}), final())),
        ):
            result = await asyncio.wait_for(self.start_turn("a"), 5)
        self.assertEqual(self.row(1), ("pending", 1))
        self.assertEqual(self.events("a", "write_discarded"), [{"type": "write_discarded", "write_id": "W1", "reason": "timeout"}])
        self.assertEqual(
            self.tool_messages(result, "write_data"), ["Not applied (timeout). Do not retry unless the user asks."]
        )
        self.assertEqual((await self.confirm("W1")).status_code, 409)
        self.assertEqual(self.row(1), ("pending", 1))

    async def test_second_write_while_one_is_pending_is_refused(self):
        await self.add_session("a")
        with patch("runtime.runtime.RegistryLiteLLMConnector", scripted(tool_call("write_data", {"sql": BUMP_SQL}), final())):
            turn = self.start_turn("a")
            await self.wait_for_event("a", "write_confirmation_request")
            # A second write request arriving while W1 waits (as a parallel tool call would send it).
            ipc = self.root / "a-ipc"
            (ipc / "req_second.json").write_text(json.dumps({"kind": "write", "sql": "DELETE FROM orders WHERE id = 2"}))
            await self.wait_for(lambda: (ipc / "resp_second.json").exists())
            self.assertEqual(
                json.loads((ipc / "resp_second.json").read_text()),
                {"message": "Another change is waiting for confirmation."},
            )
            self.assertEqual(len(self.events("a", "write_confirmation_request")), 1)
            self.assertEqual([w["write_id"] for w in await self.list_writes()], ["W1"])
            self.assertEqual((await self.confirm("W1")).status_code, 200)
            await asyncio.wait_for(turn, 5)
        self.assertEqual(self.row(2), ("pending", 5))
        self.assertEqual(self.row(1), ("shipped", 2))

    async def test_double_apply_applies_once_and_unknown_write_is_404(self):
        await self.add_session("a")
        with patch("runtime.runtime.RegistryLiteLLMConnector", scripted(tool_call("write_data", {"sql": BUMP_SQL}), final())):
            turn = self.start_turn("a")
            await self.wait_for_event("a", "write_confirmation_request")
            self.assertEqual((await self.confirm("W99")).status_code, 404)
            self.assertEqual((await self.confirm("W1", task_id="nope")).status_code, 404)
            first, second = await asyncio.gather(self.confirm("W1"), self.confirm("W1"))
            self.assertEqual(sorted([first.status_code, second.status_code]), [200, 409])
            self.assertEqual((await self.confirm("W1", "discard")).status_code, 409)
            await asyncio.wait_for(turn, 5)
        self.assertEqual(self.row(1), ("shipped", 2))
        self.assertEqual(len(self.events("a", "write_applied")), 1)
        self.assertEqual((await self.confirm("W1")).status_code, 409)

    async def test_pending_write_is_listed_for_a_reloaded_client(self):
        await self.add_session("a")
        with patch("runtime.runtime.RegistryLiteLLMConnector", scripted(tool_call("write_data", {"sql": BUMP_SQL}), final())):
            turn = self.start_turn("a")
            await self.wait_for_event("a", "write_confirmation_request")
            state = self.runtime.public_state("a")
            self.assertEqual((state["pending_write_id"], state["execution_status"]), ("W1", "waiting_user"))
            writes = await self.list_writes()
            self.assertEqual(len(writes), 1)
            pending = writes[0]
            self.assertEqual(
                {k: pending[k] for k in ("write_id", "task_id", "turn", "table", "kind", "row_count", "status")},
                {"write_id": "W1", "task_id": "a", "turn": 0, "table": "orders", "kind": "update", "row_count": 1,
                 "status": "pending"},
            )
            self.assertEqual(pending["rows"][0]["after"]["status"], "shipped")
            self.assertEqual(await self.list_writes("other"), [])
            # The reloaded client answers the card it rebuilt from GET /writes.
            self.assertEqual((await self.confirm(pending["write_id"])).status_code, 200)
            await asyncio.wait_for(turn, 5)
        self.assertEqual([w["status"] for w in await self.list_writes()], ["applied"])

    async def test_cancel_and_cleanup_discard_the_pending_write(self):
        for stop in ("cancel", "cleanup"):
            with self.subTest(stop=stop):
                task_id = f"t-{stop}"
                await self.add_session(task_id)
                with patch("runtime.runtime.RegistryLiteLLMConnector", scripted(tool_call("write_data", {"sql": BUMP_SQL}), final())):
                    turn = self.start_turn(task_id)
                    request = await self.wait_for_event(task_id, "write_confirmation_request")
                    events = self.runtime._sessions[task_id].agent_events
                    if stop == "cancel":
                        self.runtime.request_cancel(task_id)
                    else:
                        self.runtime.cleanup(task_id)
                    result = await asyncio.wait_for(turn, 5)
                self.assertTrue(result["state"]["_cancelled"])
                self.assertIn({"type": "write_discarded", "write_id": request["write_id"], "reason": "cancelled"}, events)
                self.assertEqual([w["status"] for w in await self.list_writes(task_id)], ["discarded"])
                self.assertEqual(self.runtime.has_session(task_id), stop == "cancel")
        self.assertEqual(self.row(1), ("pending", 1))

    async def test_revert_restores_data_publishes_event_and_notes_trajectory(self):
        await self.add_session("a")
        with patch("runtime.runtime.RegistryLiteLLMConnector", scripted(tool_call("write_data", {"sql": BUMP_SQL}), final())):
            await self.applied_turn()
        self.assertEqual(self.row(1), ("shipped", 2))
        plan = (await self.client.post("/revert", json={"source_id": SOURCE_ID, "write_ids": ["W1"]})).json()
        self.assertEqual((plan["revert_id"], plan["status"], plan["target_ids"]), ("R1", "ok", ["W1"]))
        self.assertEqual([w["write_id"] for w in plan["writes"]], ["W1"])
        self.assertEqual(plan["writes"][0]["pk"], ["id"])
        self.assertEqual(plan["writes"][0]["rows"][0]["before"]["status"], "pending")
        self.assertEqual(self.row(1), ("shipped", 2))
        response = await self.client.post(
            "/confirm_revert", json={"source_id": SOURCE_ID, "revert_id": "R1", "decision": "revert"}
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual([(w["write_id"], w["status"]) for w in response.json()["writes"]], [("W1", "reverted")])
        self.assertEqual(self.row(1), ("pending", 1))
        self.assertEqual(self.events("a", "write_reverted"), [{"type": "write_reverted", "write_ids": ["W1"]}])
        self.assertEqual(self.runtime._sessions["a"].trajectory[-1], {
            "role": "user",
            "content": "[system] Write W1 was reverted by the user; the rows are back to their previous values.",
        })
        self.assertEqual([w["status"] for w in await self.list_writes()], ["reverted"])
        again = await self.client.post(
            "/confirm_revert", json={"source_id": SOURCE_ID, "revert_id": "R1", "decision": "revert"}
        )
        self.assertEqual(again.status_code, 409)

    async def test_rejected_revert_is_a_409_not_a_500(self):
        await self.add_session("a")
        with patch("runtime.runtime.RegistryLiteLLMConnector", scripted(tool_call("write_data", {"sql": BUMP_SQL}), final())):
            await self.applied_turn()
        plan = (await self.client.post("/revert", json={"source_id": SOURCE_ID, "write_ids": ["W1"]})).json()
        with sqlite3.connect(self.db) as conn:  # a trigger makes the table unsafe to write
            conn.execute("CREATE TRIGGER user_trg AFTER UPDATE ON orders BEGIN SELECT 1; END")
        conn.close()
        response = await self.client.post(
            "/confirm_revert", json={"source_id": SOURCE_ID, "revert_id": plan["revert_id"], "decision": "revert"}
        )
        self.assertEqual(response.status_code, 409)
        self.assertIn("triggers", response.json()["detail"])
        self.assertEqual(self.row(1), ("shipped", 2))
        service = registry.service_for(self.source)
        with patch.object(service, "plan_revert", side_effect=writes_bridge.WriteRejected("not allowed here")):
            response = await self.client.post("/revert", json={"source_id": SOURCE_ID, "write_ids": ["W1"]})
        self.assertEqual((response.status_code, response.json()["detail"]), (409, "not allowed here"))

    async def test_revert_works_without_a_live_session(self):
        await self.add_session("a")
        with patch("runtime.runtime.RegistryLiteLLMConnector", scripted(tool_call("write_data", {"sql": BUMP_SQL}), final())):
            await self.applied_turn()
        self.runtime.cleanup("a")
        self.assertFalse(self.runtime.has_session("a"))
        plan = (await self.client.post("/revert", json={"source_id": SOURCE_ID, "write_ids": ["W1"]})).json()
        response = await self.client.post(
            "/confirm_revert", json={"source_id": SOURCE_ID, "revert_id": plan["revert_id"], "decision": "revert"}
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.row(1), ("pending", 1))
        self.assertEqual([w["status"] for w in await self.list_writes()], ["reverted"])

    async def test_cancelled_and_blocked_reverts_change_nothing(self):
        await self.add_session("a")
        with patch("runtime.runtime.RegistryLiteLLMConnector", scripted(tool_call("write_data", {"sql": BUMP_SQL}), final())):
            await self.applied_turn()
        plan = (await self.client.post("/revert", json={"source_id": SOURCE_ID, "write_ids": ["W1"]})).json()
        cancel = {"source_id": SOURCE_ID, "revert_id": plan["revert_id"], "decision": "cancel"}
        self.assertEqual((await self.client.post("/confirm_revert", json=cancel)).json()["status"], "cancelled")
        self.assertEqual((await self.client.post("/confirm_revert", json=cancel)).status_code, 404)
        with sqlite3.connect(self.db) as conn:
            conn.execute("UPDATE orders SET status = 'outside' WHERE id = 1")
        conn.close()
        response = await self.client.post("/revert", json={"source_id": SOURCE_ID, "write_ids": ["W1"]})
        blocked = response.json()
        self.assertEqual(blocked["status"], "blocked")
        self.assertEqual(blocked["sql"], [BUMP_SQL])
        self.assertEqual(blocked["blocked_rows"][0]["current"]["status"], "outside")
        self.assertIsNone(blocked["blocked_rows"][0]["found_by_write"])
        execute = {"source_id": SOURCE_ID, "revert_id": blocked["revert_id"], "decision": "revert"}
        self.assertEqual((await self.client.post("/confirm_revert", json=execute)).status_code, 404)
        self.assertEqual((await self.client.post("/revert", json={"source_id": SOURCE_ID, "write_ids": ["W9"]})).status_code, 404)
        self.assertEqual(self.row(1), ("outside", 2))
        self.assertEqual(self.events("a", "write_reverted"), [])

    async def test_agent_revert_waits_for_the_user(self):
        await self.add_session("a")
        connector = scripted(
            tool_call("write_data", {"sql": BUMP_SQL}), final(),
            tool_call("revert_data", {"write_id": "W1"}), final(),
        )
        with patch("runtime.runtime.RegistryLiteLLMConnector", connector):
            await self.applied_turn()
            turn = self.start_turn("a", "undo that")
            request = await self.wait_for_event("a", "revert_confirmation_request")
            self.assertEqual(
                {k: request[k] for k in ("type", "revert_id", "status")},
                {"type": "revert_confirmation_request", "revert_id": "R1", "status": "ok"},
            )
            self.assertEqual(request["target_ids"], ["W1"])
            self.assertEqual(
                {k: request["writes"][0][k] for k in ("write_id", "task_id", "thread_label", "table", "kind")},
                {"write_id": "W1", "task_id": "a", "thread_label": "ship order 1", "table": "orders", "kind": "update"},
            )
            self.assertEqual(self.runtime.public_state("a")["execution_status"], "waiting_user")
            response = await self.client.post(
                "/confirm_revert", json={"source_id": SOURCE_ID, "revert_id": "R1", "decision": "revert"}
            )
            self.assertEqual(response.status_code, 200)
            result = await asyncio.wait_for(turn, 5)
        self.assertEqual(self.row(1), ("pending", 1))
        self.assertEqual(self.tool_messages(result, "revert_data"), ["Reverted write W1 (1 write(s) undone: W1)."])
        self.assertEqual(self.events("a", "write_reverted"), [{"type": "write_reverted", "write_ids": ["W1"]}])
        # The note is kept after the turn's own trajectory replaces state.trajectory.
        self.assertEqual(
            self.runtime._sessions["a"].trajectory[-1]["content"],
            "[system] Write W1 was reverted by the user; the rows are back to their previous values.",
        )

    async def test_cancelling_an_agent_revert_ends_the_turn(self):
        await self.add_session("a")
        connector = scripted(
            tool_call("write_data", {"sql": BUMP_SQL}), final(),
            tool_call("revert_data", {"write_id": "W1"}),
        )
        with patch("runtime.runtime.RegistryLiteLLMConnector", connector):
            await self.applied_turn()
            turn = self.start_turn("a", "undo that")
            await self.wait_for_event("a", "revert_confirmation_request")
            response = await self.client.post(
                "/confirm_revert", json={"source_id": SOURCE_ID, "revert_id": "R1", "decision": "cancel"}
            )
            self.assertEqual(response.status_code, 200)
            result = await asyncio.wait_for(turn, 5)
        self.assertIsNone(result["state"]["error"])
        self.assertEqual(self.row(1), ("shipped", 2))
        self.assertEqual(self.tool_messages(result, "revert_data"), ["Not reverted (declined)."])
        self.assertEqual(self.events("a", "final_answer")[-1]["text"], "Nothing was reverted.")

    async def test_a_timed_out_write_still_lets_the_model_answer(self):
        await self.add_session("a")
        connector = scripted(tool_call("write_data", {"sql": BUMP_SQL}), final("No change was made."))
        with (
            patch.object(writes_bridge, "CONFIRM_TIMEOUT_SECS", 0.2),
            patch("runtime.runtime.RegistryLiteLLMConnector", connector),
        ):
            result = await asyncio.wait_for(self.start_turn("a"), 5)
        self.assertEqual(len(connector.tool_names), 2)
        self.assertEqual(self.events("a", "final_answer")[-1]["text"], "No change was made.")
        self.assertIsNone(result["state"]["error"])

    async def test_non_writable_session_is_not_offered_write_data(self):
        await self.add_session("a", writable=False)
        connector = scripted(tool_call("write_data", {"sql": BUMP_SQL}), final())
        with patch("runtime.runtime.RegistryLiteLLMConnector", connector):
            result = await asyncio.wait_for(self.start_turn("a"), 5)
        self.assertEqual(self.tool_messages(result, "write_data"), ["Error: unknown tool write_data"])
        self.assertNotIn("write_data", connector.tool_names[0])
        self.assertEqual(self.events("a", "write_confirmation_request"), [])
        self.assertEqual(self.row(1), ("pending", 1))


if __name__ == "__main__":
    unittest.main()
