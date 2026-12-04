import type { BlockedRow, Conversation, RevertPlan, WriteSummary } from "../state/types";

const STATUS_RANK: Record<WriteSummary["status"], number> = { pending: 0, applied: 1, discarded: 1, reverted: 2, reset: 3 };

/** True when a write status must not replace the current one (a newer fact is already known). */
export function isStale(next: WriteSummary["status"], current: WriteSummary["status"]): boolean {
  return STATUS_RANK[next] < STATUS_RANK[current];
}

/** A plan still waiting on, or being answered by, the user. Blocked and failed plans are not. */
export function isLivePlan(plan: RevertPlan | null | undefined): plan is RevertPlan {
  return !!plan && plan.status !== "blocked" && !plan.error;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Backend blocked_rows (snake_case) to BlockedRow[]; anything malformed is skipped. */
export function toBlockedRows(value: unknown): BlockedRow[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const row = asRecord(item);
    if (!row || typeof row.table !== "string") return [];
    return [{
      table: row.table, key: asRecord(row.key) ?? {}, expected: asRecord(row.expected), current: asRecord(row.current),
      foundByWrite: typeof row.found_by_write === "string" ? row.found_by_write : null,
    }];
  });
}

export type RevertButtonState = {
  status: "none" | "available" | "reverted" | "reset" | "waiting";
  writeIds: string[];
};

/** State of one round's "Revert" button, from the writes the agent made in that turn. */
export function revertStateForTurn(conv: Conversation, turn: number): RevertButtonState {
  const writes = Object.values(conv.writes ?? {}).filter((w) => w.turn === turn);
  const settled = writes.filter((w) => w.status === "applied" || w.status === "reverted" || w.status === "reset");
  const waiting = writes.some((w) => w.status === "pending")
    || (isLivePlan(conv.pendingRevert) && conv.pendingRevert.writes.some((pw) => writes.some((w) => w.writeId === pw.writeId)));
  if (waiting) return { status: "waiting", writeIds: settled.map((w) => w.writeId) };
  if (settled.length === 0) return { status: "none", writeIds: [] };
  if (settled.some((w) => w.status === "reset") && !settled.some((w) => w.status === "applied")) {
    return { status: "reset", writeIds: [] };
  }
  const allReverted = settled.every((w) => w.status === "reverted");
  return {
    status: allReverted ? "reverted" : "available",
    writeIds: settled.filter((w) => w.status === "applied").map((w) => w.writeId),
  };
}

/** Tooltip for a Revert control in each state. */
export function revertTooltip(status: RevertButtonState["status"], sourceName?: string): string {
  switch (status) {
    case "none": return "No data changed in this round";
    case "reverted": return "Already reverted";
    case "reset": return `${sourceName ?? "The database"} was reset to the original`;
    case "waiting": return "Waiting for confirmation";
    default: return "Revert this change";
  }
}

/** True once every applied write of the turn has been reverted (and there is at least one). */
export function isTurnReverted(conv: Conversation, turn: number): boolean {
  return revertStateForTurn(conv, turn).status === "reverted";
}

/** True when every write the agent asked for in this turn was turned down (Cancel, a timeout
 *  or Stop), not a conflict, after which the agent may ask again. The agent still finishes the
 *  turn in the background, but the round shows nothing more than its "No changes made" line. */
export function declinedTurn(conv: Conversation, turn: number): boolean {
  const writes = Object.values(conv.writes ?? {}).filter((w) => w.turn === turn);
  return writes.length > 0 && writes.every((w) => w.status === "discarded" && w.reason !== "conflict");
}

/** True once the user cancelled the revert the agent asked for in the latest turn: the server ends
 *  that turn right away, so no progress shows meanwhile. A confirmed or failed revert does not count. */
export function revertDeclined(conv: Conversation): boolean {
  if (conv.pendingRevert) return false;
  for (let i = conv.rawEvents.length - 1; i >= 0; i--) {
    const type = conv.rawEvents[i].type;
    if (type === "revert_confirmation_request") return true;
    if (type === "user_message" || type === "write_reverted" || type === "revert_blocked") return false;
  }
  return false;
}

/** True when the running turn shows no progress: a card waits for the user, or the user just
 *  declined the turn's write or the agent's revert. */
export function quietTurn(conv: Conversation, turn: number): boolean {
  return awaitingConfirmation(conv) || declinedTurn(conv, turn) || revertDeclined(conv);
}

/** True while a write or a revert waits for the user's answer: the agent is paused, so the
 *  progress card gives way to the confirm card. */
export function awaitingConfirmation(conv: Conversation): boolean {
  if (Object.values(conv.writes ?? {}).some((w) => w.status === "pending")) return true;
  return isLivePlan(conv.pendingRevert) && !conv.pendingRevert.answering;
}

export type RoundChange = { state: "changed" | "reverted"; rows: number; tables: string[]; kinds: WriteSummary["kind"][] };

/** What a round did to the data, for the chip at its top: null for a round that changed nothing. */
export function roundChange(conv: Conversation, turn: number): RoundChange | null {
  const settled = Object.values(conv.writes ?? {}).filter(
    (w) => w.turn === turn && (w.status === "applied" || w.status === "reverted" || w.status === "reset"),
  );
  if (settled.length === 0) return null;
  // A reset write was applied once; the round still shows what it changed.
  const applied = settled.filter((w) => w.status === "applied" || w.status === "reset");
  const shown = applied.length > 0 ? applied : settled;
  const tables = [...new Set(shown.map((w) => w.table))];
  const kinds = [...new Set(shown.map((w) => w.kind))];
  return { state: applied.length > 0 ? "changed" : "reverted", rows: shown.reduce((n, w) => n + w.rowCount, 0), tables, kinds };
}

const TAG_VERBS: Record<WriteSummary["kind"], string> = { delete: "Deleted", update: "Updated", insert: "Added" };

/** The canvas tag: "Deleted 182 rows", "Updated 3 rows", "Added 1 row", "Changed 5 rows" for a mix; "Reverted". */
export function roundTagLabel(change: RoundChange): string {
  if (change.state === "reverted") return "Reverted";
  const verb = change.kinds.length === 1 ? TAG_VERBS[change.kinds[0]!] : "Changed";
  return `${verb} ${change.rows} ${change.rows === 1 ? "row" : "rows"}`;
}

/** "Changed data · 3 rows in orders", "Changed data · 5 rows in 2 tables", "Reverted · 3 rows in orders". */
export function roundChangeText(change: RoundChange): string {
  const rows = `${change.rows} ${change.rows === 1 ? "row" : "rows"}`;
  const where = change.tables.length === 1 ? change.tables[0] : `${change.tables.length} tables`;
  return `${change.state === "reverted" ? "Reverted" : "Changed data"} · ${rows} in ${where}`;
}
