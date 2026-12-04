import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WriteRowsResult, PREVIEW_ROWS } from "./WriteRowsResult";
import type { WriteSummary } from "../../state/types";

const del = (count: number): WriteSummary => ({
  writeId: "W1", turn: 0, table: "satscores", kind: "delete", rowCount: count, status: "applied", pk: ["cds"],
  rows: Array.from({ length: count }, (_, i) => ({ before: { cds: `c${i}`, sname: `School ${i}` }, after: null })),
});
const text = (html: string) => html.replace(/<[^>]+>/g, " ");

describe("WriteRowsResult", () => {
  it("strikes the deleted rows through, with no title of its own", () => {
    const html = renderToStaticMarkup(<WriteRowsResult writes={[del(3)]} />);
    expect(text(html)).not.toContain("Deleted rows");
    expect(text(html)).not.toContain("3 rows");
    expect(html).toContain("<s");
    expect(html).toContain("School 2");
    expect(html).not.toContain("Show all");
  });

  it("draws no card around the table", () => {
    const html = renderToStaticMarkup(<WriteRowsResult writes={[del(3)]} />);
    expect(html.startsWith('<section class="flex flex-col gap-2">')).toBe(true);
    expect(html).not.toContain("shadow-sm");
  });

  it("shows the first rows of a long delete and offers the rest", () => {
    const html = renderToStaticMarkup(<WriteRowsResult writes={[del(182)]} />);
    expect(html).toContain(`School ${PREVIEW_ROWS - 1}`);
    expect(html).not.toContain(`School ${PREVIEW_ROWS}<`);
    expect(text(html)).toContain("Show all 182 rows");
  });

  it("labels each table when one turn deleted from several", () => {
    const other = { ...del(1), writeId: "W2", table: "frpm" };
    const html = text(renderToStaticMarkup(<WriteRowsResult writes={[del(2), other]} />));
    expect(html).toContain("satscores");
    expect(html).toContain("frpm");
  });
});

describe("WriteRowsResult for updates and inserts", () => {
  it("shows an update as before → after", () => {
    const upd: WriteSummary = {
      writeId: "W3", turn: 0, table: "satscores", kind: "update", rowCount: 1, status: "applied", pk: ["cds"],
      rows: [{ before: { cds: "c1", NumTstTakr: 30 }, after: { cds: "c1", NumTstTakr: 27 } }],
    };
    const html = renderToStaticMarkup(<WriteRowsResult writes={[upd]} />);
    expect(text(html)).not.toContain("Updated rows");
    expect(html).toContain("→");
    expect(html).toContain(">30<");
    expect(html).toContain(">27<");
  });

  it("shows inserts and mixed kinds without a title", () => {
    const ins: WriteSummary = {
      writeId: "W4", turn: 0, table: "schools", kind: "insert", rowCount: 1, status: "applied", pk: ["CDSCode"],
      rows: [{ before: null, after: { CDSCode: "x", School: "Bayview" } }],
    };
    const one = text(renderToStaticMarkup(<WriteRowsResult writes={[ins]} />));
    expect(one).toContain("Bayview");
    expect(one).not.toContain("Added rows");
    const mixed = text(renderToStaticMarkup(<WriteRowsResult writes={[ins, del(1)]} />));
    expect(mixed).toContain("schools");
    expect(mixed).toContain("satscores");
    expect(mixed).not.toContain("Changed rows");
  });
});

describe("WriteRowsResult for a revert", () => {
  it("shows the rows a revert restored, read backwards", () => {
    const upd: WriteSummary = {
      writeId: "W5", turn: 0, table: "orders", kind: "update", rowCount: 1, status: "reverted", pk: ["id"],
      rows: [{ before: { id: 3, status: "pending" }, after: { id: 3, status: "cancelled" } }],
    };
    const html = renderToStaticMarkup(<WriteRowsResult writes={[upd]} restore />);
    expect(text(html)).not.toContain("Restored rows");
    expect(html.indexOf("cancelled")).toBeLessThan(html.indexOf("pending"));
  });

  it("shows a reverted delete as rows that came back, not struck through", () => {
    const html = renderToStaticMarkup(<WriteRowsResult writes={[{ ...del(2), status: "reverted" }]} restore />);
    expect(html).toContain("School 1");
    expect(html).not.toMatch(/<s[ >]/);
  });
});
