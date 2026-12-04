import { describe, expect, it } from "vitest";
import { humanizeToolName } from "./toolLabels";

describe("humanizeToolName", () => {
  it("names the write tools after what they do: ask the user", () => {
    expect(humanizeToolName("write_data")).toBe("Request approval");
    expect(humanizeToolName("revert_data")).toBe("Request revert");
  });
});
