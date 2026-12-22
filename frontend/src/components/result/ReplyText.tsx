import { cn } from "../../lib/cn";
import { replyParts } from "../../lib/finalReply";
import { SqlCodeBlock } from "./ProcessTimeline";
import { RichText } from "./RichText";

/** The agent's reply: formatted prose, with its code blocks shown as code. */
export function ReplyText({ text, className }: { text: string; className?: string }) {
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      {replyParts(text).map((part, i) => {
        if (part.kind === "text") return <RichText key={i} text={part.text} />;
        if (part.kind === "sql") return <SqlCodeBlock key={i} sql={part.text} />;
        return (
          <pre key={i} className="overflow-auto whitespace-pre rounded-2xl bg-hover/85 px-4 py-3 font-mono text-[12.5px] leading-relaxed text-ink">
            {part.text}
          </pre>
        );
      })}
    </div>
  );
}
