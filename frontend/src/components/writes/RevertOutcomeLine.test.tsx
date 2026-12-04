import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RevertOutcomeLine } from "./RevertOutcomeLine";
import type { WriteSummary } from "../../state/types";

const text = (html: string) => html.replace(/<[^>]+>/g, " ");
const upd: WriteSummary = {
  writeId: "W1", turn: 0, table: "orders", kind: "update", rowCount: 1, status: "reverted", pk: ["id"],
  rows: [{ before: { id: 3, status: "pending" }, after: { id: 3, status: "cancelled" } }],
};

describe("RevertOutcomeLine", () => {
  it("shows the restored rows under the line", () => {
    const html = text(renderToStaticMarkup(<RevertOutcomeLine variant="canvas" restoredRows={1} writes={[upd]} />));
    expect(html).toContain("Restore 1 row in orders");
    expect(html).toContain("pending");
    expect(html).not.toContain("Restored rows");
  });

  it("is just the line when the writes are unknown", () => {
    const html = text(renderToStaticMarkup(<RevertOutcomeLine variant="chat" restoredRows={3} writes={[]} />));
    expect(html).toContain("Revert 3 rows");
    expect(html).not.toContain("pending");
  });
});
