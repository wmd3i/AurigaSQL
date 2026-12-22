import type { Conversation } from "../state/types";
import type { Round } from "./buildRounds";
import { changedWrites } from "./writeAnswers";
import { writeNoteFor } from "./writeNotes";
import { declinedTurn } from "./writeState";

export type ReplyPart = { kind: "text" | "sql" | "code"; text: string };

// A ``` block; one the model never closed runs to the end of the reply.
const FENCE = /```([\s\S]*?)(?:```|$)/g;
const SQL_LANGUAGE = /^[ \t]*(?:sql|postgresql|postgres|mysql|sqlite|duckdb)\b/i;
const OTHER_LANGUAGE = /^[ \t]*[\w+-]+[ \t]*(?=\r?\n)/;
const SQL_START = /^(?:SELECT|WITH|EXPLAIN)\b/i;

function fencePart(inside: string): ReplyPart {
  if (SQL_LANGUAGE.test(inside)) return { kind: "sql", text: inside.replace(SQL_LANGUAGE, "").trim() };
  if (OTHER_LANGUAGE.test(inside)) return { kind: "code", text: inside.replace(OTHER_LANGUAGE, "").trim() };
  const text = inside.trim();
  return { kind: SQL_START.test(text) ? "sql" : "code", text };
}

/** The agent's reply as prose, SQL blocks and other code blocks, in order. */
export function replyParts(reply: string): ReplyPart[] {
  const parts: ReplyPart[] = [];
  let last = 0;
  for (const match of reply.matchAll(FENCE)) {
    parts.push({ kind: "text", text: reply.slice(last, match.index).trim() }, fencePart(match[1]));
    last = match.index + match[0].length;
  }
  parts.push({ kind: "text", text: reply.slice(last).trim() });
  return parts.filter((part) => part.text);
}

function sameSql(a: string, b: string): boolean {
  const plain = (sql: string) => sql.replace(/\s+/g, " ").replace(/[\s;]+$/, "").trim();
  return plain(a) === plain(b);
}

/** The reply without the SQL its result already shows; null when nothing else is there.
 *  SQL that differs from the result's stays, in its block. */
export function replyWithoutSql(reply: string | null | undefined, resultSql: string | null | undefined): string | null {
  if (!reply?.trim()) return null;
  if (!resultSql) return reply.trim();
  if (sameSql(reply, resultSql)) return null;
  const rest = reply.replace(FENCE, (block, inside: string) => {
    const part = fencePart(inside);
    return part.kind === "sql" && sameSql(part.text, resultSql) ? "\n\n" : block;
  });
  return rest.replace(/\n{3,}/g, "\n\n").trim() || null;
}

/** Canvas: a text card does not repeat the SQL of its turn's answer card; one with nothing else is dropped. */
export function withoutRepeatedSql<T extends { kind: string; body?: string }>(nodes: T[]): T[] {
  const turns: T[][] = [];
  for (const node of nodes) {
    if (node.kind === "question" || turns.length === 0) turns.push([]);
    turns[turns.length - 1].push(node);
  }
  return turns.flatMap((turn) => {
    const answer = turn.find((node) => node.kind === "answer");
    if (!answer) return turn;
    return turn.flatMap((node) => {
      if (node.kind !== "agent_text") return [node];
      const body = replyWithoutSql(node.body, answer.body);
      return body === null ? [] : [{ ...node, body }];
    });
  });
}

/** True when a revert the agent ran in this turn went through: its card lists the rows it restored. */
function agentReverted(conv: Conversation, turn: number): boolean {
  return (conv.revertOutcomes ?? []).some((outcome) => outcome.turn === turn && !outcome.startedByButton);
}

/** Chat: the agent's own words for a round, shown above its result. Null when the write note, or a
 *  changed, declined or restored rows card, already says it. */
export function chatReply(conv: Conversation, round: Pick<Round, "index" | "finalText" | "sql">): string | null {
  const { index, finalText, sql } = round;
  if (writeNoteFor(conv, index, finalText) !== null) return null;
  if (declinedTurn(conv, index) || changedWrites(conv, index).length > 0) return null;
  if (!sql && agentReverted(conv, index)) return null;
  return replyWithoutSql(finalText, sql);
}

/** Chat: false when a finished round shows nothing at all, so the page says that instead of staying blank. */
export function roundHasOutput(conv: Conversation, round: Pick<Round, "index" | "finalText" | "sql" | "result">): boolean {
  return Boolean(round.sql || round.result) || chatReply(conv, round) !== null
    || changedWrites(conv, round.index).length > 0 || agentReverted(conv, round.index);
}
