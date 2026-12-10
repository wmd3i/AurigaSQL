import { useState } from "react";
import type { WriteSummary } from "../../state/types";
import { RowDiffTable } from "./RowDiffTable";
import { diffTable, restoreTable, rowsLabel } from "./rowTable";

/** How many changed rows show before "Show all". */
export const PREVIEW_ROWS = 10;

/** The result of a round that changed data: the rows the writes changed, from the writes themselves
 *  (updates as before → after, added rows in green, deleted rows struck through). With `restore`,
 *  the rows a revert of these writes put back: each write read backwards. No title of its own: the
 *  line above it ("Delete 182 rows from satscores", "Add back 182 rows to satscores") already says what changed. */
export function WriteRowsResult({
  writes,
  restore = false,
}: {
  writes: WriteSummary[];
  restore?: boolean;
}) {
  const [all, setAll] = useState(false);
  const total = writes.reduce((n, w) => n + w.rows.length, 0);
  let budget = all ? Infinity : PREVIEW_ROWS;
  const parts = writes.map((w) => {
    const rows = w.rows.slice(0, Math.max(0, budget));
    budget -= rows.length;
    return { write: w, rows };
  });
  return (
    // No card of its own, in chat or on the canvas: the table sits right under the line that says what changed.
    <section className="flex flex-col gap-2">
      {parts.map(({ write, rows }) =>
        rows.length > 0 ? (
          <div key={write.writeId} className="flex flex-col gap-1">
            {writes.length > 1 && <div className="text-[11px] font-medium text-muted">{write.table}</div>}
            {/* Tall enough for the first rows without an inner scroll. */}
            <RowDiffTable table={restore ? restoreTable(write.kind, rows, write.pk) : diffTable(write.kind, rows, write.pk)} tall />
          </div>
        ) : null,
      )}
      {total > PREVIEW_ROWS && (
        <button
          type="button"
          onClick={() => setAll((open) => !open)}
          className="nodrag nopan self-start rounded-md px-1 text-[12px] font-medium text-muted hover:text-ink"
        >
          {all ? "Show fewer" : `Show all ${rowsLabel(total)}`}
        </button>
      )}
    </section>
  );
}
