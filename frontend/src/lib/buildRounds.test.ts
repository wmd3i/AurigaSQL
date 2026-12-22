import { describe, expect, it } from "vitest";
import { buildRounds } from "./buildRounds";
import type { Conversation } from "../state/types";
import type { TimelineEvent } from "./buildTimeline";

function conv(timeline: TimelineEvent[], title = "Q1"): Conversation {
  return {
    id: "t1",
    database: "db1",
    databases: ["db1"],
    mode: "agent",
    canvasWorkId: null,
    parentThreadId: null,
    parentNodeId: null,
    title,
    summary: null,
    rawEvents: [],
    timeline,
    pendingQuestion: null,
    status: "done",
    turnInFlight: false,
    sseConnected: true,
    error: null,
    createdAt: 1,
    writes: {},
    pendingRevert: null,
  };
}

describe("buildRounds", () => {
  it("returns a single round for one question", () => {
    const rounds = buildRounds(conv([{ kind: "final", text: "answer one" }]));
    expect(rounds).toHaveLength(1);
    expect(rounds[0].question).toBe("Q1");
    expect(rounds[0].answerText).toBe("answer one");
  });

  it("splits follow-up user messages into separate rounds, preserving each", () => {
    const timeline: TimelineEvent[] = [
      { kind: "final", text: "answer one" },
      { kind: "user_msg", text: "Q2 follow up" },
      { kind: "tool_call", name: "submit_sql", args: { sql: "SELECT 2" } },
      { kind: "final", text: "answer two" },
    ];
    const rounds = buildRounds(conv(timeline));
    expect(rounds.map((r) => r.question)).toEqual(["Q1", "Q2 follow up"]);
    expect(rounds[0].answerText).toBe("answer one");
    expect(rounds[1].answerText).toBe("answer two");
    expect(rounds[1].sql).toBe("SELECT 2");
  });

  it("attaches the executed table to the submitted SQL", () => {
    const timeline: TimelineEvent[] = [
      { kind: "tool_call", name: "execute_sql", args: { sql: "SELECT 1" } },
      { kind: "tool_response", name: "execute_sql", response: "n\n1" },
      { kind: "tool_call", name: "submit_sql", args: { sql: "SELECT 1" } },
      { kind: "tool_response", name: "submit_sql", response: "SQL submitted (free-chat mode)" },
      { kind: "final", text: "done" },
    ];
    const r = buildRounds(conv(timeline))[0];
    expect(r.sql).toBe("SELECT 1");
    expect(r.result).toBe("n\n1");
  });

  it("falls back to the last executed result when submit SQL differs", () => {
    const timeline: TimelineEvent[] = [
      { kind: "tool_call", name: "execute_sql", args: { sql: "SELECT a FROM t" } },
      { kind: "tool_response", name: "execute_sql", response: "a\n5" },
      { kind: "tool_call", name: "submit_sql", args: { sql: "SELECT a FROM t LIMIT 1" } },
    ];
    const r = buildRounds(conv(timeline))[0];
    expect(r.result).toBe("a\n5");
  });

  it("skips the echoed root question so round 0 isn't duplicated", () => {
    const rounds = buildRounds(conv([{ kind: "user_msg", text: "Q1" }, { kind: "final", text: "a" }]));
    expect(rounds).toHaveLength(1);
    expect(rounds[0].question).toBe("Q1");
  });

  it("keeps ask_user answers attached to their clarification", () => {
    const timeline: TimelineEvent[] = [
      { kind: "tool_call", name: "ask_user", args: { question: "which year?" } },
      { kind: "tool_response", name: "ask_user", response: "2024" },
    ];
    const rounds = buildRounds(conv(timeline));
    expect(rounds[0].clarifications).toEqual([{ q: "which year?", a: "2024" }]);
  });

  it("collects the write and revert ids of each round", () => {
    const rounds = buildRounds(conv([
      { kind: "write_request", writeId: "w1" },
      { kind: "revert_request", revertId: "r1" },
      { kind: "user_msg", text: "Q2" },
      { kind: "write_request", writeId: "w2" },
    ]));
    expect(rounds.map((r) => r.writeIds)).toEqual([["w1"], ["w2"]]);
    expect(rounds.map((r) => r.revertIds)).toEqual([["r1"], []]);
  });
});

describe("buildRounds finalText", () => {
  it("is the final_answer text only, not other agent text", () => {
    const r = buildRounds(conv([
      { kind: "final", text: "narration" },
      { kind: "final_answer", text: "Sorry, no.", sql: null, result: null },
    ]))[0];
    expect(r.finalText).toBe("Sorry, no.");
    expect(buildRounds(conv([{ kind: "final", text: "narration" }]))[0].finalText).toBeNull();
  });
});

describe("buildRounds without a final SQL", () => {
  const explored: TimelineEvent[] = [
    { kind: "tool_call", name: "run_postgres_readonly", args: { sql: "SELECT city FROM schools" } },
    { kind: "tool_response", name: "run_postgres_readonly", response: "city\nElsinore" },
  ];

  it("does not pass an exploring query off as the result of a reply that is only text", () => {
    const r = buildRounds(conv([...explored, { kind: "final_answer", text: "None exist.", sql: null, result: null }]))[0];
    expect(r).toMatchObject({ finalText: "None exist.", sql: null, result: null });
  });

  it("still shows the last query of a round that ended without a reply", () => {
    const r = buildRounds(conv(explored))[0];
    expect(r).toMatchObject({ sql: "SELECT city FROM schools", result: "city\nElsinore" });
  });
});
