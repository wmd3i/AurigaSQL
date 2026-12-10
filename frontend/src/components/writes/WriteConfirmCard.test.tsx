import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RevertPlan, WriteSummary } from "../../state/types";
import { WriteConfirmCard } from "./WriteConfirmCard";
import { RevertConfirmCard } from "./RevertConfirmCard";
import { RevertOutcomeLine } from "./RevertOutcomeLine";
import { guardAnswer } from "./guardAnswer";

const write: WriteSummary = {
  writeId: "w1", turn: 0, table: "orders", kind: "update", rowCount: 2, status: "pending",
  rows: [
    { before: { id: 1042, status: "pending" }, after: { id: 1042, status: "cancelled" } },
    { before: { id: 1043, status: "pending" }, after: { id: 1043, status: "cancelled" } },
  ],
};
const noop = () => {};
/** The card as plain text: tags dropped, whitespace collapsed. */
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();

function plan(over: Partial<RevertPlan>): RevertPlan {
  return {
    revertId: "r1", sourceId: "s", status: "ok", targetIds: ["w1"], reason: "", startedByButton: false,
    blockedRows: [], sql: [], answering: false,
    writes: [{ writeId: "w1", threadLabel: "Thread A", table: "orders", kind: "update", rows: write.rows }],
    ...over,
  };
}

describe("WriteConfirmCard", () => {
  it("asks a question, shows the rows as before → after and offers Cancel / Apply change", () => {
    const html = renderToStaticMarkup(<WriteConfirmCard variant="chat" write={write} onAnswer={noop} />);
    expect(text(html)).toContain("Update 2 rows in orders?");
    expect(html).not.toContain("paused until you answer");
    expect(text(html)).toContain("id status 1042 pending → cancelled 1043 pending → cancelled");
    expect(html).toContain("<s class=\"rounded bg-danger-soft px-1 text-danger\">pending</s>");
    expect(text(html)).toContain("Nothing changes until you confirm");
    expect(html).toContain(">Cancel</button>");
    expect(html).toContain(">Apply change</button>");
    expect(html.indexOf(">Cancel<")).toBeLessThan(html.indexOf(">Apply change<"));
    expect(html).not.toContain("aria-label");
  });

  it("renders the same content on the canvas", () => {
    const html = renderToStaticMarkup(<WriteConfirmCard variant="canvas" write={write} onAnswer={noop} />);
    expect(text(html)).toContain("Update 2 rows in orders?");
    expect(html).toContain(">Apply change</button>");
  });

  it("shows no demo-copy note under the rows", () => {
    const html = renderToStaticMarkup(<WriteConfirmCard variant="chat" write={write} onAnswer={noop} />);
    expect(html).not.toContain("your copy of");
    expect(html).not.toContain("demo data stays safe");
  });

  it("collapses a discarded write to one line without buttons", () => {
    const html = renderToStaticMarkup(<WriteConfirmCard variant="chat" write={{ ...write, status: "discarded" }} onAnswer={noop} />);
    expect(html).toContain("No changes made");
    expect(html).not.toContain("<button");
  });

  it.each(["applied", "reverted"] as const)("reads the write line for a %s write in chat (the round frame shows a revert)", (status) => {
    const html = renderToStaticMarkup(<WriteConfirmCard variant="chat" write={{ ...write, rowCount: 1, status }} onAnswer={noop} />);
    expect(html).toContain("Update 1 row in orders");
    expect(html).not.toContain("<button");
  });

  it.each([
    ["applied", "Update 1 row in orders"],
    ["reset", "Update 1 row in orders"],
    ["reverted", "Reverted"],
  ] as const)("keeps one line for a %s write on the canvas", (status, line) => {
    const html = renderToStaticMarkup(<WriteConfirmCard variant="canvas" write={{ ...write, rowCount: 1, status }} onAnswer={noop} />);
    expect(html).toContain(line);
    expect(html).not.toContain("<button");
  });

  it("collapses a write discarded for a conflict to the reason", () => {
    const html = renderToStaticMarkup(
      <WriteConfirmCard variant="chat" write={{ ...write, status: "discarded", reason: "conflict" }} onAnswer={noop} />,
    );
    expect(html).toContain("Not applied: data changed since preview");
    expect(html).not.toContain(">Discarded<");
    const declined = renderToStaticMarkup(
      <WriteConfirmCard variant="chat" write={{ ...write, status: "discarded", reason: "declined" }} onAnswer={noop} />,
    );
    expect(declined).toContain("No changes made");
  });

  it("keys rows by the write's primary key and lists inserted values", () => {
    const pgWrite: WriteSummary = {
      ...write, kind: "insert", rowCount: 1, pk: ["customer_id"],
      rows: [{ before: null, after: { name: "Cy", customer_id: 8 } }],
    };
    const html = renderToStaticMarkup(<WriteConfirmCard variant="chat" write={pgWrite} onAnswer={noop} />);
    expect(text(html)).toContain("Add 1 row to orders?");
    expect(text(html)).toContain("customer_id name 8 Cy");
    expect(html).toContain(">Apply change</button>");
  });
});

describe("RevertOutcomeLine", () => {
  it("shows how many rows a settled revert touched, in the collapsed style", () => {
    const html = renderToStaticMarkup(<RevertOutcomeLine variant="chat" restoredRows={3} writes={[]} />);
    expect(html).toContain(">Revert 3 rows<");
    expect(html).toContain("text-muted");
    expect(html).not.toContain("<button");
  });
});

describe("RevertConfirmCard", () => {
  it("ok: asks to revert and puts Revert last", () => {
    const html = renderToStaticMarkup(<RevertConfirmCard variant="chat" plan={plan({})} onAnswer={noop} onDismiss={noop} />);
    expect(text(html)).toContain("Revert 2 rows in orders?");
    expect(html).not.toContain("paused until you answer");
    expect(text(html)).toContain("id status 1042 cancelled → pending");
    expect(html.indexOf(">Cancel<")).toBeLessThan(html.indexOf(">Revert<"));
  });

  it("shows the values a revert removes or puts back, keyed by the primary key", () => {
    const writes = [
      { writeId: "w2", threadLabel: "", table: "customers", kind: "insert", pk: ["customer_id"],
        rows: [{ before: null, after: { name: "Cy", customer_id: 8 } }] },
      { writeId: "w1", threadLabel: "", table: "customers", kind: "delete", pk: ["customer_id"],
        rows: [{ before: { name: "Ann", customer_id: 7 }, after: null }] },
    ];
    const html = renderToStaticMarkup(
      <RevertConfirmCard variant="chat" plan={plan({ writes, targetIds: ["w2", "w1"] })} onAnswer={noop} onDismiss={noop} />,
    );
    expect(text(html)).toContain("Revert 2 rows in customers?");
    expect(text(html)).toContain("customer_id name 8 Cy");
    expect(text(html)).toContain("customer_id name 7 Ann");
    expect(html.indexOf(">8<")).toBeLessThan(html.indexOf(">7<"));
  });

  it("joins a composite key of a blocked row", () => {
    const html = renderToStaticMarkup(
      <RevertConfirmCard
        variant="chat"
        plan={plan({
          status: "blocked", reason: "r",
          blockedRows: [{ table: "lines", key: { order_id: 10, line_no: 3 }, expected: { qty: 1 }, current: { qty: 2 }, foundByWrite: null }],
        })}
        onAnswer={noop}
        onDismiss={noop}
      />,
    );
    expect(html).toContain("1. lines #10/3:");
  });

  it("cascade: lists writes newest first with thread labels and Revert all", () => {
    const writes = [
      { writeId: "w3", threadLabel: "Newest thread", table: "orders", kind: "update", rows: write.rows },
      { writeId: "w2", threadLabel: "Middle thread", table: "orders", kind: "insert", rows: [] },
      { writeId: "w1", threadLabel: "Oldest thread", table: "orders", kind: "update", rows: write.rows },
    ];
    const html = renderToStaticMarkup(
      <RevertConfirmCard variant="canvas" plan={plan({ status: "cascade", writes, targetIds: ["w1"] })} onAnswer={noop} onDismiss={noop} />,
    );
    expect(text(html)).toContain("Revert this and 2 later changes?");
    expect(html.indexOf("Newest thread")).toBeLessThan(html.indexOf("Middle thread"));
    expect(html.indexOf("Middle thread")).toBeLessThan(html.indexOf("Oldest thread"));
    expect(html.indexOf(">Cancel<")).toBeLessThan(html.indexOf(">Revert all<"));
  });

  it("cascade counts later writes as writes minus targets", () => {
    const w = (id: string) => ({ writeId: id, threadLabel: id, table: "t", kind: "update", rows: [] });
    const html = renderToStaticMarkup(
      <RevertConfirmCard
        variant="chat"
        plan={plan({ status: "cascade", writes: [w("w3"), w("w2"), w("w1")], targetIds: ["w1", "w2"] })}
        onAnswer={noop}
        onDismiss={noop}
      />,
    );
    expect(text(html)).toContain("Revert this and 1 later change?");
  });

  it("unwraps decimal and timestamp tags in blocked rows", () => {
    const html = renderToStaticMarkup(
      <RevertConfirmCard
        variant="chat"
        plan={plan({
          status: "blocked", reason: "r",
          blockedRows: [{ table: "t", key: { id: 1 }, expected: { price: { $decimal: "12.50" } }, current: { price: { $ts: "2026-01-02T03:04:05+00:00" } }, foundByWrite: null }],
        })}
        onAnswer={noop}
        onDismiss={noop}
      />,
    );
    expect(html).toContain("price 12.50");
    expect(html).toContain("price 2026-01-02T03:04:05+00:00");
    expect(html).not.toContain("decimal");
    expect(html).not.toContain("$ts");
  });

  it("numbers the lines of a blocked plan, rows then SQL", () => {
    const html = renderToStaticMarkup(
      <RevertConfirmCard
        variant="chat"
        plan={plan({
          status: "blocked", reason: "r",
          blockedRows: [{ table: "orders", key: { id: 1 }, expected: { s: "a" }, current: { s: "b" }, foundByWrite: null }],
          sql: ["UPDATE orders SET s = 'a'"],
        })}
        onAnswer={noop}
        onDismiss={noop}
      />,
    );
    expect(html).toContain("1. orders #1");
    expect(html).toContain("2. UPDATE orders");
  });

  it("disables both buttons while the answer is in flight", () => {
    const html = renderToStaticMarkup(<RevertConfirmCard variant="chat" plan={plan({ answering: true })} onAnswer={noop} onDismiss={noop} />);
    expect(html.match(/disabled=""/g)).toHaveLength(2);
  });

  it("blocked: shows the reason, rows and SQL with only Dismiss", () => {
    const html = renderToStaticMarkup(
      <RevertConfirmCard
        variant="chat"
        plan={plan({
          status: "blocked", reason: "Rows changed outside AurigaSQL",
          blockedRows: [{ table: "orders", key: { id: 1042 }, expected: { status: "cancelled" }, current: { status: "shipped" }, foundByWrite: null }],
          sql: ["UPDATE orders SET status = 'pending' WHERE id = 1042"],
        })}
        onAnswer={noop}
        onDismiss={noop}
      />,
    );
    expect(html).toContain("Rows changed outside AurigaSQL");
    expect(html).toContain("1042");
    expect(html).toContain("shipped");
    expect(html).toContain("UPDATE orders SET status");
    expect(html).toContain(">Dismiss</button>");
    expect(html).not.toContain(">Revert");
    expect(html.match(/<button/g)).toHaveLength(1);
  });

  it("labels a value found by a later write instead of 'now'", () => {
    const html = renderToStaticMarkup(
      <RevertConfirmCard
        variant="chat"
        plan={plan({
          status: "blocked", reason: "r",
          blockedRows: [{ table: "orders", key: { id: 1 }, expected: { status: "a" }, current: { status: "b" }, foundByWrite: "w9" }],
        })}
        onAnswer={noop}
        onDismiss={noop}
      />,
    );
    expect(html).toContain("found by write w9");
    expect(html).not.toContain("now ");
  });

  it("error plan shows the server message with only Dismiss", () => {
    const html = renderToStaticMarkup(
      <RevertConfirmCard variant="chat" plan={plan({ error: "plan expired" })} onAnswer={noop} onDismiss={noop} />,
    );
    expect(html).toContain("plan expired");
    expect(html).toContain(">Dismiss</button>");
    expect(html).not.toContain(">Revert<");
  });
});

describe("guardAnswer", () => {
  it("returns null on success and a one-line message when the answer rejects", async () => {
    expect(await guardAnswer(async () => {})).toBeNull();
    expect(await guardAnswer(async () => { throw new Error("network down\nstack"); })).toBe("network down");
    expect(await guardAnswer(() => { throw "boom"; })).toBe("boom");
  });
});

describe("WriteConfirmCard after Cancel", () => {
  it("reads No changes made at once, while the turn is still ending and after it", () => {
    const declined = { ...write, status: "discarded" as const, reason: "declined" };
    for (const settling of [true, false]) {
      for (const variant of ["chat", "canvas"] as const) {
        const html = renderToStaticMarkup(<WriteConfirmCard variant={variant} write={declined} settling={settling} onAnswer={noop} />);
        expect(html).toContain("No changes made");
        expect(html).not.toContain("Processing");
      }
    }
  });

  it("shows a conflict at once, even while the turn runs", () => {
    const conflict = { ...write, status: "discarded" as const, reason: "conflict" };
    expect(renderToStaticMarkup(<WriteConfirmCard variant="canvas" write={conflict} settling onAnswer={noop} />)).toContain("Not applied: data changed since preview");
  });
});

describe("WriteConfirmCard once applied", () => {
  it("waits for the round's result before showing the line, in chat and on the canvas", () => {
    const applied = { ...write, status: "applied" as const };
    for (const variant of ["chat", "canvas"] as const) {
      expect(renderToStaticMarkup(<WriteConfirmCard variant={variant} write={applied} settling onAnswer={noop} />)).toBe("");
      expect(renderToStaticMarkup(<WriteConfirmCard variant={variant} write={applied} onAnswer={noop} />)).toContain("Update 2 rows in orders");
    }
  });
});
