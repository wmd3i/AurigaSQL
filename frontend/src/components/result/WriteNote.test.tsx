import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { WriteNote, WriteNoteGate } from "./WriteNote";

describe("WriteNote", () => {
  it("renders the text as muted plain text", () => {
    const html = renderToStaticMarkup(<WriteNote text="No changes made: <b>x</b>" />);
    expect(html).toContain("No changes made: &lt;b&gt;x&lt;/b&gt;");
    expect(html).toContain("text-faint");
  });
  it("carries its own bottom margin so no wrapper is needed", () => {
    expect(renderToStaticMarkup(<WriteNote text="x" />)).toContain("mb-1");
  });
  it("renders nothing without text", () => {
    expect(renderToStaticMarkup(<WriteNote text={null} />)).toBe("");
  });
});

describe("WriteNoteGate", () => {
  const round = (hide: boolean) => renderToStaticMarkup(
    <div><WriteNote text="No changes made." /><WriteNoteGate hide={hide}><table>rows</table></WriteNoteGate></div>,
  );
  it("shows only the note for a note-only round", () => {
    const html = round(true);
    expect(html).toContain("No changes made.");
    expect(html).not.toContain("<table>");
  });
  it("keeps the result for a normal round or one with an applied write", () => {
    expect(round(false)).toContain("<table>rows</table>");
  });
});
