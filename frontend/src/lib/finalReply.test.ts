import { describe, expect, it } from "vitest";
import { chatReply, replyParts, roundHasOutput, replyWithoutSql, withoutRepeatedSql } from "./finalReply";
import type { Conversation } from "../state/types";
import type { DataSource } from "../api/bff";

const SQL = "SELECT COUNT(*) FROM circuits WHERE country = 'UK'";
const PROSE = 'After the revert, 4 circuits are stored as "UK" and 0 as "United Kingdom".';

function conv(extra: Partial<Conversation> = {}, sourceType = "demo"): Conversation {
  return {
    id: "t1", database: "db", databases: ["db"], mode: "agent", canvasWorkId: null, parentThreadId: null, parentNodeId: null,
    title: "q", summary: null, rawEvents: [], timeline: [], pendingQuestion: null, status: "done", turnInFlight: false,
    sseConnected: true, error: null, createdAt: 1, writes: {}, pendingRevert: null, writeRejections: {},
    source: { id: "s", source_type: sourceType } as DataSource,
    ...extra,
  };
}

describe("replyParts", () => {
  it("splits prose and SQL blocks in order", () => {
    expect(replyParts(`Before.\n\`\`\`sql\n${SQL}\n\`\`\`\nAfter.`)).toEqual([
      { kind: "text", text: "Before." }, { kind: "sql", text: SQL }, { kind: "text", text: "After." },
    ]);
  });
  it("reads dialect names, a block on one line and a block the model never closed as SQL", () => {
    expect(replyParts("```SQLite\nSELECT 1\n```")).toEqual([{ kind: "sql", text: "SELECT 1" }]);
    expect(replyParts("```sql SELECT 1```")).toEqual([{ kind: "sql", text: "SELECT 1" }]);
    expect(replyParts("```sql\nSELECT 1")).toEqual([{ kind: "sql", text: "SELECT 1" }]);
  });
  it("tells SQL from other code when the block names no language", () => {
    expect(replyParts("```\nWITH a AS (SELECT 1) SELECT * FROM a\n```")).toEqual([{ kind: "sql", text: "WITH a AS (SELECT 1) SELECT * FROM a" }]);
    expect(replyParts("```\nUK | 4\n```")).toEqual([{ kind: "code", text: "UK | 4" }]);
    expect(replyParts("```json\n{\"a\": 1}\n```")).toEqual([{ kind: "code", text: "{\"a\": 1}" }]);
  });
  it("leaves out empty parts", () => {
    expect(replyParts("  \n```sql\n```\n ")).toEqual([]);
  });
});

describe("replyWithoutSql", () => {
  it("keeps only the prose when the SQL is the result's own", () => {
    expect(replyWithoutSql(`\`\`\`sql\n${SQL}\n\`\`\`\n\n${PROSE}`, SQL)).toBe(PROSE);
  });
  it("ignores layout and a closing semicolon when comparing", () => {
    expect(replyWithoutSql("```sql\nSELECT a\n  FROM t;\n```\nDone.", "SELECT a FROM t")).toBe("Done.");
  });
  it("is null when nothing but that SQL is there, in a block or bare", () => {
    expect(replyWithoutSql(`\`\`\`sql\n${SQL}\n\`\`\``, SQL)).toBeNull();
    expect(replyWithoutSql(`${SQL};`, SQL)).toBeNull();
    expect(replyWithoutSql("  ", SQL)).toBeNull();
    expect(replyWithoutSql(null, SQL)).toBeNull();
  });
  it("keeps SQL that differs from the result's", () => {
    const text = "Or by name:\n```sql\nSELECT name FROM t\n```";
    expect(replyWithoutSql(text, SQL)).toBe(text);
  });
  it("leaves a reply without a result alone", () => {
    expect(replyWithoutSql(PROSE, null)).toBe(PROSE);
  });
});

describe("withoutRepeatedSql", () => {
  const q = { id: "q", kind: "question", body: "?" };
  const answer = { id: "a", kind: "answer", body: SQL };
  const text = (body: string) => ({ id: "t", kind: "agent_text", body });

  it("drops a text card that only repeats the answer card's SQL", () => {
    expect(withoutRepeatedSql([q, answer, text(`\`\`\`sql\n${SQL}\n\`\`\``)])).toEqual([q, answer]);
  });
  it("leaves only the sentence on a card that has both, under the same id", () => {
    expect(withoutRepeatedSql([q, answer, text(`\`\`\`sql\n${SQL}\n\`\`\`\n${PROSE}`)])).toEqual([q, answer, text(PROSE)]);
  });
  it("compares with the answer of the same turn only", () => {
    const later = text(`\`\`\`sql\n${SQL}\n\`\`\``);
    expect(withoutRepeatedSql([q, answer, q, later])).toEqual([q, answer, q, later]);
  });
  it("does not touch other cards", () => {
    const nodes = [q, { id: "x", kind: "thinking", body: `\`\`\`sql\n${SQL}\n\`\`\`` }, answer];
    expect(withoutRepeatedSql(nodes)).toEqual(nodes);
  });
});

describe("chatReply", () => {
  const round = (finalText: string | null, sql: string | null = null) => ({ index: 0, finalText, sql });
  const write = { writeId: "w1", turn: 0, table: "t", kind: "update" as const, rowCount: 1, rows: [] };

  it("shows a reply that has no SQL, on every kind of source", () => {
    expect(chatReply(conv(), round(PROSE))).toBe(PROSE);
    expect(chatReply(conv({}, "connection"), round(PROSE))).toBe(PROSE);
    expect(chatReply(conv({ source: undefined }), round(PROSE))).toBe(PROSE);
  });
  it("shows the sentence next to the result without its SQL", () => {
    expect(chatReply(conv(), round(`\`\`\`sql\n${SQL}\n\`\`\`\n${PROSE}`, SQL))).toBe(PROSE);
  });
  it("is null when the write note already speaks for the round", () => {
    expect(chatReply(conv({}, "test_write"), round(PROSE))).toBeNull();
    expect(chatReply(conv({ writeRejections: { 0: { category: "no_rows", rows: null, limit: null } } }), round(PROSE))).toBeNull();
  });
  it("is null when a write or a declined change already says it", () => {
    expect(chatReply(conv({ writes: { w1: { ...write, status: "applied" } } }), round("Updated 1 row in t."))).toBeNull();
    expect(chatReply(conv({ writes: { w1: { ...write, status: "discarded" } } }), round("The change was not applied."))).toBeNull();
  });
});

describe("a round whose revert went through", () => {
  const outcome = { revertId: "r1", turn: 0, restoredRows: 4, writeIds: ["w1"], startedByButton: false };
  const said = { index: 0, finalText: "Reverted: 4 rows restored.", sql: null, result: null };

  it("leaves it to the restored rows card, and is not called empty", () => {
    const reverted = conv({ revertOutcomes: [outcome] });
    expect(chatReply(reverted, said)).toBeNull();
    expect(roundHasOutput(reverted, said)).toBe(true);
  });
  it("still shows what the agent says about a query it ran afterwards", () => {
    expect(chatReply(conv({ revertOutcomes: [outcome] }), { ...said, finalText: PROSE, sql: SQL })).toBe(PROSE);
  });
  it("keeps the reply of a round whose change was reverted later from its button", () => {
    expect(chatReply(conv({ revertOutcomes: [{ ...outcome, startedByButton: true }] }), { ...said, finalText: PROSE })).toBe(PROSE);
  });
  it("says so when the user turned the revert down", () => {
    expect(chatReply(conv(), { ...said, finalText: "Nothing was reverted." })).toBe("Nothing was reverted.");
  });
});

describe("roundHasOutput", () => {
  const empty = { index: 0, finalText: null, sql: null, result: null };
  it("is false for a round with nothing to show", () => {
    expect(roundHasOutput(conv(), empty)).toBe(false);
  });
  it("is true with a reply, SQL, a result or changed rows", () => {
    const write = { writeId: "w1", turn: 0, table: "t", kind: "update" as const, rowCount: 1, rows: [], status: "applied" as const };
    expect(roundHasOutput(conv(), { ...empty, finalText: PROSE })).toBe(true);
    expect(roundHasOutput(conv(), { ...empty, sql: SQL })).toBe(true);
    expect(roundHasOutput(conv(), { ...empty, result: "n\n1" })).toBe(true);
    expect(roundHasOutput(conv({ writes: { w1: write } }), empty)).toBe(true);
  });
});
