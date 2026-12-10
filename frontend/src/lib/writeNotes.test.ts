import { describe, expect, it } from "vitest";
import { hideResultFor, proseOutsideFences, rejectionNote, writeNoteFor } from "./writeNotes";
import type { Conversation } from "../state/types";
import type { DataSource } from "../api/bff";

function conv(extra: Partial<Conversation> = {}, sourceType = "test_write"): Conversation {
  return {
    id: "t1", database: "db", databases: ["db"], mode: "agent", canvasWorkId: null, parentThreadId: null, parentNodeId: null,
    title: "q", summary: null, rawEvents: [], timeline: [], pendingQuestion: null, status: "done", turnInFlight: false,
    sseConnected: true, error: null, createdAt: 1, writes: {}, pendingRevert: null, writeRejections: {},
    source: { id: "s", source_type: sourceType } as DataSource,
    ...extra,
  };
}
const write = (status: "pending" | "applied" | "discarded" | "reverted" | "reset", turn = 0) =>
  ({ writeId: "w1", turn, table: "t", kind: "update" as const, rowCount: 1, rows: [], status });

describe("rejectionNote", () => {
  it("maps each category to its exact copy", () => {
    const n = (category: string, rows: number | null = null, limit: number | null = null) =>
      rejectionNote({ category: category as never, rows, limit });
    expect(n("already_matches")).toBe("No changes made: the data already matches your request.");
    expect(n("no_rows")).toBe("No changes made: no rows match your request.");
    expect(n("unsupported")).toBe("No changes made: AurigaSQL can only add, edit or delete rows in one table. It can't change the table itself.");
    expect(n("unsafe_table")).toBe("No changes made: changes to this table couldn't be undone afterwards, so they're not allowed.");
    expect(n("too_many_rows", 12, 10)).toBe("No changes made: this would change 12 rows; at most 10 can be changed at once.");
    expect(n("read_only")).toBe("No changes made: this data source is read-only.");
  });
});

describe("proseOutsideFences", () => {
  it("strips sql fences and trims", () => {
    expect(proseOutsideFences("```sql\nSELECT 1\n```\n\nI can't drop tables.  ")).toBe("I can't drop tables.");
    expect(proseOutsideFences("Sorry, no.\n```sql\nSELECT 1\n```")).toBe("Sorry, no.");
  });
  it("handles upper-case fences, several fences and an unclosed fence", () => {
    expect(proseOutsideFences("```SQL\nSELECT 1\n```\nNo can do.")).toBe("No can do.");
    expect(proseOutsideFences("A.\n```sql\nSELECT 1\n```\nB.\n```sql\nSELECT 2\n```")).toBe("A.\n\nB.");
    expect(proseOutsideFences("Sorry.\n```sql\nSELECT 1")).toBe("Sorry.");
    expect(proseOutsideFences("```sql\nSELECT 1")).toBeNull();
  });
  it("turns a trailing colon (the table it introduced is hidden) into a full stop", () => {
    expect(proseOutsideFences("The `orders` table (30 rows) is unchanged:")).toBe("The `orders` table (30 rows) is unchanged.");
    expect(proseOutsideFences("Unchanged：")).toBe("Unchanged.");
    expect(proseOutsideFences("Unchanged: \n```sql\nSELECT 1\n```")).toBe("Unchanged.");
    expect(proseOutsideFences("Nothing changed.:")).toBe("Nothing changed.");
    expect(proseOutsideFences("Nothing changed.")).toBe("Nothing changed.");
    expect(proseOutsideFences("Note: nothing changed.")).toBe("Note: nothing changed.");
  });
  it("is null when only code is present", () => {
    expect(proseOutsideFences("```sql\nSELECT 1\n```")).toBeNull();
    expect(proseOutsideFences("  ")).toBeNull();
    expect(proseOutsideFences(null)).toBeNull();
  });
});

describe("writeNoteFor", () => {
  const rejections = { 0: { category: "no_rows" as const, rows: null, limit: null } };

  it("shows the rejection note when nothing was written in that turn", () => {
    expect(writeNoteFor(conv({ writeRejections: rejections }), 0, null)).toBe("No changes made: no rows match your request.");
    expect(writeNoteFor(conv({ writeRejections: rejections, writes: { w1: write("discarded") } }), 0, null))
      .toBe("No changes made: no rows match your request.");
  });

  it("hides it when a write in that turn was applied, reverted or pending", () => {
    for (const status of ["applied", "reverted", "pending"] as const) {
      expect(writeNoteFor(conv({ writeRejections: rejections, writes: { w1: write(status) } }), 0, "Prose here.")).toBeNull();
    }
    // a write in another turn does not hide it
    expect(writeNoteFor(conv({ writeRejections: rejections, writes: { w1: write("applied", 1) } }), 0, null)).not.toBeNull();
  });

  it("prefers the rejection note over prose", () => {
    expect(writeNoteFor(conv({ writeRejections: rejections }), 0, "I could not.")).toBe("No changes made: no rows match your request.");
  });

  it("shows prose for test_write sources only", () => {
    const text = "```sql\nSELECT 1\n```\nI can't remove tables.";
    expect(writeNoteFor(conv(), 0, text)).toBe("I can't remove tables.");
    expect(writeNoteFor(conv({}, "demo"), 0, text)).toBeNull();
    expect(writeNoteFor(conv({ source: undefined }), 0, text)).toBeNull();
  });

  it("copes with conversations saved before writeRejections existed", () => {
    expect(writeNoteFor(conv({ writeRejections: undefined }), 0, null)).toBeNull();
  });
});

describe("hideResultFor", () => {
  const rej = { 0: { category: "no_rows" as const, rows: null, limit: null } };
  const prose = "I can't drop tables.";

  it("hides for a rejection or test_write prose with no live write", () => {
    expect(hideResultFor(conv({ writeRejections: rej }), 0, null)).toBe(true);
    expect(hideResultFor(conv({ writeRejections: rej, writes: { w1: write("discarded") } }), 0, null)).toBe(true);
    expect(hideResultFor(conv(), 0, prose)).toBe(true);
  });

  it("shows the result of a reset round like an applied one", () => {
    expect(hideResultFor(conv({ writes: { w1: write("reset") } }), 0, "Done.")).toBe(false);
    expect(writeNoteFor(conv({ writeRejections: { 0: { category: "no_rows", rows: null, limit: null } }, writes: { w1: write("reset") } }), 0, null)).toBeNull();
  });

  it("shows the result when a write of the turn is applied, reverted or pending", () => {
    for (const status of ["applied", "reverted", "pending"] as const) {
      expect(hideResultFor(conv({ writeRejections: rej, writes: { w1: write(status) } }), 0, prose)).toBe(false);
      expect(hideResultFor(conv({ writes: { w1: write(status) } }), 0, prose)).toBe(false);
    }
  });

  it("shows the result for rounds without a note", () => {
    expect(hideResultFor(conv(), 0, null)).toBe(false);
    expect(hideResultFor(conv(), 0, "```sql\nSELECT 1\n```")).toBe(false);
    expect(hideResultFor(conv({}, "demo"), 0, prose)).toBe(false);
    expect(hideResultFor(conv({ writeRejections: rej }), 1, null)).toBe(false);
  });
});

describe("declined write", () => {
  it("drops the agent's closing words after the user declined the turn's write", () => {
    const declined = conv({ writes: { w1: { ...write("discarded"), reason: "declined" } } });
    expect(writeNoteFor(declined, 0, "The change was not applied.")).toBeNull();
    expect(hideResultFor(declined, 0, "The change was not applied.")).toBe(false);
  });

  it("keeps them after a conflict, when the agent may explain or ask again", () => {
    const conflict = conv({ writes: { w1: { ...write("discarded"), reason: "conflict" } } });
    expect(writeNoteFor(conflict, 0, "The data changed.")).toBe("The data changed.");
  });
});

describe("applied write", () => {
  it("drops the closing line, which only repeats the card's line", () => {
    expect(writeNoteFor(conv({ writes: { w1: write("applied") } }), 0, "Updated 1 row in t.")).toBeNull();
    const del = { ...write("applied"), kind: "delete" as const };
    expect(writeNoteFor(conv({ writes: { w1: del } }), 0, "Deleted 1 row from t.")).toBeNull();
    expect(writeNoteFor(conv({ writes: { w1: { ...del, status: "reverted" } } }), 0, "Deleted 1 row from t.")).toBeNull();
  });
});
