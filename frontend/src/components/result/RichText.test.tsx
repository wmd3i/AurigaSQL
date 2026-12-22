import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ReplyText } from "./ReplyText";
import { RichText } from "./RichText";

const html = (text: string) => renderToStaticMarkup(<RichText text={text} />);
const count = (markup: string, tag: string) => markup.split(`<${tag}`).length - 1;

describe("RichText", () => {
  it("does not turn a number that ends a sentence into a list item", () => {
    const out = html("The school opened in 2019. It has 41 rooms.");
    expect(out).toContain("opened in 2019. It has");
    expect(count(out, "p")).toBe(1);
    expect(html("Only 1. The rest are closed.")).toContain("Only 1. The rest");
  });
  it("breaks an inline 1. 2. 3. list onto its own lines", () => {
    const out = html("Pick one: 1. By city 2. By county 3. By year");
    expect(out).toContain("<span>By city</span>");
    expect(out).toContain("<span>By county</span>");
    expect(out).toContain("<span>By year</span>");
  });
  it("keeps a list that is already on separate lines", () => {
    const out = html("1. By city\n2. By county");
    expect(out).toContain("<span>By city</span>");
    expect(out).toContain("<span>By county</span>");
  });
  it("does not read a line that starts with a year as a list item", () => {
    expect(html("It opened in\n2019. It closed later.")).toContain("2019. It closed later.");
  });
});

describe("ReplyText", () => {
  const reply = (text: string) => renderToStaticMarkup(<ReplyText text={text} />);

  it("formats the prose", () => {
    expect(reply("There are **4** circuits.")).toContain(">4</strong>");
  });
  it("shows a SQL block as code, without the fence", () => {
    const out = reply("Or by name:\n```sql\nSELECT name FROM t\n```");
    expect(out).toContain("Or by name:");
    expect(out).toContain("<pre");
    expect(out).toContain("SELECT");
    expect(out).not.toContain("```");
  });
  it("keeps other code as written", () => {
    expect(reply("```\nUK | 4\n```")).toContain("UK | 4");
  });
  it("escapes markup in the reply", () => {
    expect(reply("<b>x</b>")).toContain("&lt;b&gt;x&lt;/b&gt;");
  });
});
