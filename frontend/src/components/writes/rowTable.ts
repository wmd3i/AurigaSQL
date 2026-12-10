import type { WriteRow } from "../../state/types";
import { changedColumns, keyColumns, show } from "./formatRows";

export type DiffCell = { before?: string; after?: string };
export type DiffRow = { key: string; change: "insert" | "delete" | "update"; cells: DiffCell[] };
export type DiffTable = { keyHeader: string; columns: string[]; rows: DiffRow[] };

type Row = Record<string, unknown> | null;

function changeOf(kind: string, { before, after }: WriteRow): DiffRow["change"] {
  if (kind === "insert" || (!before && after)) return "insert";
  if (kind === "delete" || (before && !after)) return "delete";
  return "update";
}

/** A write's rows as a table: the key column, then the changed columns of updated rows and every
 *  column of inserted or deleted rows. An updated cell carries before and after; an unchanged cell,
 *  an inserted cell and a deleted cell carry only the value that is there. */
export function diffTable(kind: string, rows: WriteRow[], pk?: string[]): DiffTable {
  const first = rows[0];
  const key = keyColumns(first?.before ?? first?.after ?? null, pk);
  const changes = rows.map((row) => changeOf(kind, row));
  const updated = changedColumns(rows.filter((_, i) => changes[i] === "update"));
  const columns: string[] = [];
  const add = (column: string) => {
    if (!key.includes(column) && !columns.includes(column)) columns.push(column);
  };
  rows.forEach((row, i) => {
    if (changes[i] === "update") updated.forEach(add);
    else Object.keys((changes[i] === "insert" ? row.after : row.before) ?? {}).forEach(add);
  });
  const keyOf = (row: Row) => key.map((c) => show(row?.[c])).join("/");
  return {
    keyHeader: key.join("/") || "row",
    columns,
    rows: rows.map((row, i) => {
      const change = changes[i]!;
      const cells = columns.map((c): DiffCell => {
        if (change === "insert") return { after: row.after && c in row.after ? show(row.after[c]) : "" };
        if (change === "delete") return { before: row.before && c in row.before ? show(row.before[c]) : "" };
        const before = show(row.before?.[c]);
        const after = show(row.after?.[c]);
        return before === after ? { after } : { before, after };
      });
      return { key: keyOf(change === "insert" ? row.after : row.before), change, cells };
    }),
  };
}

const INVERSE_KIND: Record<string, string> = { insert: "delete", delete: "insert", update: "update" };

/** A write read backwards, which is what reverting it does to its rows. */
export function restoreTable(kind: string, rows: WriteRow[], pk?: string[]): DiffTable {
  return diffTable(INVERSE_KIND[kind] ?? kind, rows.map((r) => ({ before: r.after, after: r.before })), pk);
}

export function rowsLabel(n: number): string {
  return `${n} ${n === 1 ? "row" : "rows"}`;
}

const VERBS: Record<string, [string, string]> = { insert: ["Add", "to"], update: ["Update", "in"], delete: ["Delete", "from"] };

/** A write in one line, as the settled card shows it: "Update 3 rows in orders", "Add 1 row to orders". */
export function writeLine(kind: string, rowCount: number, table: string): string {
  const [verb, prep] = VERBS[kind] ?? ["Change", "in"];
  return `${verb} ${rowsLabel(rowCount)} ${prep} ${table}`;
}

/** The confirm card's question: "Update 3 rows in orders?", "Delete 2 rows from orders?" */
export function writeQuestion(kind: string, rowCount: number, table: string): string {
  return `${writeLine(kind, rowCount, table)}?`;
}

const UNDO: Record<string, [string, string]> = { insert: ["Remove", "from"], delete: ["Add back", "to"], update: ["Restore", "in"] };

/** A revert that went through, by what it did to the rows: "Remove 1 row from schools" (an insert
 *  undone), "Add back 182 rows to satscores" (a delete undone), "Restore 3 rows in orders" (an
 *  update undone). Mixed kinds, or writes no longer known: "Revert 5 rows in 2 tables", "Revert 3 rows". */
export function revertLine(rows: number, writes: { kind: string; table: string }[]): string {
  const count = rowsLabel(rows);
  if (writes.length === 0) return `Revert ${count}`;
  const tables = [...new Set(writes.map((w) => w.table))];
  const where = tables.length === 1 ? tables[0] : `${tables.length} tables`;
  const kinds = new Set(writes.map((w) => w.kind));
  const undo = kinds.size === 1 ? UNDO[writes[0]!.kind] : undefined;
  return undo ? `${undo[0]} ${count} ${undo[1]} ${where}` : `Revert ${count} in ${where}`;
}

