import { describe, expect, it } from "vitest";
import { reducer } from "../state/reducer";
import { initialState, type AppState, type RevertPlan, type WriteSummary } from "../state/types";
import type { DataSource } from "../api/bff";
import type { StreamEvent } from "../api/eventStream";
import { awaitingConfirmation, declinedTurn, isTurnReverted, isStale, quietTurn, revertStateForTurn, revertTooltip, roundChange, roundChangeText, roundTagLabel } from "./writeState";

const source = { id: "src1", source_type: "test_write" } as DataSource;
const rows = [{ before: { id: 1, n: "a" }, after: { id: 1, n: "b" } }];

function start(): AppState {
  const s = reducer(initialState, {
    type: "CONVERSATION_STARTED", id: "t1", source, database: "db", databases: ["db"], title: "q", createdAt: 1, mode: "agent",
  });
  return reducer(s, { type: "TURN_SENT", id: "t1" });
}
const conv = (s: AppState) => s.conversations[0];
const send = (s: AppState, event: unknown) =>
  reducer(s, { type: "SSE_EVENT", id: "t1", event: event as StreamEvent, eventIndex: conv(s).rawEvents.length });
const request = (id: string, turn = 1) => ({
  type: "write_confirmation_request", write_id: id, turn, table: "t", kind: "update", row_count: 1, rows,
});
const applied = (id: string, turn = 1) => ({ type: "write_applied", write_id: id, turn, table: "t", kind: "update", row_count: 1 });

describe("revertStateForTurn", () => {
  it("walks none -> waiting -> available -> reverted", () => {
    let s = start();
    expect(revertStateForTurn(conv(s), 1)).toEqual({ status: "none", writeIds: [] });
    s = send(s, request("w1"));
    expect(revertStateForTurn(conv(s), 1).status).toBe("waiting");
    s = send(s, applied("w1"));
    expect(revertStateForTurn(conv(s), 1)).toEqual({ status: "available", writeIds: ["w1"] });
    expect(revertStateForTurn(conv(s), 2).status).toBe("none");
    s = send(s, { type: "write_reverted", write_ids: ["w1"] });
    expect(revertStateForTurn(conv(s), 1).status).toBe("reverted");
  });

  it("is none when the turn's writes were all discarded", () => {
    const s = send(send(start(), request("w1")), { type: "write_discarded", write_id: "w1", reason: "declined" });
    expect(revertStateForTurn(conv(s), 1).status).toBe("none");
  });

  it("is waiting while a pending revert covers the turn", () => {
    let s = send(send(start(), request("w1")), applied("w1"));
    s = reducer(s, {
      type: "REVERT_PLANNED", id: "t1",
      plan: { revertId: "r1", sourceId: "src1", status: "ok", targetIds: [], reason: "", startedByButton: true, answering: false, blockedRows: [], sql: [],
        writes: [{ writeId: "w1", threadLabel: "", table: "t", kind: "update", rows }] },
    });
    expect(revertStateForTurn(conv(s), 1).status).toBe("waiting");
  });

  it("is available while any applied write is unreverted", () => {
    let s = send(send(start(), request("w1")), applied("w1"));
    s = send(send(s, request("w2")), applied("w2"));
    s = send(s, { type: "write_reverted", write_ids: ["w1"] });
    expect(revertStateForTurn(conv(s), 1)).toEqual({ status: "available", writeIds: ["w2"] });
  });
});

describe("revertStateForTurn with plans", () => {
  const plan = (over: Partial<RevertPlan>): RevertPlan => ({
    revertId: "r1", sourceId: "src1", status: "ok", targetIds: [], reason: "", startedByButton: true, answering: false, blockedRows: [], sql: [],
    writes: [{ writeId: "w1", threadLabel: "", table: "t", kind: "update", rows }], ...over,
  });
  const withPlan = (p: RevertPlan) =>
    reducer(send(send(start(), request("w1")), applied("w1")), { type: "REVERT_PLANNED", id: "t1", plan: p });

  it("a blocked plan leaves the button available", () => {
    expect(revertStateForTurn(conv(withPlan(plan({ status: "blocked" }))), 1).status).toBe("available");
  });

  it("a failed plan (error) leaves the button available", () => {
    expect(revertStateForTurn(conv(withPlan(plan({ error: "changed" }))), 1).status).toBe("available");
  });

  it("an answering plan is waiting", () => {
    expect(revertStateForTurn(conv(withPlan(plan({ answering: true }))), 1).status).toBe("waiting");
  });
});

describe("isTurnReverted", () => {
  const w = (id: string, status: "applied" | "reverted" | "discarded" | "pending", turn = 0) =>
    ({ writeId: id, turn, table: "t", kind: "update" as const, rowCount: 1, rows: [], status });
  const c = (writes: Record<string, ReturnType<typeof w>>) => ({ writes, pendingRevert: null } as never);

  it("is false without writes or while an applied write remains", () => {
    expect(isTurnReverted(c({}), 0)).toBe(false);
    expect(isTurnReverted(c({ a: w("a", "reverted"), b: w("b", "applied") }), 0)).toBe(false);
  });
  it("is true when every applied write of the turn is reverted (discarded ones ignored)", () => {
    expect(isTurnReverted(c({ a: w("a", "reverted"), b: w("b", "reverted"), d: w("d", "discarded") }), 0)).toBe(true);
    expect(isTurnReverted(c({ a: w("a", "reverted", 1) }), 0)).toBe(false);
  });
  it("is true for a write another conversation's cascade marked reverted", () => {
    let s = reducer(initialState, {
      type: "CONVERSATION_STARTED", id: "t2", source: { id: "src1", source_type: "test_write" } as never,
      database: "db", databases: ["db"], title: "q", createdAt: 1, mode: "agent",
    });
    s = reducer(s, { type: "WRITES_SYNCED", id: "t2", writes: [w("w9", "applied")] });
    s = reducer(s, { type: "REVERT_SETTLED", id: "other", reverted: true, writeIds: ["w9"], sourceId: "src1", outcome: undefined } as never);
    expect(isTurnReverted(s.conversations[0], 0)).toBe(true);
  });
});

describe("awaitingConfirmation", () => {
  it("is true while a write is pending and false once it is answered", () => {
    let s = start();
    expect(awaitingConfirmation(conv(s))).toBe(false);
    s = send(s, request("w1"));
    expect(awaitingConfirmation(conv(s))).toBe(true);
    s = send(s, applied("w1"));
    expect(awaitingConfirmation(conv(s))).toBe(false);
  });

  it("is true for a live revert plan that is not being answered", () => {
    const base = { ...conv(start()), writes: {} };
    const plan = { revertId: "r", status: "ok", answering: false } as RevertPlan;
    expect(awaitingConfirmation({ ...base, pendingRevert: plan })).toBe(true);
    expect(awaitingConfirmation({ ...base, pendingRevert: { ...plan, answering: true } })).toBe(false);
    expect(awaitingConfirmation({ ...base, pendingRevert: { ...plan, status: "blocked" } })).toBe(false);
  });
});

describe("roundChange", () => {
  const w = (id: string, status: "applied" | "reverted" | "discarded" | "pending", table = "orders", rowCount = 3, turn = 0) =>
    ({ writeId: id, turn, table, kind: "update" as WriteSummary["kind"], rowCount, rows: [], status });
  const c = (writes: Record<string, ReturnType<typeof w>>) => ({ ...conv(start()), writes });

  it("is null for a round that changed nothing", () => {
    expect(roundChange(c({}), 0)).toBeNull();
    expect(roundChange(c({ a: w("a", "discarded"), b: w("b", "pending") }), 0)).toBeNull();
    expect(roundChange(c({ a: w("a", "applied", "orders", 3, 1) }), 0)).toBeNull();
  });

  it("counts applied rows and names the table, or the number of tables", () => {
    const one = roundChange(c({ a: w("a", "applied") }), 0)!;
    expect(roundChangeText(one)).toBe("Changed data · 3 rows in orders");
    const two = roundChange(c({ a: w("a", "applied"), b: w("b", "applied", "items", 2) }), 0)!;
    expect(roundChangeText(two)).toBe("Changed data · 5 rows in 2 tables");
  });

  it("reads reverted once every applied write is reverted, counting restored rows", () => {
    const all = roundChange(c({ a: w("a", "reverted", "orders", 1), b: w("b", "reverted", "orders", 2) }), 0)!;
    expect(all.state).toBe("reverted");
    expect(roundChangeText(all)).toBe("Reverted · 3 rows in orders");
    expect(roundChangeText(roundChange(c({ a: w("a", "reverted", "orders", 1) }), 0)!)).toBe("Reverted · 1 row in orders");
    expect(roundChange(c({ a: w("a", "reverted"), b: w("b", "applied", "orders", 2) }), 0)).toEqual({ state: "changed", rows: 2, tables: ["orders"], kinds: ["update"] });
  });

  it("labels the tag with what the round did: deleted, updated or added rows, or changed for a mix", () => {
    const k = (id: string, kind: "insert" | "update" | "delete", rowCount: number) => ({ ...w(id, "applied", "satscores", rowCount), kind });
    expect(roundTagLabel(roundChange(c({ a: k("a", "delete", 182) }), 0)!)).toBe("Deleted 182 rows");
    expect(roundTagLabel(roundChange(c({ a: k("a", "update", 3) }), 0)!)).toBe("Updated 3 rows");
    expect(roundTagLabel(roundChange(c({ a: k("a", "insert", 1) }), 0)!)).toBe("Added 1 row");
    expect(roundTagLabel(roundChange(c({ a: k("a", "insert", 1), b: k("b", "delete", 4) }), 0)!)).toBe("Changed 5 rows");
    expect(roundTagLabel(roundChange(c({ a: k("a", "delete", 2) }), 0)!)).toBe("Deleted 2 rows");
    expect(roundTagLabel(roundChange(c({ a: { ...k("a", "delete", 2), status: "reverted" as const } }), 0)!)).toBe("Reverted");
  });
});

describe("declinedTurn / quietTurn", () => {
  const w = (id: string, status: "applied" | "discarded" | "pending", reason?: string, turn = 0) =>
    ({ writeId: id, turn, table: "t", kind: "update" as const, rowCount: 1, rows: [], status, reason });
  const c = (writes: Record<string, ReturnType<typeof w>>) => ({ ...conv(start()), writes });

  it("is true only when every write of the turn was turned down without a conflict", () => {
    expect(declinedTurn(c({}), 0)).toBe(false);
    expect(declinedTurn(c({ a: w("a", "discarded") }), 0)).toBe(true);
    expect(declinedTurn(c({ a: w("a", "discarded", "declined") }), 0)).toBe(true);
    expect(declinedTurn(c({ a: w("a", "discarded", "conflict") }), 0)).toBe(false);
    expect(declinedTurn(c({ a: w("a", "discarded"), b: w("b", "applied") }), 0)).toBe(false);
    expect(declinedTurn(c({ a: w("a", "discarded", "declined", 0) }), 1)).toBe(false);
  });

  it("is quiet while a card waits and after a decline, not on a plain running turn", () => {
    expect(quietTurn(c({}), 0)).toBe(false);
    expect(quietTurn(c({ a: w("a", "pending") }), 0)).toBe(true);
    expect(quietTurn(c({ a: w("a", "discarded", "declined") }), 0)).toBe(true);
    expect(quietTurn(c({ a: w("a", "discarded", "declined") }), 1)).toBe(false);
  });

  it("is quiet once the user cancels the revert the agent asked for, until the next question", () => {
    const ask = { type: "revert_confirmation_request", revert_id: "R1", status: "ok", target_ids: ["w1"],
      writes: [{ write_id: "w1", thread_label: "q", table: "t", kind: "update", rows }] };
    let s = send(send(start(), { type: "user_message", text: "undo that" }), ask);
    s = reducer(s, { type: "REVERT_SETTLED", id: "t1", sourceId: "src1", writeIds: [], reverted: false });
    expect(quietTurn(conv(s), 0)).toBe(true);
    expect(quietTurn(conv(send(s, { type: "user_message", text: "next" })), 1)).toBe(false);

    // Confirmed, or turned into an error card: the agent goes on, so progress shows.
    let ok = send(send(start(), { type: "user_message", text: "undo that" }), ask);
    ok = reducer(ok, { type: "REVERT_ANSWERING", id: "t1", answering: true });
    expect(quietTurn(conv(ok), 0)).toBe(false);
    ok = send(ok, { type: "write_reverted", write_ids: ["w1"] });
    expect(quietTurn(conv(ok), 0)).toBe(false);
    let failed = send(send(start(), { type: "user_message", text: "undo that" }), ask);
    failed = reducer(failed, { type: "REVERT_FAILED", id: "t1", message: "conflict" });
    expect(quietTurn(conv(failed), 0)).toBe(false);
  });
});

describe("reset writes", () => {
  const w = (id: string, status: "applied" | "reset" | "reverted", turn = 0) =>
    ({ writeId: id, turn, table: "orders", kind: "update" as const, rowCount: 3, rows: [], status });
  const c = (writes: Record<string, ReturnType<typeof w>>) => ({ ...conv(start()), writes });

  it("revertStateForTurn is reset when the turn has a reset write and no applied one", () => {
    expect(revertStateForTurn(c({ a: w("a", "reset") }), 0)).toEqual({ status: "reset", writeIds: [] });
    expect(revertStateForTurn(c({ a: w("a", "reset"), b: w("b", "reverted") }), 0).status).toBe("reset");
    expect(revertStateForTurn(c({ a: w("a", "reset"), b: w("b", "applied") }), 0).status).toBe("available");
  });

  it("a reset round is not a reverted round", () => {
    expect(isTurnReverted(c({ a: w("a", "reset") }), 0)).toBe(false);
  });

  it("tooltip names the source", () => {
    expect(revertTooltip("reset", "Financial")).toBe("Financial was reset to the original");
    expect(revertTooltip("reset")).toBe("The database was reset to the original");
  });

  it("roundChange treats reset like applied", () => {
    const change = roundChange(c({ a: w("a", "reset") }), 0)!;
    expect(change.state).toBe("changed");
    expect(roundChangeText(change)).toBe("Changed data · 3 rows in orders");
  });

  it("an older applied status never replaces reset", () => {
    expect(isStale("applied", "reset")).toBe(true);
    expect(isStale("reset", "applied")).toBe(false);
  });
});
