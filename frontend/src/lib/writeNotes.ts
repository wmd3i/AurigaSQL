import type { Conversation, WriteRejection } from "../state/types";
import { declinedTurn } from "./writeState";
import { changedWrites } from "./writeAnswers";

const COPY: Record<WriteRejection["category"], (r: WriteRejection) => string> = {
  already_matches: () => "No changes made: the data already matches your request.",
  no_rows: () => "No changes made: no rows match your request.",
  unsupported: () => "No changes made: AurigaSQL can only add, edit or delete rows in one table. It can't change the table itself.",
  unsafe_table: () => "No changes made: changes to this table couldn't be undone afterwards, so they're not allowed.",
  too_many_rows: (r) => `No changes made: this would change ${r.rows} rows; at most ${r.limit} can be changed at once.`,
  read_only: () => "No changes made: this data source is read-only.",
};

/** User-facing line for a refused write; null for a category this version does not know. */
export function rejectionNote(rejection: WriteRejection): string | null {
  return COPY[rejection.category]?.(rejection) ?? null;
}

/** The prose of an answer outside ``` code fences, trimmed; null when only code (or nothing) is there. */
export function proseOutsideFences(text: string | null | undefined): string | null {
  if (!text) return null;
  const prose = text.replace(/```[\s\S]*?(```|$)/g, "").trim().replace(/[:：]\s*$/, ".").replace(/\.{2}$/, ".");
  return prose && prose !== "." ? prose : null;
}

function hasLiveWrite(conv: Conversation, turn: number): boolean {
  return Object.values(conv.writes ?? {}).some(
    (w) => w.turn === turn && (w.status === "applied" || w.status === "reverted" || w.status === "reset" || w.status === "pending"),
  );
}

/** True when the round shows only its note: there is a note and no write of the turn is live. */
export function hideResultFor(conv: Conversation, turn: number, finalText: string | null | undefined): boolean {
  return writeNoteFor(conv, turn, finalText) !== null && !hasLiveWrite(conv, turn);
}

/** The muted line shown above a round's result when a write was refused, or the agent explained itself. */
export function writeNoteFor(conv: Conversation, turn: number, answerText: string | null | undefined): string | null {
  const rejection = conv.writeRejections?.[turn];
  if (rejection) {
    if (hasLiveWrite(conv, turn)) return null;
    const note = rejectionNote(rejection);
    if (note) return note;
  }
  // After a declined write the turn closes with "The change was not applied.", which only repeats the card's "No changes made" line.
  if (declinedTurn(conv, turn)) return null;
  // An applied write ends its turn with "Updated 3 rows in orders.", which only repeats the card's line.
  if (changedWrites(conv, turn).length > 0) return null;
  return conv.source?.source_type === "test_write" ? proseOutsideFences(answerText) : null;
}
