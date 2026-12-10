import type { Conversation } from "../../state/types";
import type { CardContent } from "./ThreadNodeCard";

/** While the agent is still finishing the latest round, its applied write stays off the canvas: the
 *  "Add 1 row to schools" line shows up with the round's result, as it does in chat, instead of
 *  above an "AurigaSQL is working…" card. */
export function appliedWhileRunningHidden(conv: Conversation, nodes: CardContent[], running: boolean): CardContent[] {
  if (!running) return nodes;
  const lastTurn = Math.max(0, nodes.filter((node) => node.kind === "question").length - 1);
  let turn = -1;
  return nodes.filter((node) => {
    if (node.kind === "question") turn += 1;
    if (node.kind !== "write_confirm" || Math.max(0, turn) !== lastTurn) return true;
    return conv.writes?.[node.refId ?? ""]?.status !== "applied";
  });
}
