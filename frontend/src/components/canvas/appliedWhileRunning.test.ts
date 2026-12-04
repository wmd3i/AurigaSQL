import { describe, expect, it } from "vitest";
import { appliedWhileRunningHidden } from "./appliedWhileRunning";
import type { CardContent } from "./ThreadNodeCard";
import type { Conversation } from "../../state/types";

const nodes = [
  { id: "q0", kind: "question", body: "first" },
  { id: "c0", kind: "write_confirm", refId: "w0", body: "" },
  { id: "q1", kind: "question", body: "second" },
  { id: "c1", kind: "write_confirm", refId: "w1", body: "" },
] as unknown as CardContent[];

const conv = (over: Partial<Conversation>) => ({
  writes: { w0: { status: "applied", turn: 0 }, w1: { status: "applied", turn: 1 } },
  ...over,
}) as unknown as Conversation;

const ids = (list: CardContent[]) => list.map((n) => n.id);

describe("appliedWhileRunningHidden", () => {
  it("keeps the latest round's applied write off the canvas while the agent is finishing", () => {
    expect(ids(appliedWhileRunningHidden(conv({}), nodes, true))).toEqual(["q0", "c0", "q1"]);
  });

  it("shows it once the round is over", () => {
    expect(ids(appliedWhileRunningHidden(conv({}), nodes, false))).toEqual(["q0", "c0", "q1", "c1"]);
  });

  it("keeps a write that still asks, or was turned down", () => {
    for (const status of ["pending", "discarded"]) {
      const c = conv({ writes: { w0: { status: "applied", turn: 0 }, w1: { status, turn: 1 } } } as unknown as Partial<Conversation>);
      expect(ids(appliedWhileRunningHidden(c, nodes, true))).toEqual(["q0", "c0", "q1", "c1"]);
    }
  });
});
