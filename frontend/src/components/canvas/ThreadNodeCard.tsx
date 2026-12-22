import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ErrorText } from "../ErrorText";
import { ReplyText } from "../result/ReplyText";
import { RoundTag, WriteNote, WriteNoteGate } from "../result/WriteNote";
import type { RoundChange } from "../../lib/writeState";
import { Handle, Position, type NodeProps, type Node } from "@xyflow/react";
import {
  ArrowUp,
  BookOpenText,
  Check,
  ChevronDown,
  ChevronRight,
  Columns3,
  Copy,
  Database,
  GitBranch,
  Loader2,
  RotateCcw,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { cn } from "../../lib/cn";
import { useAccount } from "../../state/accountContext";
import { UserAvatar } from "../account/UserAvatar";
import type { ThreadNode } from "../../lib/buildNodes";
import type { RevertOutcome, RevertPlan, WriteSummary } from "../../state/types";
import { WriteConfirmCard } from "../writes/WriteConfirmCard";
import { RevertConfirmCard } from "../writes/RevertConfirmCard";
import { RevertOutcomeLine } from "../writes/RevertOutcomeLine";
import { WriteRowsResult } from "../writes/WriteRowsResult";
import { formatCell, parseResultTable } from "../../lib/parseResultTable";
import { stripSystemNote } from "../../lib/stripSystemNote";
import { getCanvasTone, type CanvasToneId } from "../../lib/canvasTones";
import { DetailBlock, SqlCodeBlock } from "../result/ProcessTimeline";
import { useSelectedModelLabel } from "../../state/modelContext";
import { cardLabel, toolActionLabel, toolGroupButtonLabel } from "./cardKind";
import { isRunSqlTool, isSqlInputTool, isValidationTool } from "../../lib/toolLabels";
import { cardCopyPayload, writeCopyPayload, type CopyableCard } from "../../lib/cardCopy";
import { ToolResultView } from "./ToolPresentation";
import { ActionPillRow, RevertPill, pillClass } from "./RevertPill";
import type { RevertButtonState } from "../../lib/writeState";

/** Real action nodes come from buildNodes; "working" (ghost while the agent
 *  runs) and "error" are synthesized per-thread by CanvasPage — every action
 *  and outcome is a visible node (transparency rule). */
export type CardContent =
  | ThreadNode
  | { id: string; kind: "tool_group"; title: string; tools: ThreadNode[] }
  | { id: string; kind: "working"; body: string }
  | { id: string; kind: "error"; body: string };

export type ThreadFooter = { state: "ended" } | null;

/** What a write_confirm / revert_confirm card needs: the live write or plan and its actions. */
export type ConfirmData = {
  write?: WriteSummary;
  plan?: RevertPlan;
  outcome?: RevertOutcome; // a revert that went through: "3 rows restored"
  restored?: WriteSummary[]; // the writes that revert put back, shown as a table under the line
  onAnswerWrite?: (decision: "apply" | "discard") => void | Promise<void>;
  onAnswerRevert?: (decision: "revert" | "cancel") => void | Promise<void>;
  onDismissRevert?: () => void;
  settling?: boolean; // the agent is still finishing the write's turn
  demoCopyOf?: string; // display name of a demo source: writes go to the user's copy
};

export type CardData = {
  tn: CardContent;
  confirm?: ConfirmData;
  pulse: boolean;       // waiting for the user's answer — click to target the composer
  footer: ThreadFooter; // "— ended —" under the LAST node of a finished thread
  onHeightChange?: (height: number) => void;
  onBranch?: (prompt: string) => void | Promise<void>;
  onCreateToolBranchDraft?: (tool: ThreadNode) => void;
  onCreateBranchDraft?: () => void;
  revert?: { status: RevertButtonState["status"]; onRevert: () => void; sourceName?: string };
  actionGap?: number; // vertical gap to the next card; the action pills centre in it
  reverted?: boolean; // write_confirm and answer cards of a reverted turn: dimmed, answer card tagged
  hideResult?: boolean; // answer cards of a note-only round: show the note but no result body
  change?: RoundChange | null; // answer cards: what the round did to the data, as a chip at the top
  changed?: WriteSummary[]; // answer cards: the writes the round applied; their rows replace a query result
  writeNote?: string | null; // why nothing changed (answer cards only), shown at the top of the card
  onAnswer?: (text: string) => void | Promise<void>;
  onInspectTool?: (tool: ThreadNode, openDetail?: boolean) => void;
  branchOrigin?: { label: string };
  /** Controlled fold state; the canvas keeps it so it survives remounts. */
  expanded?: boolean;
  onExpandedChange?: (open: boolean) => void;
  /** For tool groups: which tool row shows its details. */
  expandedToolId?: string | null;
  onExpandedToolChange?: (toolId: string | null) => void;
  compact?: boolean;
  canvasTone?: CanvasToneId;
  /** First question card of a thread: deletes the thread (and its follow-ups) from the canvas. */
  onDeleteThread?: () => void;
  deleteFollowUps?: number; // follow-up threads that go with it
};

export type CardNode = Node<CardData, "card">;

function branchOriginText(branchOrigin: NonNullable<CardData["branchOrigin"]>): string {
  return `Continues from ${branchOrigin.label}`;
}

function ExpandableClamp(props: { children: ReactNode; collapsedHeight?: number }) {
  const { children, collapsedHeight = 320 } = props;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const check = () => setOverflowing(el.scrollHeight > collapsedHeight + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [children, collapsedHeight]);

  return (
    <div>
      <div
        ref={bodyRef}
        className={cn(
          "nopan nowheel overflow-auto overscroll-contain [scrollbar-width:thin] [scrollbar-color:rgba(95,109,101,0.42)_transparent] [&::-webkit-scrollbar]:h-2 [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[rgba(95,109,101,0.32)]",
          !expanded && overflowing && `max-h-[${collapsedHeight}px]`,
        )}
        style={!expanded && overflowing ? { maxHeight: `${collapsedHeight}px` } : undefined}
        onDoubleClick={() => {
          if (overflowing) setExpanded((current) => !current);
        }}
        title={overflowing ? "Double-click to expand or collapse" : undefined}
      >
        {children}
      </div>
      {overflowing && (
        <button
          onClick={() => setExpanded((current) => !current)}
          title="Expand or collapse this text"
          className="mt-2 text-[12px] font-medium text-muted hover:text-ink"
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

function ScrollableTextBlock(props: { children: ReactNode; className?: string }) {
  return (
    <pre
      className={cn(
        "nopan nowheel max-h-[180px] overflow-auto overscroll-contain whitespace-pre-wrap break-words font-sans text-[13px] leading-snug text-ink [scrollbar-width:thin] [scrollbar-color:rgba(95,109,101,0.42)_transparent] [&::-webkit-scrollbar]:h-2 [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[rgba(95,109,101,0.32)]",
        props.className,
      )}
    >
      {props.children}
    </pre>
  );
}

const scrollSurfaceClass =
  "nopan nowheel overflow-auto overscroll-contain [scrollbar-width:thin] [scrollbar-color:rgba(95,109,101,0.42)_transparent] [&::-webkit-scrollbar]:h-2 [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[rgba(95,109,101,0.32)]";

/** Tabular results render as a real table; anything else falls back to plain text. */
function ResultBlock({ result }: { result: string }) {
  const table = parseResultTable(result);
  if (!table) {
    return (
      <pre className={cn(scrollSurfaceClass, "mt-2 max-h-[170px] whitespace-pre rounded-lg bg-hover p-2 text-[12px] leading-snug text-muted")}>
        {result}
      </pre>
    );
  }
  return (
    <div className={cn(scrollSurfaceClass, "mt-2 max-h-[200px] rounded-lg border border-line")}>
      <table className="min-w-max w-full border-collapse text-[12px]">
        <thead className="sticky top-0">
          <tr>
            {table.headers.map((h, i) => (
              <th
                key={i}
                className="whitespace-nowrap border-b border-line bg-hover px-2 py-1 text-right font-medium text-muted"
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, ri) => (
            <tr key={ri} className="even:bg-surface">
              {row.map((cell, ci) => (
                <td
                  key={ci}
                  title={cell}
                  className="whitespace-nowrap border-b border-line/50 px-2 py-1 text-right text-ink tabular-nums"
                >
                  {formatCell(cell)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {table.truncated && (
        <div className="bg-hover px-2 py-1 text-[11px] text-faint">result truncated…</div>
      )}
    </div>
  );
}

function FinalAnswerPreview(props: { result?: string }) {
  return (
    props.result ? (
      <ResultBlock result={props.result} />
    ) : (
      <div className="mt-2 rounded-xl border border-line bg-card px-3 py-2.5 text-[13px] text-muted shadow-sm">
        No result table was captured for the final answer.
      </div>
    )
  );
}

function cleanSqlIdentifier(value: string): string {
  return value
    .replace(/[`"']/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function summarizeSelectClause(sql: string): string | null {
  const match = sql.match(/\bselect\s+(distinct\s+)?([\s\S]+?)\s+\bfrom\b/i);
  if (!match) return null;
  const distinct = Boolean(match[1]);
  const rawColumns = match[2] ?? "";
  const columns = rawColumns
    .split(",")
    .map((column) => cleanSqlIdentifier(column.replace(/\bas\s+\w+$/i, "")))
    .filter(Boolean)
    .slice(0, 2);
  if (columns.length === 0) return null;
  return `${distinct ? "Checked distinct" : "Checked"} ${columns.join(" and ")}`;
}

function summarizeSqlPurpose(sql: string, fallback?: string): string {
  const normalized = sql.replace(/\s+/g, " ").trim();
  if (!normalized) return fallback || "Checked query results.";

  const table = cleanSqlIdentifier(normalized.match(/\bfrom\s+([`"\w.\s]+?)(?:\s+\bwhere\b|\s+\bgroup\b|\s+\border\b|\s+\blimit\b|$)/i)?.[1] ?? "");
  const whereLiteral = cleanSqlIdentifier(normalized.match(/\bwhere\b[\s\S]*?=\s*('([^']+)'|"([^"]+)")/i)?.[2] ?? normalized.match(/\bwhere\b[\s\S]*?=\s*('([^']+)'|"([^"]+)")/i)?.[3] ?? "");
  const groupBy = cleanSqlIdentifier(normalized.match(/\bgroup\s+by\s+([\s\S]+?)(?:\s+\border\b|\s+\blimit\b|$)/i)?.[1] ?? "");
  const orderBy = cleanSqlIdentifier(normalized.match(/\border\s+by\s+([\s\S]+?)(?:\s+\blimit\b|$)/i)?.[1] ?? "");
  const selectSummary = summarizeSelectClause(normalized);
  const lower = normalized.toLowerCase();

  if (/\bcount\s*\(/i.test(normalized) && groupBy) {
    const subject = whereLiteral ? `${whereLiteral.toLowerCase()} ${table || "records"}` : table || "records";
    return `Counted ${subject} by ${groupBy}.`;
  }

  if (/\bwhere\b/i.test(normalized) && orderBy) {
    return `Filtered ${table || "records"} and sorted by ${orderBy}.`;
  }

  if (selectSummary && whereLiteral) return `${selectSummary} in ${whereLiteral}.`;
  if (selectSummary) return `${selectSummary}.`;
  if (/\bwhere\b/i.test(normalized)) return `Filtered ${table || "records"}.`;
  if (lower.includes("order by")) return `Sorted ${table || "records"} by ${orderBy || "the selected metric"}.`;
  return fallback ? `${fallback.replace(/\.$/, "")}.` : "Checked query results.";
}

function SqlPurposeCard(props: { sql?: string; summary?: string }) {
  const purpose = summarizeSqlPurpose(stripSystemNote(props.sql ?? ""), props.summary);
  return (
    <div>
      <div className="text-[11px] font-semibold uppercase tracking-[0.14em] text-accent">
        Purpose
      </div>
      <p className="mt-1 text-[13px] leading-relaxed text-ink">{purpose}</p>
    </div>
  );
}

function hasInlineToolDetails(tool: ThreadNode) {
  return tool.title !== "get_knowledge_definition";
}

function ValidationStatusCard({ result }: { result?: string }) {
  let ok: boolean | null = null;
  if (result) {
    try {
      const parsed = JSON.parse(stripSystemNote(result));
      if (parsed && typeof parsed === "object" && "ok" in parsed) ok = (parsed as { ok?: unknown }).ok === true;
    } catch {
      ok = /\b(ok|passed|valid)\b/i.test(result) ? true : /\b(error|invalid|fail)\b/i.test(result) ? false : null;
    }
  }

  const label = ok === null ? "Ran validate sql" : ok ? "Validation passed" : "Needs revision";
  return (
    <div className="mt-3 flex items-center justify-between gap-3 rounded-2xl border border-accent/25 bg-accent-soft/45 px-3 py-2 text-[13px] text-ink">
      <span>{label}</span>
      {ok !== null && (
        <span className={cn("shrink-0 rounded-full border px-2 py-1 text-[11px] font-semibold", ok ? "border-accent/30 bg-accent-soft text-accent" : "border-danger/30 bg-danger-soft text-danger")}>
          {ok ? "Passed" : "Review"}
        </span>
      )}
    </div>
  );
}

/** Icon-only copy button that sits left of a card's label (or of a tool row
 *  inside a tool group); on a question, at the right with delete. Copies just
 *  that card's content. */
function CardCopyButton(props: { card: CopyableCard; compact?: boolean; className?: string }) {
  const [copied, setCopied] = useState(false);
  const resetRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (resetRef.current !== null) window.clearTimeout(resetRef.current);
    },
    [],
  );

  async function copy() {
    const payload = cardCopyPayload(props.card);
    if (!payload) return;
    try {
      await writeCopyPayload(payload);
      setCopied(true);
      if (resetRef.current !== null) window.clearTimeout(resetRef.current);
      resetRef.current = window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  }

  const Icon = copied ? Check : Copy;
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        void copy();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        "nodrag nopan -my-1 -ml-1 flex shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-ink/10 hover:text-ink",
        props.compact ? "h-5 w-5" : "h-[22px] w-[22px]",
        props.className,
      )}
      aria-label={copied ? "Copied" : "Copy card content"}
      title={copied ? "Copied" : "Copy"}
    >
      <Icon className="h-3 w-3" />
    </button>
  );
}

/** "You asked" or "You followed up", after the person's avatar when someone is signed in. */
function QuestionLabel({ followUp }: { followUp: boolean }) {
  const account = useAccount();
  const label = <span className="text-[11px] font-medium text-accent">{followUp ? "You followed up" : "You asked"}</span>;
  if (!account) return label;
  return (
    <span className="-my-0.5 flex items-center gap-1.5">
      <UserAvatar user={account.user} size="xs" />
      {label}
    </span>
  );
}

/** Trash button on a thread's first question card. The first click asks, the second deletes. */
function DeleteThreadButton(props: { onDelete: () => void; followUps?: number; compact?: boolean }) {
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 3000);
    return () => window.clearTimeout(timer);
  }, [armed]);

  const followUps = props.followUps ?? 0;
  const label = followUps > 0
    ? `Delete this thread and its ${followUps} follow-up${followUps === 1 ? "" : "s"}`
    : "Delete this thread";
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        if (armed) props.onDelete();
        else setArmed(true);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      onMouseLeave={() => setArmed(false)}
      className={cn(
        "nodrag nopan -my-1 -mr-1 ml-auto flex shrink-0 items-center justify-center gap-1 rounded-md transition-colors",
        props.compact ? "h-5 min-w-5" : "h-[22px] min-w-[22px]",
        armed
          ? "bg-danger-soft px-1.5 text-[11px] font-medium text-danger"
          : "text-faint opacity-0 hover:bg-danger-soft hover:text-danger group-hover:opacity-100 focus-visible:opacity-100",
      )}
      aria-label={armed ? "Confirm delete thread" : "Delete thread"}
      title={armed ? "Click again to delete" : label}
    >
      <Trash2 className="h-3 w-3" />
      {armed && <span>Delete?</span>}
    </button>
  );
}

function ToolInlineDetails(props: { tool: ThreadNode }) {
  const { tool } = props;
  if (!hasInlineToolDetails(tool)) return null;

  const reasoning = tool.reasoning?.trim() || tool.summary?.trim();

  return (
    <div className="space-y-3 border-t border-dashed border-accent/20 px-4 py-3">
      {isRunSqlTool(tool.title) ? (
        <SqlPurposeCard sql={tool.body} summary={tool.summary} />
      ) : (
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-[0.14em] text-accent">Reasoning</div>
          {reasoning ? (
            <p className="mt-1 text-[13px] leading-relaxed text-ink">{reasoning}</p>
          ) : (
            <p className="mt-1 text-[13px] leading-relaxed text-muted">
              Open the details panel to inspect this lookup.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function toolGroupIcon(toolName?: string | null): LucideIcon {
  switch (toolName) {
    case "execute_sql":
      return Terminal;
    case "get_schema":
      return Database;
    case "get_knowledge_definition":
    case "get_all_knowledge_definitions":
    case "get_all_external_knowledge_names":
      return BookOpenText;
    case "get_column_meaning":
    case "get_all_column_meanings":
      return Columns3;
    default:
      return Wrench;
  }
}

/** Source handle id for one tool row inside a tool-group card. Follow-ups
 *  from a sub-tool draw their edge from this handle. */
/** Follow-ups leave a card from its right side and enter the next thread from the left. */
export const FOLLOW_UP_SOURCE_HANDLE = "follow-up-out";
export const FOLLOW_UP_TARGET_HANDLE = "follow-up-in";
/** Both ends sit on the header row, so a follow-up level with its card gets a straight line. */
export const FOLLOW_UP_HANDLE_TOP = 22;
/** Moves a follow-up handle in from the card's edge, so the connector ends on the
 *  card's border (under the hover ring) instead of just outside it. */
export const FOLLOW_UP_HANDLE_INSET = 2;
/** Marks the element a card draws as its box; the follow-up hover ring goes on it. */
export const LINK_BOX_CLASS = "canvas-link-box";

export function toolHandleId(toolId: string): string {
  return `tool:${toolId}`;
}

/** The tool a tool-row handle id belongs to, or null for any other handle. */
export function toolIdFromHandle(handleId: string | null | undefined): string | null {
  return handleId?.startsWith("tool:") ? handleId.slice("tool:".length) : null;
}

const subtleHandleClass = "!h-1 !w-1 !border-0 !bg-transparent";

function ToolGroupCard(props: {
  title: string;
  tools: ThreadNode[];
  open: boolean;
  selected: boolean;
  onToggle: () => void;
  onInspectTool?: (tool: ThreadNode, openDetail?: boolean) => void;
  onFollowUpTool?: (tool: ThreadNode) => void;
  /** Controlled: which tool row shows its details. */
  expandedToolId?: string | null;
  onExpandedToolChange?: (toolId: string | null) => void;
}) {
  const itemHeight = 44;
  const itemGap = 8;
  const buttonWidth = 320;
  const buttonHeight = 44;
  const buttonCenterY = buttonHeight / 2;
  const connectorWidth = 44;
  const [localExpandedToolId, setLocalExpandedToolId] = useState<string | null>(null);
  const expandedToolId = props.expandedToolId !== undefined ? props.expandedToolId : localExpandedToolId;
  const setExpandedToolId = (toolId: string | null) =>
    props.onExpandedToolChange ? props.onExpandedToolChange(toolId) : setLocalExpandedToolId(toolId);
  const [activeToolId, setActiveToolId] = useState<string | null>(null);
  const followUpToolId = props.selected && props.onFollowUpTool ? activeToolId : null;
  const listRef = useRef<HTMLDivElement | null>(null);
  const [connectorLayout, setConnectorLayout] = useState<{ height: number; centers: Record<string, number> }>(() => ({
    height: props.tools.length * itemHeight + Math.max(0, props.tools.length - 1) * itemGap,
    centers: {},
  }));
  const buttonLabel = toolGroupButtonLabel(props.tools[0]?.title);
  const ButtonIcon = toolGroupIcon(props.tools[0]?.title);

  useEffect(() => {
    if (!props.selected) setActiveToolId(null);
  }, [props.selected]);

  useLayoutEffect(() => {
    if (!props.open || !listRef.current) return;
    const listEl = listRef.current;
    const measure = () => {
      const listRect = listEl.getBoundingClientRect();
      // Screen rects are scaled by the canvas zoom; the connector SVG is drawn in
      // layout pixels. Undo the zoom so the lines reach every row at any zoom.
      const scale = listEl.offsetHeight > 0 ? listRect.height / listEl.offsetHeight : 1;
      const centers: Record<string, number> = {};
      props.tools.forEach((tool) => {
        const itemEl = listEl.querySelector<HTMLElement>(`[data-tool-card-id="${CSS.escape(tool.id)}"]`);
        if (!itemEl) return;
        const itemRect = itemEl.getBoundingClientRect();
        centers[tool.id] = Math.round((itemRect.top - listRect.top) / (scale || 1) + itemHeight / 2);
      });
      setConnectorLayout((current) => {
        const nextHeight = Math.max(itemHeight, listEl.offsetHeight);
        const sameHeight = current.height === nextHeight;
        const sameCenters =
          Object.keys(centers).length === Object.keys(current.centers).length &&
          props.tools.every((tool) => current.centers[tool.id] === centers[tool.id]);
        return sameHeight && sameCenters ? current : { height: nextHeight, centers };
      });
    };

    measure();
    const raf = requestAnimationFrame(measure);
    const ro = new ResizeObserver(measure);
    ro.observe(listEl);
    Array.from(listEl.children).forEach((child) => ro.observe(child));
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [expandedToolId, followUpToolId, itemGap, itemHeight, props.open, props.tools]);

  return (
    <div className="relative flex items-start">
      <button
        onClick={props.onToggle}
        className="canvas-link-box nopan flex h-11 w-[320px] shrink-0 items-center justify-center gap-2 rounded-2xl bg-accent px-4 text-accent-ink shadow-[0_8px_18px_rgba(15,118,110,0.18)] transition-transform hover:scale-[1.02]"
        aria-label={props.open ? "Collapse tool group" : "Expand tool group"}
        title={props.title}
      >
        <ButtonIcon className="h-4 w-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-left text-[12px] font-semibold leading-none">{buttonLabel}</span>
        <ChevronRight className={cn("h-3 w-3 shrink-0 transition-transform", props.open && "rotate-180")} />
      </button>

      {/* Collapsed: follow-ups from any sub-tool leave from the group button. */}
      {!props.open &&
        props.tools.map((tool) => (
          <Handle
            key={tool.id}
            type="source"
            id={toolHandleId(tool.id)}
            position={Position.Right}
            style={{ top: buttonCenterY, right: FOLLOW_UP_HANDLE_INSET }}
            className={subtleHandleClass}
          />
        ))}

      {props.open && (
        <>
          <svg
            className="pointer-events-none absolute top-0 z-0"
            style={{ left: buttonWidth, width: connectorWidth, height: connectorLayout.height }}
            viewBox={`0 0 ${connectorWidth} ${connectorLayout.height}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {props.tools.map((tool, index) => {
              const targetY = connectorLayout.centers[tool.id] ?? index * (itemHeight + itemGap) + itemHeight / 2;
              return (
                <path
                  key={tool.id}
                  d={`M 0 ${buttonCenterY} L ${connectorWidth} ${targetY}`}
                  fill="none"
                  stroke="var(--accent)"
                  strokeOpacity="0.45"
                  strokeWidth="1.5"
                  strokeDasharray="6 6"
                />
              );
            })}
          </svg>
          <div className="w-[340px] min-w-0 pl-11">
            <div ref={listRef} className="flex flex-col" style={{ gap: itemGap }}>
              {props.tools.map((tool) => (
                <div
                  key={tool.id}
                  data-tool-card-id={tool.id}
                  className={cn(
                    "nodrag nopan group/tool relative z-10 overflow-visible rounded-2xl border border-dashed bg-card/40 transition-colors hover:border-accent/50 hover:bg-card/70",
                    followUpToolId === tool.id ? "border-accent/60" : "border-accent/30",
                  )}
                  style={{ marginBottom: followUpToolId === tool.id ? 44 : 0 }}
                >
                  <div className="flex items-center pl-3">
                  <CardCopyButton card={tool} />
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      setActiveToolId(tool.id);
                      setExpandedToolId(hasInlineToolDetails(tool) && expandedToolId !== tool.id ? tool.id : null);
                      props.onInspectTool?.(tool, false);
                    }}
                    onDoubleClick={(event) => {
                      event.stopPropagation();
                      setActiveToolId(tool.id);
                      setExpandedToolId(hasInlineToolDetails(tool) ? tool.id : null);
                      props.onInspectTool?.(tool, true);
                    }}
                    className="flex min-w-0 flex-1 items-center justify-between gap-3 pl-1.5 pr-3.5 text-left"
                    title="Click for details · Double-click to open in the inspector"
                    style={{ height: itemHeight }}
                  >
                    <div className="flex min-w-0 items-center justify-between gap-3">
                      <span className="min-w-0 truncate text-[12px] font-medium leading-tight text-ink">
                        {toolActionLabel(tool)}
                      </span>
                    </div>
                  </button>
                  </div>
                  {expandedToolId === tool.id && <ToolInlineDetails tool={tool} />}
                  <Handle
                    type="source"
                    id={toolHandleId(tool.id)}
                    position={Position.Right}
                    style={{ top: itemHeight / 2, right: FOLLOW_UP_HANDLE_INSET }}
                    className={subtleHandleClass}
                  />
                  {followUpToolId === tool.id && (
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        props.onFollowUpTool?.(tool);
                      }}
                      className="nodrag nopan absolute left-1/2 top-[calc(100%+6px)] z-20 flex -translate-x-1/2 items-center gap-2 rounded-[15px] border border-line bg-card/95 px-3 py-1.5 text-[13px] font-semibold text-ink shadow-[0_14px_34px_rgba(15,23,42,0.12)] transition hover:bg-card"
                      aria-label="Follow up from this tool"
                    >
                      <GitBranch className="h-3.5 w-3.5" />
                      Follow Up
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export function ThreadNodeCard({ data, selected }: NodeProps<CardNode>) {
  const { tn, pulse, footer, writeNote, hideResult, reverted, actionGap, onHeightChange, onCreateToolBranchDraft, onAnswer, onInspectTool, onCreateBranchDraft, revert, branchOrigin, compact } = data;
  const modelLabel = useSelectedModelLabel();
  const [localDetailsOpen, setLocalDetailsOpen] = useState(false); // fold level 1
  const detailsOpen = data.expanded ?? localDetailsOpen;
  const setDetailsOpen = (open: boolean) => (data.onExpandedChange ? data.onExpandedChange(open) : setLocalDetailsOpen(open));
  const [answerDraft, setAnswerDraft] = useState("");
  const [answerSubmitting, setAnswerSubmitting] = useState(false);
  const answerPendingRef = useRef(false);
  const [showRecoveryHint, setShowRecoveryHint] = useState(false);
  const [restartingBackend, setRestartingBackend] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  const isMe = tn.kind === "question" || tn.kind === "user_answer";
  const isAnswer = tn.kind === "answer";
  const isTool = tn.kind === "tool" || tn.kind === "tool_group";
  const foldable = isTool || tn.kind === "thinking";
  const result = "result" in tn ? tn.result : undefined;
  const condensedToolDetails =
    tn.kind === "tool" &&
    (tn.title === "get_schema" ||
      tn.title === "get_knowledge_definition" ||
      tn.title === "get_all_knowledge_definitions" ||
      tn.title === "get_all_external_knowledge_names");
  const askingConfirm = (tn.kind === "write_confirm" || tn.kind === "revert_confirm") && !!tn.asking;
  const wideRevert = tn.kind === "revert_confirm" && !!tn.wide;
  const cardWidthClass = isAnswer || askingConfirm || wideRevert ? "w-[560px]" : tn.kind === "tool_group" ? (detailsOpen ? "w-[704px]" : "w-[320px]") : "w-[320px]";
  const canvasTone = tn.kind === "question" ? getCanvasTone(data.canvasTone) : undefined;
  const heightSignature =
    tn.kind === "tool_group"
      ? tn.tools.map((tool) => `${tool.id}:${tool.body.length}:${tool.result?.length ?? 0}`).join("|")
      : "body" in tn
        ? `${tn.body}:${"answer" in tn ? tn.answer ?? "" : ""}`
        : "";
  const groupTargetHandleStyle = tn.kind === "tool_group" ? { left: 160 } : undefined;
  // Bottom handles are shifted down by half their height (5px) and lines leave
  // from their lower edge; 39 puts the line's start 2.5px under the 44px button,
  // like every other card, instead of leaving a gap below it.
  const groupSourceHandleStyle =
    tn.kind === "tool_group" ? { bottom: "auto", left: 160, top: 39 } : undefined;
  const dimmed = !!reverted && (isAnswer || tn.kind === "write_confirm");
  // A confirm card that asks draws its own frame, so its Don't apply pop takes the whole card.
  const cardClassName =
    tn.kind === "tool_group" || askingConfirm
      ? cn(cardWidthClass, "transition-shadow")
      : cn(
          cardWidthClass,
          LINK_BOX_CLASS,
          "rounded-2xl border px-4 py-3 transition-shadow",
          isMe ? "border-line bg-card" : "border-accent/30 bg-card",
          isAnswer && "border-accent bg-accent-soft",
          (tn.kind === "agent_question" || tn.kind === "write_confirm" || tn.kind === "revert_confirm") && "border-accent/60 bg-accent-soft/60",
          detailsOpen ? "shadow-lg" : "shadow-sm",
          selected && "border-accent shadow-[0_0_0_4px_var(--accent-soft)]",
          pulse && "animate-pulse border-accent",
          dimmed && "opacity-60",
          dimmed && !selected && (isAnswer ? "!border-faint" : "!border-line"),
          dimmed && isAnswer && "reverted-stripes border-dashed",
        );

  useEffect(() => {
    if (tn.kind !== "working") {
      setShowRecoveryHint(false);
      setRestartingBackend(false);
      return;
    }
    const timeout = window.setTimeout(() => setShowRecoveryHint(true), 45000);
    return () => window.clearTimeout(timeout);
  }, [tn.kind]);

  async function restartDesktopBackend() {
    const restartBackend = window.aurigaDesktop?.restartBackend;
    if (!restartBackend || restartingBackend) return;
    setRestartingBackend(true);
    try {
      await restartBackend();
    } finally {
      window.location.reload();
    }
  }

  async function submitAnswer() {
    const text = answerDraft.trim();
    if (!text || !onAnswer || answerPendingRef.current) return;
    answerPendingRef.current = true;
    setAnswerSubmitting(true);
    try {
      await onAnswer(text);
      setAnswerDraft("");
    } finally {
      answerPendingRef.current = false;
      setAnswerSubmitting(false);
    }
  }

  useLayoutEffect(() => {
    if (!rootRef.current || !onHeightChange) return;
    const rootEl = rootRef.current;
    const cardEl = cardRef.current;
    const emit = () => onHeightChange(rootEl.offsetHeight);

    emit();
    const rafA = requestAnimationFrame(() => {
      emit();
      requestAnimationFrame(emit);
    });

    const ro = new ResizeObserver(() => emit());
    ro.observe(rootEl);
    if (cardEl) ro.observe(cardEl);

    return () => {
      cancelAnimationFrame(rafA);
      ro.disconnect();
    };
  }, [detailsOpen, footer, heightSignature, onHeightChange, result, selected]);

  if (tn.kind === "working") {
    const canRestartBackend = Boolean(window.aurigaDesktop?.restartBackend);
    return (
      <div ref={rootRef} className="relative">
        <Handle type="target" position={Position.Top} className="!h-1 !w-1 !border-0 !bg-transparent" />
        <div className="w-[340px] rounded-2xl border border-dashed border-accent/50 bg-card px-4 py-3 text-[13px] text-muted shadow-sm">
          <div className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin text-accent" />
            AurigaSQL is working…
          </div>
          {showRecoveryHint && (
            <div className="nopan mt-3 rounded-xl border border-line bg-canvas px-3 py-2 text-[12px] leading-snug text-muted">
              <div className="font-medium text-ink">Still working?</div>
              <div className="mt-1">
                The agent has not returned a result yet. Reload to check its latest state. Reloading does not cancel the request.
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2 py-1 font-medium text-ink hover:bg-hover"
                >
                  <RotateCcw className="h-3 w-3" />
                  Reload
                </button>
                {canRestartBackend && (
                  <button
                    type="button"
                    onClick={() => void restartDesktopBackend()}
                    disabled={restartingBackend}
                    className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2 py-1 font-medium text-ink hover:bg-hover disabled:opacity-50"
                  >
                    {restartingBackend ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <RotateCcw className="h-3 w-3" />
                    )}
                    Restart service
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
        <Handle type="source" position={Position.Bottom} className="!h-1 !w-1 !border-0 !bg-transparent" />
      </div>
    );
  }

  if (tn.kind === "error") {
    return (
      <div ref={rootRef} className="relative">
        <Handle type="target" position={Position.Top} className="!h-1 !w-1 !border-0 !bg-transparent" />
        <div className="w-[320px] rounded-2xl border border-danger bg-danger-soft px-4 py-3 shadow-sm">
          <div className="mb-1 flex items-center gap-1">
            <CardCopyButton card={tn} compact={compact} />
            <span className="text-[11px] font-medium text-danger">Error</span>
          </div>
          <pre className={cn(scrollSurfaceClass, "max-h-[180px] whitespace-pre-wrap break-words font-sans text-[13px] leading-snug text-danger")}>
            <ErrorText text={tn.body} />
          </pre>
        </div>
        <Handle type="source" position={Position.Bottom} className="!h-1 !w-1 !border-0 !bg-transparent" />
      </div>
    );
  }

  return (
    <div ref={rootRef} className="nopan group relative">
      <Handle
        type="target"
        position={Position.Top}
        style={groupTargetHandleStyle}
        className="!h-1 !w-1 !border-0 !bg-transparent"
      />
      {/* Keep this before any per-tool handle: React Flow uses the first source
          handle in the DOM for edges that name no handle. */}
      <Handle
        type="source"
        position={Position.Bottom}
        style={groupSourceHandleStyle}
        className="!h-1 !w-1 !border-0 !bg-transparent"
      />
      <Handle
        type="target"
        id={FOLLOW_UP_TARGET_HANDLE}
        position={Position.Left}
        style={{ top: FOLLOW_UP_HANDLE_TOP, left: FOLLOW_UP_HANDLE_INSET }}
        className="!h-1 !w-1 !border-0 !bg-transparent"
      />
      <Handle
        type="source"
        id={FOLLOW_UP_SOURCE_HANDLE}
        position={Position.Right}
        style={
          tn.kind === "tool_group"
            ? { top: FOLLOW_UP_HANDLE_TOP, left: 320 - FOLLOW_UP_HANDLE_INSET, right: "auto" }
            : { top: FOLLOW_UP_HANDLE_TOP, right: FOLLOW_UP_HANDLE_INSET }
        }
        className="!h-1 !w-1 !border-0 !bg-transparent"
      />

      {selected && onCreateBranchDraft && (
        <ActionPillRow
          gap={actionGap ?? 50}
          compact={compact}
          secondary={revert ? <RevertPill status={revert.status} sourceName={revert.sourceName} onRevert={revert.onRevert} compact={compact} /> : undefined}
          primary={
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onCreateBranchDraft();
          }}
          className={cn(pillClass(compact), "hover:bg-card")}
          aria-label="Follow up from this card"
        >
          <GitBranch className={cn("shrink-0", compact ? "h-3 w-3" : "h-3.5 w-3.5")} />
          Follow Up
          <span className="text-muted">F</span>
        </button>
          }
        />
      )}

      <div
        ref={cardRef}
        className={cardClassName}
        style={
          canvasTone && !(dimmed && !selected)
            ? {
                borderColor: canvasTone.border,
                boxShadow: selected
                  ? `0 0 0 4px ${canvasTone.glow}, 0 14px 32px rgba(15,23,42,0.10)`
                  : undefined,
                backgroundColor: canvasTone.fill,
              }
            : undefined
        }
      >
        {tn.kind === "tool_group" ? (
          <ToolGroupCard
            title={cardLabel(tn)}
            tools={tn.tools}
            open={detailsOpen}
            selected={Boolean(selected)}
            onToggle={() => setDetailsOpen(!detailsOpen)}
            onInspectTool={onInspectTool}
            onFollowUpTool={onCreateToolBranchDraft}
            expandedToolId={data.expandedToolId}
            onExpandedToolChange={data.onExpandedToolChange}
          />
        ) : tn.kind === "write_confirm" || tn.kind === "revert_confirm" ? (
          tn.kind === "write_confirm" && data.confirm?.write ? (
            <WriteConfirmCard variant="canvas" write={data.confirm.write} settling={data.confirm.settling} demoCopyOf={data.confirm.demoCopyOf} onAnswer={(d) => data.confirm?.onAnswerWrite?.(d)} />
          ) : tn.kind === "revert_confirm" && data.confirm?.plan ? (
            <RevertConfirmCard
              variant="canvas"
              plan={data.confirm.plan}
              onAnswer={(d) => data.confirm?.onAnswerRevert?.(d)}
              onDismiss={() => data.confirm?.onDismissRevert?.()}
            />
          ) : tn.kind === "revert_confirm" && data.confirm?.outcome ? (
            <RevertOutcomeLine variant="canvas" restoredRows={data.confirm.outcome.restoredRows} writes={data.confirm.restored ?? []} />
          ) : null
        ) : foldable ? (
          <>
            {/* fold level 0: name only */}
            <div className="flex w-full items-center gap-1">
              <CardCopyButton card={tn} compact={compact} />
              <button
                onClick={() => setDetailsOpen(!detailsOpen)}
                className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
              >
                <span className={cn("text-[11px] font-medium", isTool ? "text-accent" : "text-muted")}>
                  {isTool ? cardLabel(tn) : "Thinking"}
                </span>
                <ChevronDown
                  className={cn("h-3.5 w-3.5 text-faint transition-transform", detailsOpen && "rotate-180")}
                />
              </button>
            </div>

            {detailsOpen && (
              <div className="mt-2">
                {/* fold level 1: human-readable */}
                {isTool ? (
                  <div className="space-y-3">
                    {isValidationTool(tn.title) ? (
                      <ValidationStatusCard result={result} />
                    ) : isRunSqlTool(tn.title) ? (
                      <SqlPurposeCard sql={tn.body} summary={tn.summary} />
                    ) : (
                      <>
                        {tn.body && isSqlInputTool(tn.title) && (
                          <DetailBlock label="SQL">
                            <ExpandableClamp collapsedHeight={320}>
                              <SqlCodeBlock sql={stripSystemNote(tn.body)} />
                            </ExpandableClamp>
                          </DetailBlock>
                        )}

                        {result !== undefined && condensedToolDetails ? (
                          <ExpandableClamp collapsedHeight={360}>
                            <ToolResultView toolName={tn.title ?? ""} result={result} compact />
                          </ExpandableClamp>
                        ) : result !== undefined ? (
                          <ExpandableClamp collapsedHeight={360}>
                            <ToolResultView toolName={tn.title ?? ""} result={result} compact />
                          </ExpandableClamp>
                        ) : null}
                      </>
                    )}
                  </div>
                ) : tn.body ? (
                  <ScrollableTextBlock>{tn.body}</ScrollableTextBlock>
                ) : null}
              </div>
            )}
          </>
        ) : (
          <>
            {tn.kind === "question" && (
              <div className="mb-1">
                <div className="flex items-center gap-1">
                  <QuestionLabel followUp={Boolean(branchOrigin)} />
                  <span className="ml-auto flex shrink-0 items-center gap-1">
                    <CardCopyButton
                      card={tn}
                      compact={compact}
                      // Rests in delete's place, and makes way when delete appears.
                      className={data.onDeleteThread
                        ? cn("transition group-hover:translate-x-0 group-has-[:focus-visible]:translate-x-0", compact ? "translate-x-6" : "translate-x-[26px]")
                        : "-mr-1"}
                    />
                    {data.onDeleteThread && (
                      <DeleteThreadButton onDelete={data.onDeleteThread} followUps={data.deleteFollowUps} compact={compact} />
                    )}
                  </span>
                </div>
                {branchOrigin && (
                  <div className="mt-0.5 truncate text-[10.5px] font-medium text-faint">
                    {branchOriginText(branchOrigin)}
                  </div>
                )}
              </div>
            )}
            {isAnswer && <WriteNote text={writeNote} />}
            {isAnswer && (
              <div className="mb-1 flex items-center gap-1">
                <CardCopyButton card={tn} compact={compact} />
                <span className="text-[11px] font-medium text-accent">Final Result</span>
                <RoundTag change={data.change} className="ml-auto" />
              </div>
            )}
            {tn.kind === "agent_question" && (
              <div className="mb-1 flex items-center gap-1">
                <CardCopyButton card={tn} compact={compact} />
                <span className="text-[11px] font-medium text-accent">
                  AurigaSQL asks{pulse && " — waiting for your answer"}
                </span>
              </div>
            )}

            {isAnswer ? (
              data.changed?.length ? (
                <WriteRowsResult writes={data.changed} variant="canvas" />
              ) : (
                <WriteNoteGate hide={!!hideResult}><FinalAnswerPreview result={result} /></WriteNoteGate>
              )
            ) : (
              result !== undefined && <ResultBlock result={result} />
            )}

            {tn.kind === "agent_text" ? (
              <div className={cn(scrollSurfaceClass, "max-h-[180px] break-words")}>
                <ReplyText text={tn.body} className="text-[13px] leading-snug text-ink" />
              </div>
            ) : (
              !isAnswer && tn.body && <ScrollableTextBlock>{tn.body}</ScrollableTextBlock>
            )}

            {tn.kind === "agent_question" && tn.answer && (
              <div className="mt-3 rounded-xl border border-line bg-card px-3 py-2 shadow-sm">
                <div className="mb-1.5 text-[11px] font-medium text-faint">You clarified</div>
                <ScrollableTextBlock>{tn.answer}</ScrollableTextBlock>
              </div>
            )}

            {tn.kind === "agent_question" && pulse && onAnswer && (
              <div className="mt-3 rounded-2xl border border-accent/25 bg-card/90 p-3">
                <textarea
                  rows={3}
                  value={answerDraft}
                  readOnly={answerSubmitting}
                  onChange={(e) => setAnswerDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      submitAnswer();
                    }
                  }}
                  placeholder="Type your answer here..."
                  className="w-full resize-none rounded-xl border border-line bg-canvas px-3 py-2 text-[13px] leading-relaxed text-ink placeholder:text-faint focus:border-accent focus:outline-none"
                />
                <div className="mt-2 flex items-center justify-end">
                  <button
                    onClick={submitAnswer}
                    disabled={!answerDraft.trim() || answerSubmitting}
                    className="flex h-8 w-8 items-center justify-center rounded-full bg-invert text-invert-ink hover:opacity-90 disabled:opacity-40"
                    aria-label="Send answer"
                  >
                    <ArrowUp className="h-4 w-4" />
                  </button>
                </div>
              </div>
            )}

            {tn.kind !== "agent_question" && tn.kind !== "question" && !isAnswer && (
              <div className="mt-2 flex items-center gap-1 text-[11px] text-faint">
                <CardCopyButton card={tn} compact={compact} />
                {tn.kind === "agent_text" && <Sparkles className="h-3 w-3 text-accent" />}
                {isMe ? "Me" : isAnswer ? "✓ Final result" : modelLabel}
              </div>
            )}
          </>
        )}
      </div>

      {footer && <div className="mt-2 text-center text-[12px] text-faint">— ended —</div>}
    </div>
  );
}
