import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  Panel,
  PanOnScrollMode,
  ReactFlow,
  ReactFlowProvider,
  applyNodeChanges,
  getViewportForBounds,
  useNodesState,
  useReactFlow,
  useUpdateNodeInternals,
  useViewport,
  type Edge,
  type NodeChange,
  type NodeMouseHandler,
  type OnNodeDrag,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Clock3, Database, FoldVertical, GitBranch, Home, Maximize2, Minimize2, Pause, Plus, RotateCcw, Scan, Settings2, Sparkles, UnfoldVertical, Unplug } from "lucide-react";
import { useAccount } from "../../state/accountContext";
import { UserMenu } from "../account/UserMenu";
import { CanvasRail } from "./CanvasRail";
import { CanvasZoomControl } from "./CanvasZoomControl";
import { CanvasInspector } from "./CanvasInspector";
import { CanvasSchemaPanel } from "./CanvasSchemaPanel";
import { FlowModeSwitch } from "../FlowModeSwitch";
import { ChatStartupNotice } from "../ChatStartupNotice";
import { TemporaryChatControl } from "../TemporaryChatControl";
import { DialectIcon, dialectLabel } from "../home/DialectIcon";
import { buildNodes } from "../../lib/buildNodes";
import { confirmNodesFor } from "../../lib/confirmNodes";
import { buildRounds } from "../../lib/buildRounds";
import { hideResultFor, writeNoteFor } from "../../lib/writeNotes";
import type { ThreadNode } from "../../lib/buildNodes";
import { cardLabel } from "./cardKind";
import { cn } from "../../lib/cn";
import type { DataSource } from "../../api/bff";
import type { Conversation } from "../../state/types";
import { shouldTriggerRevertShortcut } from "./revertShortcut";
import { declinedTurn, isTurnReverted, quietTurn, revertStateForTurn, roundChange } from "../../lib/writeState";
import { canFollowUpFrom } from "../../lib/followUpCards";
import { changedWrites, restoredWrites, withWriteAnswers } from "../../lib/writeAnswers";
import { appliedWhileRunningHidden } from "./appliedWhileRunning";
import { FOLLOW_UP_HANDLE_TOP, FOLLOW_UP_SOURCE_HANDLE, FOLLOW_UP_TARGET_HANDLE, ThreadNodeCard, toolHandleId, type CardContent, type CardData, type CardNode } from "./ThreadNodeCard";
import { DRAFT_CARD_TOP, FloatingDraftNode, type FloatingDraftNodeT } from "./FloatingDraftNode";
import { FollowUpEdge } from "./FollowUpEdge";
import type { BranchTarget } from "./CanvasComposer";
import { LINK_BOX_CLASS, toolIdFromHandle } from "./ThreadNodeCard";
import type { CanvasToneId } from "../../lib/canvasTones";
import { conversationWorkId } from "../../lib/conversationHistory";
import {
  composerSpot,
  followUpSpot,
  layoutCanvas,
  nextRootSpot,
  type CanvasBox,
  type CanvasLayoutResult,
  type LayoutObstacle,
  type LayoutThread,
  type ThreadAnchor,
} from "../../lib/canvasLayout";
import {
  followUpSpawnKey,
  loadCanvasLayout,
  peekPendingSpawn,
  registerPendingSpawn,
  rootSpawnKey,
  pruneCanvasLayouts,
  saveCanvasLayout,
  saveCanvasViewport,
  type StoredCanvasLayout,
} from "../../lib/canvasLayoutStore";
import { panToReveal, visibleCanvasRect } from "../../lib/canvasCamera";
import { dataSourceGroupLabel } from "../../lib/dataSourceGroups";
import { nodesMissingHandles } from "../../lib/nodesMissingHandles";

const GAP_Y = 50;
const BRANCH_GAP_Y = 36;
const MINI_RAIL_W = 56;
const LEFT_PANEL_BASE_X = 96;
const DEFAULT_LEFT_PANEL_W = 520;
const MIN_LEFT_PANEL_W = 320;
const MAX_LEFT_PANEL_W = 760;
const DEFAULT_LEFT_PANEL_H = 390;
const MIN_LEFT_PANEL_H = 260;
const MAX_LEFT_PANEL_H = 980;
const CARD_W = 320;
const FLOATING_DRAFT_W = 360;
const FLOATING_DRAFT_H = 178;
const BRANCH_DRAFT_H = 270; // rendered height of a follow-up draft box, incl. its model row
const ANSWER_CARD_W = 560;
const TOOL_GROUP_BUTTON_W = 320;
const TOOL_GROUP_CARD_W = 704;
const TOOL_GROUP_ITEM_H = 44;
const TOOL_GROUP_ITEM_GAP = 8;
// Room kept for a new thread next to others: as wide as an answer card.
const NEW_THREAD_W = ANSWER_CARD_W;
const EMPTY_LAYOUT: StoredCanvasLayout = { anchors: {}, expanded: [] };
const EMPTY_LAYOUT_RESULT: CanvasLayoutResult = { cards: {}, threads: {}, obstacles: {} };
const THREAD_FOCUS = { padding: 0.3, maxZoom: 1, upperBias: 0 };
// Fit shows everything; it never zooms past 100%, so a lone composer stays its normal size.
const FIT_ALL = { padding: 0.2, maxZoom: 1, upperBias: 0 };
const REVEAL_DURATION = 240;
// Marks the card at the other end of a hovered thread's follow-up connector.
const FOLLOW_UP_LINK_CLASS = "canvas-follow-up-link";
// A running thread pushes the threads below it in steps of this height.
const RUN_GROWTH_STEP = 320;
// How long the camera keeps following after a run settles.
const FOLLOW_SETTLE_MS = 1500;

type CanvasNode = CardNode | FloatingDraftNodeT;
type LeftPanel = "threads" | "schema" | "data" | null;
type BranchDraft = {
  id: string;
  x: number;
  y: number;
  parentCanvasNodeId: string;
  sourceHandle?: string; // set when the follow-up starts from a sub-tool row
  target: BranchTarget;
};
type ResizeEdge =
  | "right"
  | "top"
  | "bottom"
  | "topLeft"
  | "topRight"
  | "bottomLeft"
  | "bottomRight"
  | null;

const nodeTypes = {
  card: ThreadNodeCard,
  floatingDraft: FloatingDraftNode,
};

const edgeTypes = { followUp: FollowUpEdge };

function toolRowKey(cardId: string, toolId: string) {
  return `${cardId}#tool:${toolId}`;
}

function canvasWorkKey(conversationsById: Map<string, Conversation>, conv: Conversation) {
  return conversationWorkId([...conversationsById.values()], conv);
}

function estimateHeight(tn: CardContent): number {
  switch (tn.kind) {
    case "question":
    case "user_answer":
      return 90;
    case "agent_question":
      return tn.answer ? 170 : 120;
    case "agent_text":
      return 140;
    case "thinking":
    case "tool":
    case "working":
      return 56;
    case "tool_group":
      return tn.tools.length * TOOL_GROUP_ITEM_H + Math.max(0, tn.tools.length - 1) * TOOL_GROUP_ITEM_GAP;
    case "error":
      return 100;
    case "write_confirm":
      return 220;
    case "revert_confirm":
      return 240;
    case "answer":
      return 120 + (tn.result !== undefined ? 190 : 0);
  }
}

function revertRestored(conv: Conversation, revertId: string | undefined) {
  const outcome = conv.revertOutcomes?.find((o) => o.revertId === revertId);
  return outcome ? restoredWrites(conv, outcome) : undefined;
}

function cardWidth(tn: CardContent) {
  if (tn.kind === "tool_group") return TOOL_GROUP_CARD_W;
  // A confirm card that still asks shows its rows table at the answer width; settled, it is one line,
  // except a revert, which keeps the rows it restored.
  if ((tn.kind === "write_confirm" || tn.kind === "revert_confirm") && (tn.asking || tn.wide)) return ANSWER_CARD_W;
  return tn.kind === "answer" ? ANSWER_CARD_W : CARD_W;
}

function cardAlignWidth(tn: CardContent) {
  if (tn.kind === "tool_group") return TOOL_GROUP_BUTTON_W;
  return cardWidth(tn);
}

function cardPositionForCenter(tn: CardContent, centerX: number) {
  return centerX - cardAlignWidth(tn) / 2;
}

function groupCardContent(nodes: CardContent[]): CardContent {
  if (nodes.length <= 1) return nodes[0]!;
  const tools = nodes.filter((node): node is CardContent & { kind: "tool" } => node.kind === "tool");
  if (tools.length !== nodes.length || tools.length === 0) return nodes[0]!;
  return {
    id: tools[tools.length - 1]!.id,
    kind: "tool_group",
    title: tools[0]!.title ?? "tool",
    tools,
  };
}

function stripSqlFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:sql)?\s*([\s\S]*?)\s*```$/i);
  return (match?.[1] ?? trimmed).trim();
}

/** Drops the agent's words that follow a declined write in its turn: they only repeat the card's
 *  "No changes made" line. */
function afterDeclineHidden(conv: Conversation, nodes: CardContent[]): CardContent[] {
  let turn = -1;
  let declinedSeen = false;
  return nodes.filter((node) => {
    if (node.kind === "question") {
      turn += 1;
      declinedSeen = false;
    }
    if (node.kind === "write_confirm" && declinedTurn(conv, Math.max(0, turn))) declinedSeen = true;
    return !(declinedSeen && node.kind === "agent_text");
  });
}

function isRedundantFinalTextNode(node: CardContent, nodes: CardContent[]): boolean {
  if (node.kind !== "agent_text") return false;
  const text = node.body.trim();
  if (!/^```(?:sql)?\s*[\s\S]*```$/i.test(text)) return false;
  const sql = stripSqlFence(text);
  return nodes.some((candidate) => candidate.kind === "answer" && stripSqlFence(candidate.body) === sql);
}

function canvasNodeIdForThreadNode(threadId: string, groups: ThreadGroup[], nodeId: string) {
  const group = groups.find((item) => item.nodes.some((node) => node.id === nodeId));
  if (!group) return `${threadId}:${nodeId}`;
  return `${threadId}:${groupCardContent(group.nodes).id}`;
}

/** Follow-ups anchored on a tool inside a tool-group card leave from that
 *  tool's row handle; anything else uses the card's default handle. */
function subToolSourceHandle(groups: ThreadGroup[], nodeId: string): string | undefined {
  const group = groups.find((item) => item.nodes.some((node) => node.id === nodeId));
  if (!group) return undefined;
  return groupCardContent(group.nodes).kind === "tool_group" ? toolHandleId(nodeId) : undefined;
}

type ThreadGroup = {
  nodes: CardContent[];
};

function buildThreadGroups(nodes: CardContent[]): ThreadGroup[] {
  const groups: ThreadGroup[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const current = nodes[i];
    if (current.kind !== "tool" || !current.title) {
      groups.push({ nodes: [current] });
      continue;
    }
    const run = [current];
    while (i + 1 < nodes.length) {
      const next = nodes[i + 1];
      if (next.kind !== "tool" || next.title !== current.title) break;
      run.push(next);
      i += 1;
    }
    groups.push({ nodes: run });
  }
  return groups;
}

function opensInspector(tn: CardContent) {
  return tn.kind !== "user_answer" && tn.kind !== "write_confirm" && tn.kind !== "revert_confirm";
}

function syntheticTail(conv: Conversation, turn: number): CardContent | null {
  if (conv.provisional && (conv.sourceMismatch || conv.status === "error")) return null;
  if (conv.status === "error") return { id: "error", kind: "error", body: conv.error ?? "error" };
  const terminal = conv.status === "done" || conv.status === "stopped";
  // While a write or revert waits for the user the agent is paused: the confirm card says so.
  if (!terminal && conv.turnInFlight && !conv.pendingQuestion && !quietTurn(conv, turn)) return { id: "working", kind: "working", body: "" };
  return null;
}

function isRunningConversation(conv: Conversation) {
  return conv.status !== "done" && conv.status !== "stopped" && (conv.turnInFlight || conv.status === "starting");
}

function CanvasDataSourcePanel(props: {
  sources: DataSource[];
  selectedSourceId: string | null;
  onSelectSource?: (source: DataSource) => void;
  onSelectAutoSource?: () => void;
  sourceMismatch?: {
    selectedName: string;
    suggestedName: string;
    reason: string;
  } | null;
  onUseSuggestedSource?: () => void;
  onConfirmSelectedSource?: () => void;
  onConnectData?: () => void;
  onDisconnectDataGroup?: (groupId: string) => void;
}) {
  const groups = props.sources.reduce<Record<string, DataSource[]>>((acc, source) => {
    (acc[source.source_group] ??= []).push(source);
    return acc;
  }, {});
  const showAuto = props.onSelectAutoSource && props.sources.some((source) => source.ready);
  const disconnectDemoGroup = props.onDisconnectDataGroup;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="px-5 pb-3 pt-4">
        <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-faint">Data source</p>
        <h2 className="mt-1 text-[16px] font-semibold text-ink">Choose database</h2>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {props.sources.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-line bg-canvas/70 px-4 py-5 text-[13px] leading-5 text-muted">
            Connect data to choose a database for this canvas.
          </div>
        ) : (
          <div className="space-y-4">
            {showAuto && (
              <div className="flex">
                <button
                  type="button"
                  title="Automatically choose the database for each question"
                  aria-pressed={props.selectedSourceId === null}
                  onClick={props.onSelectAutoSource}
                  className={cn(
                    "inline-flex h-7 max-w-full items-center gap-1 rounded-full border px-2.5 text-[12px] font-medium transition-colors",
                    props.selectedSourceId === null
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-line bg-card text-muted hover:bg-hover hover:text-ink",
                  )}
                >
                  <Sparkles className="h-3 w-3" />
                  <span>Auto</span>
                </button>
              </div>
            )}
            {Object.entries(groups).map(([groupId, sources]) => (
              <section key={groupId}>
                <div className="mb-2 flex items-center justify-between gap-3 px-1">
                  <div className="text-[11px] font-medium text-muted">
                    {dataSourceGroupLabel(groupId)}
                  </div>
                  {(groupId === "bird" || groupId === "bird_interact_a") && disconnectDemoGroup && (
                    <button
                      type="button"
                      title={`Disconnect ${dataSourceGroupLabel(groupId)}`}
                      aria-label={`Disconnect ${dataSourceGroupLabel(groupId)}`}
                      onClick={() => disconnectDemoGroup(groupId)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium text-faint transition hover:bg-danger-soft hover:text-danger"
                    >
                      <Unplug className="h-3 w-3" />
                      Disconnect
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  {sources.map((source) => {
                    const selected = props.selectedSourceId === source.id;
                    return (
                      <button
                        key={source.id}
                        type="button"
                        disabled={!source.ready}
                        title={source.ready ? `${source.display_name} · ${dialectLabel(source.engine)}` : source.reason}
                        onClick={() => props.onSelectSource?.(source)}
                        className={cn(
                          "inline-flex h-7 max-w-full items-center gap-1 rounded-full border px-2.5 text-[12px] font-medium transition-colors",
                          selected
                            ? "border-accent bg-accent-soft text-accent"
                            : source.ready
                              ? "border-line bg-card text-muted hover:bg-hover hover:text-ink"
                              : "cursor-not-allowed border-line/70 bg-card/60 text-faint",
                        )}
                      >
                        <DialectIcon dialect={source.engine} className="h-3 w-3" />
                        <span className="truncate">{source.display_name}</span>
                      </button>
                    );
                  })}
                </div>
              </section>
            ))}
            {props.sourceMismatch && (
              <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-accent/30 bg-accent-soft/50 px-3 py-2 text-[12px] text-muted">
                <span>
                  You may have selected the wrong database. AurigaSQL suggests{" "}
                  <span className="font-semibold text-accent">{props.sourceMismatch.suggestedName}</span>.
                </span>
                <button
                  type="button"
                  onClick={props.onUseSuggestedSource}
                  title="Switch to the database the agent suggests for this question"
                  className="rounded-full border border-accent/40 bg-card px-2.5 py-1 font-semibold text-accent transition hover:bg-hover"
                >
                  Use suggested
                </button>
                <button
                  type="button"
                  onClick={props.onConfirmSelectedSource}
                  title={`Keep querying ${props.sourceMismatch.selectedName}`}
                  className="rounded-full border border-line bg-card px-2.5 py-1 font-semibold text-muted transition hover:bg-hover hover:text-ink"
                >
                  Keep {props.sourceMismatch.selectedName}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      <div className="mt-auto px-4 pb-4 pt-2">
        <button
          type="button"
          onClick={props.onConnectData}
          title="Add a database or file to query"
          className="flex h-10 w-full items-center justify-center rounded-full border border-line bg-card text-[13px] font-semibold text-muted transition hover:bg-hover hover:text-ink"
        >
          Connect data
        </button>
      </div>
    </div>
  );
}

function CanvasInner(props: {
  conversations: Conversation[];
  canvasDb: string;
  activeId: string | null;
  onStart: (database: string, query: string, branchTarget?: BranchTarget | null, canvasTone?: CanvasToneId) => Promise<boolean | void>;
  onAnswerWrite?: (id: string, writeId: string, decision: "apply" | "discard") => void | Promise<void>;
  onAnswerRevert?: (id: string, revertId: string, decision: "revert" | "cancel") => void | Promise<void>;
  onRevertTurn?: (id: string, turn: number) => void | Promise<void>;
  onDismissRevert?: (id: string) => void;
  onAnswer: (id: string, text: string) => void | Promise<void>;
  onStop: (id: string) => void;
  onDeleteConversation: (id: string) => void;
  onNewFlow: () => void;
  onStartOverWorkspace?: () => void;
  workspaceResetToken?: number;
  onShowChat: () => void;
  onConfirmStartupSource: (source: DataSource) => void;
  temporaryChat?: boolean;
  onToggleTemporaryChat?: () => void;
  onSelectConversation: (id: string) => void;
  embedded?: boolean;
  hideModeSwitch?: boolean;
  transitionPhase?: "enter" | "exit" | null;
  onExpandCanvas?: () => void;
  onCollapseCanvas?: () => void;
  onConnectData?: () => void;
  onOpenLlmConfig?: () => void;
  hasDataSource?: boolean;
  dataSources?: DataSource[];
  selectedDataSourceId?: string | null;
  prefillDraft?: { text: string; token: number } | null;
  onSelectDataSource?: (source: DataSource) => void;
  onSelectAutoDataSource?: () => void;
  sourceMismatch?: {
    selectedName: string;
    suggestedName: string;
    reason: string;
  } | null;
  onUseSuggestedDataSource?: () => void;
  onConfirmSelectedDataSource?: () => void;
  onDisconnectDataGroup?: (groupId: string) => void;
}) {
  const [nodes, setNodes] = useNodesState<CanvasNode>([]);
  const nodesRef = useRef<CanvasNode[]>([]);
  const [revertError, setRevertError] = useState<string | null>(null);
  const [nodeHeights, setNodeHeights] = useState<Record<string, number>>({});
  // The last layout, as laid out (after push-downs): placement reads it.
  const layoutResultRef = useRef<CanvasLayoutResult>(EMPTY_LAYOUT_RESULT);
  // While a card is dragged, its thread and follow-ups move with it.
  const dragRef = useRef<{ draggedId: string; threadId: string; cardIds: Set<string>; start: { x: number; y: number }; dx: number; dy: number } | null>(null);
  const rf = useReactFlow();
  const updateNodeInternals = useUpdateNodeInternals();
  const { zoom } = useViewport();
  const account = useAccount();
  const [leftPanel, setLeftPanel] = useState<LeftPanel>(null);
  const [leftPanelLeft, setLeftPanelLeft] = useState(LEFT_PANEL_BASE_X);
  const [leftPanelWidth, setLeftPanelWidth] = useState(DEFAULT_LEFT_PANEL_W);
  const [leftPanelHeight, setLeftPanelHeight] = useState(DEFAULT_LEFT_PANEL_H);
  const [resizeEdge, setResizeEdge] = useState<ResizeEdge>(null);
  const [floatingDrafts, setFloatingDrafts] = useState<Array<{ id: string; x: number; y: number; initialText?: string; initialTextToken?: number }>>([]);
  const [branchDrafts, setBranchDrafts] = useState<BranchDraft[]>([]);
  const branchDraftsRef = useRef<BranchDraft[]>([]);
  branchDraftsRef.current = branchDrafts;
  const [selectedBranchDraftId, setSelectedBranchDraftId] = useState<string | null>(null);
  const [inspectedTool, setInspectedTool] = useState<{ parentId: string; tool: ThreadNode } | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [canvasHint, setCanvasHint] = useState<string | null>(null);
  const seededEmptyDraftRef = useRef(false);
  // Camera policy: the view moves only on entry, on Fit, when the user picks a
  // thread, or to reveal content the user just asked for (pan only, no zoom).
  const fittedEntryKeyRef = useRef<string | null>(null);
  // While set, the camera keeps the newest card of the active conversation in
  // view. A question or answer the user sends turns it on; any pan or zoom by
  // the user, a click on another thread, or the run finishing turns it off.
  // `skip` is the conversation that was active when the user asked: a new
  // question only becomes active a moment later, and the old (finished) one
  // must not end the follow. It ends only after the run was seen running.
  const followActiveRef = useRef<{ skip: string | null; sawRunning: boolean; settled?: boolean } | null>(null);
  const revealNodeIdRef = useRef<string | null>(null);
  // Where the running camera animation will end. Reveals start from here, not
  // from a mid-flight viewport, so they neither drift the zoom nor get undone
  // by an older animation that is still finishing.
  const cameraTargetRef = useRef<{ x: number; y: number; zoom: number } | null>(null);
  const canvasHostRef = useRef<HTMLElement | null>(null);
  const leftPanelBoxRef = useRef<HTMLDivElement | null>(null);

  const threadNodes = useCallback((conv: Conversation): CardContent[] => {
    const base = confirmNodesFor(conv, buildNodes(conv.timeline, conv.title));
    if (conv.pendingQuestion && !base.some((node) => node.kind === "agent_question" && node.body === conv.pendingQuestion && node.answer === undefined)) {
      base.push({ id: "pending-question", kind: "agent_question", body: conv.pendingQuestion });
    }
    const tail = syntheticTail(conv, Math.max(0, base.filter((node) => node.kind === "question").length - 1));
    const nodes = withWriteAnswers(conv, appliedWhileRunningHidden(conv, afterDeclineHidden(conv, [...base, ...(tail ? [tail] : [])]), isRunningConversation(conv)));
    return nodes.filter((node) => !isRedundantFinalTextNode(node, nodes));
  }, []);

  const [focusThreadId, setFocusThreadId] = useState<string | null>(props.activeId);
  useEffect(() => {
    nodesRef.current = nodes;
  }, [nodes]);

  // A rebuild can drop a node's handle bounds right after its first measurement;
  // React Flow then draws no edges to it until it resizes, so re-measure it.
  // Child effects run first, so the React Flow store already holds these nodes.
  useEffect(() => {
    const stale = nodesMissingHandles(nodes.map((node) => node.id), rf.getInternalNode);
    if (stale.length > 0) updateNodeInternals(stale);
  }, [nodes, rf, updateNodeInternals]);

  useEffect(() => {
    setFocusThreadId(props.activeId);
  }, [props.activeId]);

  const allConversationById = useMemo(
    () => new Map(props.conversations.map((conv) => [conv.id, conv])),
    [props.conversations],
  );

  const focusedConversation = useMemo(
    () =>
      (focusThreadId ? props.conversations.find((c) => c.id === focusThreadId) : undefined) ??
      // Just after the focused thread is deleted, focus has not caught up with the new active one;
      // without this the canvas looks empty for a render and seeds a stray question box.
      (props.activeId ? props.conversations.find((c) => c.id === props.activeId) : undefined) ??
      null,
    [props.conversations, focusThreadId, props.activeId],
  );

  const visibleConversations = useMemo(() => {
    if (!focusedConversation) return [];

    const workId = canvasWorkKey(allConversationById, focusedConversation);
    return props.conversations.filter((conv) => canvasWorkKey(allConversationById, conv) === workId);
  }, [allConversationById, focusedConversation, props.conversations]);

  const ordered = useMemo(() => [...visibleConversations].reverse(), [visibleConversations]);

  // Stored thread positions and expanded cards for this canvas work.
  const layoutKey = focusedConversation ? canvasWorkKey(allConversationById, focusedConversation) : null;
  const [layout, setLayout] = useState<StoredCanvasLayout & { key: string | null }>(() => ({
    key: layoutKey,
    ...(layoutKey ? loadCanvasLayout(layoutKey) : EMPTY_LAYOUT),
  }));
  useEffect(() => {
    if (layout.key === layoutKey) return;
    setLayout({ key: layoutKey, ...(layoutKey ? loadCanvasLayout(layoutKey) : EMPTY_LAYOUT) });
  }, [layout.key, layoutKey]);
  const anchors = layout.key === layoutKey ? layout.anchors : EMPTY_LAYOUT.anchors;
  const expandedCards = useMemo(
    () => new Set(layout.key === layoutKey ? layout.expanded : []),
    [layout.expanded, layout.key, layoutKey],
  );
  useEffect(() => {
    if (!layout.key) return;
    // Forget threads that no longer exist anywhere (deleted), not ones merely hidden.
    const known = new Set(props.conversations.map((conv) => conv.id));
    const kept = Object.fromEntries(Object.entries(layout.anchors).filter(([id]) => known.has(id)));
    saveCanvasLayout(layout.key, { anchors: kept, expanded: layout.expanded });
    // Canvases deleted elsewhere (the Threads panel) are not mounted to clean up after themselves.
    pruneCanvasLayouts(known);
  }, [layout, props.conversations]);

  const activeConv = useMemo(
    () => visibleConversations.find((c) => c.id === focusThreadId) ?? visibleConversations[0] ?? null,
    [visibleConversations, focusThreadId],
  );
  const selectedDataSource = useMemo(
    () =>
      activeConv?.source ??
      props.dataSources?.find((source) => source.id === props.selectedDataSourceId && source.ready) ??
      null,
    [activeConv?.source, props.dataSources, props.selectedDataSourceId],
  );
  const runningConversation = useMemo(() => {
    if (activeConv && isRunningConversation(activeConv)) return activeConv;
    if (props.activeId) {
      const active = visibleConversations.find((conv) => conv.id === props.activeId);
      if (active && isRunningConversation(active)) return active;
    }
    return visibleConversations.find(isRunningConversation) ?? null;
  }, [activeConv, props.activeId, visibleConversations]);

  const selectedNode = useMemo(
    () => (nodes.find((n) => n.selected && n.type === "card") as CardNode | undefined) ?? null,
    [nodes],
  );
  const inspectorNode =
    selectedNode && opensInspector(selectedNode.data.tn)
      ? inspectedTool?.parentId === selectedNode.id
        ? inspectedTool.tool
        : selectedNode.data.tn
      : null;

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (event.key.toLowerCase() === "r") {
        if (!shouldTriggerRevertShortcut(event, selectedNode?.data)) return;
        event.preventDefault();
        selectedNode?.data.revert?.onRevert();
        return;
      }
      if (event.key.toLowerCase() !== "f") return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      const createDraft = selectedNode?.data.onCreateBranchDraft;
      if (!createDraft) return;
      event.preventDefault();
      createDraft();
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedNode]);

  const zoomPercent = Math.round(zoom * 100);

  const isDataPanelOpen = leftPanel === "data";
  const effectiveLeftPanelWidth = props.embedded ? Math.min(leftPanelWidth, 400) : leftPanelWidth;
  const effectiveLeftPanelHeight = props.embedded ? Math.min(leftPanelHeight, 360) : leftPanelHeight;
  const effectiveLeftPanelLeft = props.embedded ? 72 : leftPanelLeft;
  const leftPanelResizable = Boolean(leftPanel);
  const hasCanvasDataSources = (props.dataSources?.length ?? 0) > 0;
  const hasStartableDataSource = props.hasDataSource ?? true;
  const leftChromeWidth = leftPanel ? effectiveLeftPanelWidth + 40 : 0;
  const rightChromeWidth = detailOpen && inspectorNode ? (props.embedded ? 352 : 600) : 0;

  const showConnectDataHint = useCallback(() => {
    setCanvasHint("Connect data before asking a question.");
    if (hasCanvasDataSources) {
      setLeftPanel("data");
    }
    window.setTimeout(() => setCanvasHint(null), 3600);
  }, [hasCanvasDataSources]);

  const startCanvasQuestion = useCallback(
    async (query: string, branchTarget?: BranchTarget | null, canvasTone?: CanvasToneId): Promise<boolean> => {
      if (!hasStartableDataSource) {
        showConnectDataHint();
        return false;
      }
      setCanvasHint(null);
      followActiveRef.current = { skip: props.activeId, sawRunning: false };
      const started = await props.onStart(props.canvasDb, query, branchTarget ?? null, canvasTone);
      if (started === false) followActiveRef.current = null;
      return started !== false;
    },
    [hasStartableDataSource, props.canvasDb, props.onStart, showConnectDataHint],
  );

  useEffect(() => {
    if (!resizeEdge) return;

    const onMove = (event: MouseEvent) => {
      const currentRight = leftPanelLeft + leftPanelWidth;

      const resizeHeightFromCursor = () => {
        const centerY = window.innerHeight / 2;
        const distanceFromCenter = Math.abs(event.clientY - centerY);
        const nextHeight = Math.min(
          MAX_LEFT_PANEL_H,
          Math.max(MIN_LEFT_PANEL_H, distanceFromCenter * 2),
        );
        setLeftPanelHeight(nextHeight);
      };

      const resizeFromRight = () => {
        const nextWidth = Math.min(
          MAX_LEFT_PANEL_W,
          Math.max(MIN_LEFT_PANEL_W, event.clientX - leftPanelLeft),
        );
        setLeftPanelWidth(nextWidth);
      };

      const resizeFromLeft = () => {
        const nextLeft = Math.min(currentRight - MIN_LEFT_PANEL_W, Math.max(88, event.clientX));
        const nextWidth = Math.min(MAX_LEFT_PANEL_W, Math.max(MIN_LEFT_PANEL_W, currentRight - nextLeft));
        setLeftPanelLeft(currentRight - nextWidth);
        setLeftPanelWidth(nextWidth);
      };

      if (resizeEdge === "right") {
        resizeFromRight();
        return;
      }

      if (resizeEdge === "topLeft" || resizeEdge === "bottomLeft") {
        resizeFromLeft();
        resizeHeightFromCursor();
        return;
      }

      if (resizeEdge === "topRight" || resizeEdge === "bottomRight") {
        resizeFromRight();
        resizeHeightFromCursor();
        return;
      }

      resizeHeightFromCursor();
    };

    const onUp = () => setResizeEdge(null);

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [leftPanelLeft, leftPanelWidth, resizeEdge]);

  // Everything a new question box must stay clear of: threads (with room for
  // their tool groups to expand) and other open question boxes.
  function occupiedBoxes(): CanvasBox[] {
    const result = layoutResultRef.current;
    return [...Object.values(result.threads).map((thread) => thread.reserve), ...Object.values(result.obstacles)];
  }

  function getFloatingDraftPosition() {
    const viewport = rf.getViewport();
    const visible = visibleRect();
    const preferred = {
      cx: (visible.x + visible.width / 2 - viewport.x) / viewport.zoom,
      top: (visible.y + visible.height * 0.18 - viewport.y) / viewport.zoom - FLOATING_DRAFT_H / 2,
    };
    const spot = composerSpot({
      preferred,
      size: { width: NEW_THREAD_W, height: FLOATING_DRAFT_H },
      occupied: occupiedBoxes(),
      // The part of the canvas on screen, in canvas coordinates.
      within: {
        left: (visible.x - viewport.x) / viewport.zoom,
        right: (visible.x + visible.width - viewport.x) / viewport.zoom,
        top: (visible.y - viewport.y) / viewport.zoom,
        bottom: (visible.y + visible.height - viewport.y) / viewport.zoom,
      },
    });
    return { x: spot.cx - FLOATING_DRAFT_W / 2, y: spot.top };
  }

  function addFloatingDraft() {
    stopFollowing();
    const pos = getFloatingDraftPosition();
    const id = `draft-thread:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    // The middle of the view may be full; the box then lands nearby, maybe off screen.
    revealNodeIdRef.current = id;
    setFloatingDrafts((current) => [...current, { id, ...pos }]);
  }

  useEffect(() => {
    const text = props.prefillDraft?.text.trim();
    const token = props.prefillDraft?.token;
    if (!text) return;
    let selectedDraftId: string | null = null;
    setFloatingDrafts((current) => {
      const target = current[0];
      if (target) {
        selectedDraftId = target.id;
        return [
          { ...target, initialText: text, initialTextToken: token },
          ...current.slice(1),
        ];
      }
      const pos = getFloatingDraftPosition();
      const id = `draft-thread:sample:${Date.now()}`;
      selectedDraftId = id;
      seededEmptyDraftRef.current = true;
      return [{ id, ...pos, initialText: text, initialTextToken: token }];
    });
    window.setTimeout(() => {
      if (!selectedDraftId) return;
      setNodes((current) =>
        current.map((node) => ({
          ...node,
          selected: node.id === selectedDraftId,
        })),
      );
    }, 0);
  }, [props.prefillDraft?.token, setNodes]);

  const addBranchDraft = useCallback(
    (parentCanvasNodeId: string, target: BranchTarget, sourceHandle?: string) => {
      const result = layoutResultRef.current;
      const parentThreadId = parentCanvasNodeId.split(":")[0];
      const parentPlacement = result.threads[parentThreadId];
      const anchorCard = result.cards[parentCanvasNodeId];
      if (!parentPlacement || !anchorCard) return;
      // A follow-up from a tool row lines up with that row, so its connector runs straight.
      const rowHandle = sourceHandle
        ? rf.getInternalNode(parentCanvasNodeId)?.internals.handleBounds?.source?.find((handle) => handle.id === sourceHandle)
        : undefined;
      const anchorTop = rowHandle ? anchorCard.y + rowHandle.y + rowHandle.height / 2 - FOLLOW_UP_HANDLE_TOP : anchorCard.y;
      // Earlier follow-ups of the same card, so this one lines up under them.
      const siblingBoxes = visibleConversations.flatMap((conv) => {
        if (conv.parentThreadId !== parentThreadId || !conv.parentNodeId) return [];
        const parent = allConversationById.get(parentThreadId);
        if (!parent) return [];
        const anchorId = canvasNodeIdForThreadNode(parentThreadId, buildThreadGroups(threadNodes(parent)), conv.parentNodeId);
        const placement = result.threads[conv.id];
        return anchorId === parentCanvasNodeId && placement ? [placement.box] : [];
      });
      const spot = followUpSpot({
        parentReserve: parentPlacement.reserve,
        anchorTop,
        siblingBoxes,
        size: { width: NEW_THREAD_W, height: BRANCH_DRAFT_H - DRAFT_CARD_TOP },
        occupied: [
          ...Object.values(result.threads).map((thread) => thread.reserve),
          ...Object.entries(result.obstacles)
            .filter(([id]) => !branchDraftsRef.current.some((draft) => draft.id === id && draft.parentCanvasNodeId === parentCanvasNodeId && draft.sourceHandle === sourceHandle))
            .map(([, box]) => box),
        ],
      });
      const draftId = `branch-draft:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
      const x = spot.cx - FLOATING_DRAFT_W / 2;
      // The spot is for the box itself, which sits below the node's toolbar room.
      const y = spot.top - DRAFT_CARD_TOP;

      setBranchDrafts((current) => [
        ...current.filter((draft) => !(draft.parentCanvasNodeId === parentCanvasNodeId && draft.sourceHandle === sourceHandle)),
        { id: draftId, x, y, parentCanvasNodeId, sourceHandle, target },
      ]);
      setSelectedBranchDraftId(draftId);
      followActiveRef.current = null;
      revealNodeIdRef.current = draftId;
      setNodes((current) => current.map((node) => ({ ...node, selected: node.id === draftId })));
    },
    [allConversationById, rf, setNodes, threadNodes, visibleConversations],
  );

  const emptyWorkspace = visibleConversations.length === 0;

  useEffect(() => {
    if (!emptyWorkspace) {
      seededEmptyDraftRef.current = false;
      return;
    }
    setBranchDrafts([]);
    setSelectedBranchDraftId(null);
    setInspectedTool(null);
    setDetailOpen(false);
    if (seededEmptyDraftRef.current || floatingDrafts.length > 0) return;
    seededEmptyDraftRef.current = true;
    const pos = getFloatingDraftPosition();
    setFloatingDrafts([{ id: `draft-thread:initial:${Date.now()}`, ...pos }]);
  }, [emptyWorkspace, floatingDrafts.length]);

  const conversationById = useMemo(
    () => new Map(visibleConversations.map((conv) => [conv.id, conv])),
    [visibleConversations],
  );

  // Foldable cards (tools, tool groups, thinking) currently on the canvas.
  const foldableCardIds = useMemo(
    () =>
      ordered.flatMap((conv) =>
        buildThreadGroups(threadNodes(conv)).flatMap((group) => {
          const tn = groupCardContent(group.nodes);
          return tn.kind === "tool" || tn.kind === "tool_group" || tn.kind === "thinking" ? [`${conv.id}:${tn.id}`] : [];
        }),
      ),
    [ordered, threadNodes],
  );
  const allCardsExpanded = foldableCardIds.length > 0 && foldableCardIds.every((id) => expandedCards.has(id));

  const setCardExpanded = useCallback(
    (id: string, open: boolean) => {
      setLayout((prev) => {
        if (prev.key !== layoutKey) return prev;
        const has = prev.expanded.includes(id);
        if (has === open) return prev;
        return { ...prev, expanded: open ? [...prev.expanded, id] : prev.expanded.filter((item) => item !== id) };
      });
    },
    [layoutKey],
  );

  // One tool row per group shows its details; kept with the expanded cards.
  const setToolRowExpanded = useCallback(
    (cardId: string, toolId: string | null) => {
      setLayout((prev) => {
        if (prev.key !== layoutKey) return prev;
        const prefix = toolRowKey(cardId, "");
        const others = prev.expanded.filter((item) => !item.startsWith(prefix));
        return { ...prev, expanded: toolId ? [...others, toolRowKey(cardId, toolId)] : others };
      });
    },
    [layoutKey],
  );

  function toggleAllCardsExpanded() {
    const open = !allCardsExpanded;
    setLayout((prev) =>
      prev.key !== layoutKey
        ? prev
        : {
            ...prev,
            expanded: open
              ? [...new Set([...prev.expanded, ...foldableCardIds])]
              : prev.expanded.filter((id) => !foldableCardIds.includes(id)),
          },
    );
  }

  /** A thread and every follow-up below it, at any depth. */
  const threadWithDescendants = useCallback(
    (threadId: string) => {
      const ids = new Set([threadId]);
      let grew = true;
      while (grew) {
        grew = false;
        visibleConversations.forEach((conv) => {
          if (conv.parentThreadId && ids.has(conv.parentThreadId) && !ids.has(conv.id)) {
            ids.add(conv.id);
            grew = true;
          }
        });
      }
      return ids;
    },
    [visibleConversations],
  );

  // Card callbacks are built once per layout pass; read the parent's delete handler fresh.
  const deleteConversationRef = useRef(props.onDeleteConversation);
  deleteConversationRef.current = props.onDeleteConversation;

  /** Delete threads from the canvas, with the open boxes and panels that belong to them. */
  const deleteThreads = useCallback((ids: Set<string>) => {
    const inThreads = (canvasNodeId: string) => ids.has(canvasNodeId.split(":")[0]);
    setBranchDrafts((current) => current.filter((draft) => !ids.has(draft.target.parentThreadId)));
    setSelectedBranchDraftId(null);
    setInspectedTool((current) => (current && inThreads(current.parentId) ? null : current));
    setHoverThreadId((current) => (current && ids.has(current) ? null : current));
    // Follow-ups go first, so the parent is never left pointing at a missing child.
    [...ids].reverse().forEach((id) => deleteConversationRef.current(id));
  }, []);

  const onNodesChange = useCallback(
    (changes: NodeChange<CanvasNode>[]) => {
      changes.forEach((change) => {
        if (change.type !== "position" || change.dragging || !change.position) return;
        if (change.id.startsWith("draft-thread:")) {
          setFloatingDrafts((currentDrafts) =>
            currentDrafts.map((draft) => (draft.id === change.id ? { ...draft, x: change.position!.x, y: change.position!.y } : draft)),
          );
        }
        if (change.id.startsWith("branch-draft:")) {
          setBranchDrafts((currentDrafts) =>
            currentDrafts.map((draft) => (draft.id === change.id ? { ...draft, x: change.position!.x, y: change.position!.y } : draft)),
          );
        }
      });

      setNodes((current) => {
        let next = applyNodeChanges(
          changes.filter((change) => change.type !== "remove"),
          current,
        );
        const drag = dragRef.current;
        const moved = drag
          ? changes.find((change) => change.type === "position" && change.id === drag.draggedId && change.position)
          : undefined;
        if (drag && moved && moved.type === "position" && moved.position) {
          drag.dx = moved.position.x - drag.start.x;
          drag.dy = moved.position.y - drag.start.y;
          const laidOut = layoutResultRef.current.cards;
          next = next.map((node) => {
            if (node.id === drag.draggedId || !drag.cardIds.has(node.id)) return node;
            const base = laidOut[node.id];
            return base ? { ...node, position: { x: base.x + drag.dx, y: base.y + drag.dy } } : node;
          });
        }
        return next;
      });
    },
    [setNodes],
  );

  // While a thread is dragged, every card that moves with it snaps along like the grabbed one;
  // see .canvas-moving-thread in index.css.
  const [movingThread, setMovingThread] = useState(false);

  const onNodeDragStart: OnNodeDrag<CanvasNode> = (_, node) => {
    if (node.type !== "card") return;
    setMovingThread(true);
    const threadId = node.id.split(":")[0];
    const threads = threadWithDescendants(threadId);
    const cardIds = new Set(
      nodesRef.current.filter((item) => item.type === "card" && threads.has(item.id.split(":")[0])).map((item) => item.id),
    );
    const start = layoutResultRef.current.cards[node.id] ?? node.position;
    dragRef.current = { draggedId: node.id, threadId, cardIds, start: { ...start }, dx: 0, dy: 0 };
  };

  // Dropping a card moves its whole thread there; follow-ups keep their offsets.
  const onNodeDragStop: OnNodeDrag<CanvasNode> = (_, node) => {
    const drag = dragRef.current;
    dragRef.current = null;
    setMovingThread(false);
    if (!drag || node.id !== drag.draggedId) return;
    const dx = node.position.x - drag.start.x;
    const dy = node.position.y - drag.start.y;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    const result = layoutResultRef.current;
    const placement = result.threads[drag.threadId];
    if (!placement) return;
    const conv = conversationById.get(drag.threadId);
    const parentPlacement = conv?.parentThreadId ? result.threads[conv.parentThreadId] : undefined;
    let next: ThreadAnchor = { cx: placement.cx + dx, top: placement.top + dy };
    if (conv?.parentThreadId && conv.parentNodeId && parentPlacement) {
      const parent = conversationById.get(conv.parentThreadId);
      const anchorId = parent
        ? canvasNodeIdForThreadNode(conv.parentThreadId, buildThreadGroups(threadNodes(parent)), conv.parentNodeId)
        : null;
      const anchorTop = (anchorId ? result.cards[anchorId]?.y : undefined) ?? parentPlacement.top;
      next = { dx: placement.cx + dx - parentPlacement.cx, dy: placement.top + dy - anchorTop };
    }
    setLayout((prev) =>
      prev.key !== layoutKey || !prev.anchors[drag.threadId]
        ? prev
        : { ...prev, anchors: { ...prev.anchors, [drag.threadId]: next } },
    );
  };

  const visibleRect = useCallback(() => {
    const host = canvasHostRef.current;
    // Layout size, not getBoundingClientRect: the entrance animation scales the host.
    return visibleCanvasRect(
      { width: host?.clientWidth || window.innerWidth, height: host?.clientHeight || window.innerHeight },
      { left: leftChromeWidth, right: rightChromeWidth },
      Boolean(props.embedded),
    );
  }, [leftChromeWidth, props.embedded, rightChromeWidth]);

  const moveCamera = useCallback(
    (viewport: { x: number; y: number; zoom: number }, duration: number) => {
      cameraTargetRef.current = duration > 0 ? viewport : null;
      void rf.setViewport(viewport, { duration }).then(() => {
        if (cameraTargetRef.current === viewport) cameraTargetRef.current = null;
      });
    },
    [rf],
  );

  const focusCanvasNodes = useCallback(
    (ids: string[], opts?: { padding?: number; minZoom?: number; maxZoom?: number; duration?: number; upperBias?: number }) => {
      if (ids.length === 0) return;
      const bounds = rf.getNodesBounds(ids);
      if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height) || (bounds.width === 0 && bounds.height === 0)) {
        return;
      }

      const visible = visibleRect();
      const viewport = getViewportForBounds(
        bounds,
        visible.width,
        visible.height,
        opts?.minZoom ?? 0.2,
        opts?.maxZoom ?? 1.2,
        opts?.padding ?? 0.2,
      );
      const desiredX = viewport.x + visible.x;
      const minTopInset = props.embedded ? 24 : 40;
      const desiredY = viewport.y + visible.y - visible.height * (opts?.upperBias ?? (props.embedded ? 0 : 0.18));
      const topScreenY = bounds.y * viewport.zoom + desiredY;
      const clampedY = topScreenY < minTopInset ? desiredY + (minTopInset - topScreenY) : desiredY;

      moveCamera({ ...viewport, x: desiredX, y: clampedY }, opts?.duration ?? 400);
    },
    [moveCamera, props.embedded, visibleRect],
  );

  const fitAllView = useCallback(
    (duration: number) => {
      const ids = rf.getNodes().filter((node) => !node.hidden).map((node) => node.id);
      focusCanvasNodes(ids, { ...FIT_ALL, duration });
    },
    [focusCanvasNodes, rf],
  );

  // Pans (never zooms) the least needed to show the nodes. Returns false while
  // they are not measured yet, so the caller can try again on the next change.
  const revealNodes = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return false;
      const bounds = rf.getNodesBounds(ids);
      if (!(bounds.width > 0 && bounds.height > 0)) return false;
      const next = panToReveal(cameraTargetRef.current ?? rf.getViewport(), bounds, visibleRect());
      if (next) moveCamera(next, REVEAL_DURATION);
      return true;
    },
    [moveCamera, rf, visibleRect],
  );

  // Whether any node would be on screen at this viewport (a saved one can point
  // at empty space once its threads are deleted).
  const viewportShowsContent = useCallback(
    (viewport: { x: number; y: number; zoom: number }) => {
      const visible = visibleRect();
      return rf.getNodes().some((node) => {
        const width = (node.measured?.width ?? 0) * viewport.zoom;
        const height = (node.measured?.height ?? 0) * viewport.zoom;
        const left = node.position.x * viewport.zoom + viewport.x;
        const top = node.position.y * viewport.zoom + viewport.y;
        return left < visible.x + visible.width && left + width > visible.x && top < visible.y + visible.height && top + height > visible.y;
      });
    },
    [rf, visibleRect],
  );

  const stopFollowing = useCallback(() => {
    followActiveRef.current = null;
  }, []);

  const onCardHeightChange = useCallback((id: string, height: number) => {
    if (!Number.isFinite(height) || height <= 0) return;
    setNodeHeights((current) => {
      if (current[id] === height) return current;
      return { ...current, [id]: height };
    });
  }, []);

  useEffect(() => {
    setNodes((current) => {
      const byId = new Map(current.map((n) => [n.id, n]));

      // 1. Describe every thread as a block of measured cards.
      type ThreadCards = { conv: Conversation; groups: ThreadGroup[]; parentCanvasNodeId: string | null };
      const described: ThreadCards[] = [];
      const layoutThreads: LayoutThread[] = [];
      ordered.forEach((conv) => {
        const groups = buildThreadGroups(threadNodes(conv));
        if (groups.length === 0) return;
        const parentConv = conv.parentThreadId ? conversationById.get(conv.parentThreadId) : undefined;
        const parentCanvasNodeId =
          parentConv && conv.parentNodeId
            ? canvasNodeIdForThreadNode(parentConv.id, buildThreadGroups(threadNodes(parentConv)), conv.parentNodeId)
            : null;
        described.push({ conv, groups, parentCanvasNodeId });
        layoutThreads.push({
          id: conv.id,
          parent: parentConv && parentCanvasNodeId ? { threadId: parentConv.id, cardId: parentCanvasNodeId } : undefined,
          gap: parentCanvasNodeId ? BRANCH_GAP_Y : GAP_Y,
          // While running, push the threads below in steps rather than on every new card.
          growthStep: conv.status === "starting" || conv.status === "active" ? RUN_GROWTH_STEP : undefined,
          cards: groups.map((group) => {
            const tn = groupCardContent(group.nodes);
            const id = `${conv.id}:${tn.id}`;
            const measuredWidth = byId.get(id)?.measured?.width;
            const fallbackWidth = tn.kind === "tool_group" && !expandedCards.has(id) ? TOOL_GROUP_BUTTON_W : cardWidth(tn);
            return {
              id,
              height: nodeHeights[id] ?? estimateHeight(tn),
              width: measuredWidth ?? fallbackWidth,
              alignWidth: cardAlignWidth(tn),
              reserveWidth: Math.max(cardWidth(tn), measuredWidth ?? 0),
            };
          }),
        });
      });

      // 2. Open question boxes take part too, so threads and boxes never overlap.
      const obstacles: LayoutObstacle[] = [...floatingDrafts, ...branchDrafts].map((draft) => {
        const measured = byId.get(draft.id)?.measured;
        const fallbackHeight = draft.id.startsWith("branch-draft:") ? BRANCH_DRAFT_H : FLOATING_DRAFT_H;
        return {
          id: draft.id,
          box: {
            left: draft.x,
            top: draft.y,
            right: draft.x + (measured?.width ?? FLOATING_DRAFT_W),
            bottom: draft.y + (measured?.height ?? fallbackHeight),
          },
        };
      });

      const result = layoutCanvas({ threads: layoutThreads, anchors, obstacles });
      layoutResultRef.current = result;

      // A drag in progress moves the dragged thread and its follow-ups.
      const drag = dragRef.current;
      const dragged = (id: string, position: { x: number; y: number }) =>
        drag && drag.cardIds.has(id) ? { x: position.x + drag.dx, y: position.y + drag.dy } : position;
      const draftPosition = (draft: { id: string; x: number; y: number }) => {
        const box = result.obstacles[draft.id];
        return box ? { x: box.left, y: box.top } : { x: draft.x, y: draft.y };
      };

      const out: CanvasNode[] = [];
      floatingDrafts.forEach((draft) => {
        out.push({
          id: draft.id,
          type: "floatingDraft",
          position: draftPosition(draft),
          data: {
            onOpenLlmConfig: props.onOpenLlmConfig,
            onClose: () => setFloatingDrafts((currentDrafts) => currentDrafts.filter((item) => item.id !== draft.id)),
            initialText: draft.initialText,
            initialTextToken: draft.initialTextToken,
            onSubmit: async (text: string, toneId: CanvasToneId) => {
              // Where the box is now becomes where the thread starts, even if the canvas remounts.
              const shown = layoutResultRef.current.obstacles[draft.id];
              registerPendingSpawn(rootSpawnKey(text), {
                cx: (shown?.left ?? draft.x) + FLOATING_DRAFT_W / 2,
                top: (shown?.top ?? draft.y) + DRAFT_CARD_TOP,
              });
              const started = await startCanvasQuestion(text, null, toneId);
              if (!started) return false;
              setFloatingDrafts((currentDrafts) => currentDrafts.filter((item) => item.id !== draft.id));
            },
          },
          measured: byId.get(draft.id)?.measured,
          selected: byId.get(draft.id)?.selected,
          className: byId.get(draft.id)?.className,
        });
      });

      branchDrafts.forEach((draft) => {
        out.push({
          id: draft.id,
          type: "floatingDraft",
          position: draftPosition(draft),
          data: {
            title: "Follow-up question",
            placeholder: draft.sourceHandle ? "Ask a follow-up from this tool..." : "Ask a follow-up from this card...",
            onOpenLlmConfig: props.onOpenLlmConfig,
            onClose: () => {
              setBranchDrafts((currentDrafts) => currentDrafts.filter((item) => item.id !== draft.id));
              setSelectedBranchDraftId((current) => (current === draft.id ? null : current));
            },
            onSubmit: async (text: string, toneId: CanvasToneId) => {
              const shown = layoutResultRef.current.obstacles[draft.id];
              registerPendingSpawn(followUpSpawnKey(draft.target.parentThreadId, draft.target.parentNodeId), {
                cx: (shown?.left ?? draft.x) + FLOATING_DRAFT_W / 2,
                top: (shown?.top ?? draft.y) + DRAFT_CARD_TOP,
              });
              const started = await startCanvasQuestion(text, draft.target, toneId);
              if (!started) return false;
              setBranchDrafts((currentDrafts) => currentDrafts.filter((item) => item.id !== draft.id));
              setSelectedBranchDraftId((current) => (current === draft.id ? null : current));
            },
          },
          measured: byId.get(draft.id)?.measured,
          selected: byId.get(draft.id)?.selected ?? selectedBranchDraftId === draft.id,
          className: byId.get(draft.id)?.className,
        });
      });

      described.forEach(({ conv, groups, parentCanvasNodeId }) => {
        if (!result.threads[conv.id]) return; // not placed yet; gets an anchor on the next pass
        const parentForCanvasNode = conv.parentThreadId ? allConversationById.get(conv.parentThreadId) : null;
        const parentAnchorNode =
          parentForCanvasNode && conv.parentNodeId
            ? threadNodes(parentForCanvasNode).find((node) => node.id === conv.parentNodeId) ?? null
            : null;
        const branchOrigin = parentAnchorNode ? { label: cardLabel(parentAnchorNode) } : null;

        const rowGapY = parentCanvasNodeId ? BRANCH_GAP_Y : GAP_Y;
        let questionsSeen = 0;
        const roundTexts = buildRounds(conv).map((round) => round.finalText);
        const lastTurn = Math.max(0, groups.filter((g) => groupCardContent(g.nodes).kind === "question").length - 1);
        groups.forEach((group, gi) => {
          const lastGroup = gi === groups.length - 1;
          const tn = groupCardContent(group.nodes);
          if (tn.kind === "question") questionsSeen += 1;
          const turn = Math.max(0, questionsSeen - 1);
          const id = `${conv.id}:${tn.id}`;
          const existing = byId.get(id);
          const isLast = lastGroup;
          const position = dragged(id, result.cards[id] ?? { x: 0, y: 0 });
          // The thread's opening question card carries its delete button.
          const threadToDelete = gi === 0 && tn.kind === "question" ? threadWithDescendants(conv.id) : null;
          const node: CardNode = {
            id,
            type: "card",
            position,
            measured: existing?.measured,
            selected: existing?.selected,
            className: existing?.className,
            data: {
              tn,
              pulse: tn.kind === "agent_question" && tn.body === conv.pendingQuestion && tn.answer === undefined,
              footer: isLast && conv.status === "done" ? { state: "ended" } : null,
              branchOrigin: gi === 0 && branchOrigin ? branchOrigin : undefined,
              canvasTone: gi === 0 && tn.kind === "question" ? conv.canvasTone : undefined,
              onDeleteThread: threadToDelete ? () => deleteThreads(threadToDelete) : undefined,
              deleteFollowUps: threadToDelete ? threadToDelete.size - 1 : undefined,
              onHeightChange: (height) => onCardHeightChange(id, height),
              compact: props.embedded,
              onCreateBranchDraft:
                canFollowUpFrom(conv, tn, isLast)
                  ? () =>
                      addBranchDraft(id, {
                        parentThreadId: conv.id,
                        parentNodeId: tn.id,
                        label: cardLabel(tn),
                        mode:
                          tn.kind === "question" || (tn.kind === "answer" && conv.parentThreadId === null)
                            ? "auto"
                            : "manual",
                      })
                  : undefined,
              // Every card with Follow Up also shows its turn's Revert pill, greyed when there is nothing to revert.
              revert:
                canFollowUpFrom(conv, tn, isLast)
                  ? {
                      status: revertStateForTurn(conv, turn).status,
                      sourceName: conv.source?.display_name,
                      onRevert: () => {
                        Promise.resolve(props.onRevertTurn?.(conv.id, turn)).catch((err) => {
                          setRevertError(err instanceof Error ? err.message : "Could not revert this change.");
                        });
                      },
                    }
                  : undefined,
              onCreateToolBranchDraft:
                !conv.provisional && tn.kind === "tool_group"
                  ? (tool) =>
                      addBranchDraft(id, {
                        parentThreadId: conv.id,
                        parentNodeId: tool.id,
                        label: cardLabel(tool),
                        mode: "manual",
                      }, toolHandleId(tool.id))
                  : undefined,
              confirm:
                tn.kind === "write_confirm" || tn.kind === "revert_confirm"
                  ? {
                      write: tn.kind === "write_confirm" ? conv.writes?.[tn.refId ?? ""] : undefined,
                      plan: tn.kind === "revert_confirm" && conv.pendingRevert?.revertId === tn.refId
                        ? conv.pendingRevert ?? undefined : undefined,
                      outcome: tn.kind === "revert_confirm"
                        ? conv.revertOutcomes?.find((o) => o.revertId === tn.refId) : undefined,
                      restored: tn.kind === "revert_confirm" ? revertRestored(conv, tn.refId) : undefined,
                      onAnswerWrite: (decision) => props.onAnswerWrite?.(conv.id, tn.refId ?? "", decision),
                      onAnswerRevert: (decision) => props.onAnswerRevert?.(conv.id, tn.refId ?? "", decision),
                      onDismissRevert: () => props.onDismissRevert?.(conv.id),
                      settling: isRunningConversation(conv) && turn === lastTurn,
                    }
                  : undefined,
              actionGap: rowGapY,
              reverted: tn.kind === "answer" || tn.kind === "write_confirm" ? isTurnReverted(conv, tn.kind === "write_confirm" ? conv.writes?.[tn.refId ?? ""]?.turn ?? turn : turn) : undefined,
              change: tn.kind === "answer" ? roundChange(conv, turn) : undefined,
              changed: tn.kind === "answer" ? changedWrites(conv, turn) : undefined,
              hideResult: tn.kind === "answer" ? hideResultFor(conv, turn, roundTexts[turn]) : undefined,
              writeNote: tn.kind === "answer" ? writeNoteFor(conv, turn, roundTexts[turn]) : undefined,
              onAnswer:
                tn.kind === "agent_question" && tn.body === conv.pendingQuestion && tn.answer === undefined
                  ? (text) => {
                      followActiveRef.current = { skip: null, sawRunning: false };
                      return props.onAnswer(conv.id, text);
                    }
                  : undefined,
              onInspectTool:
                tn.kind === "tool_group"
                  ? (tool, openDetail = false) => {
                      props.onSelectConversation(conv.id);
                      setFocusThreadId(conv.id);
                      setInspectedTool({ parentId: id, tool });
                      setDetailOpen((open) => openDetail || open);
                      setNodes((current) => current.map((item) => ({ ...item, selected: item.id === id })));
                    }
                  : undefined,
              expanded: expandedCards.has(id),
              onExpandedChange: (open) => setCardExpanded(id, open),
              expandedToolId:
                tn.kind === "tool_group"
                  ? tn.tools.find((tool) => expandedCards.has(toolRowKey(id, tool.id)))?.id ?? null
                  : undefined,
              onExpandedToolChange: tn.kind === "tool_group" ? (toolId) => setToolRowExpanded(id, toolId) : undefined,
            } satisfies CardData,
          };
          out.push(node);
        });
      });

      return out;
    });
  }, [
    anchors,
    branchDrafts,
    addBranchDraft,
    conversationById,
    expandedCards,
    floatingDrafts,
    nodeHeights,
    onCardHeightChange,
    ordered,
    hasStartableDataSource,
    props.embedded,
    selectedBranchDraftId,
    setCardExpanded,
    setNodes,
    setToolRowExpanded,
    showConnectDataHint,
    startCanvasQuestion,
    threadNodes,
    threadWithDescendants,
    deleteThreads,
    visibleConversations,
  ]);

  // Give every thread without a stored position one: where its question box
  // was submitted if we know that, else a free spot (older canvases, or a
  // thread started elsewhere). Threads go in tree order (a root, its
  // follow-ups, then the next root), and the pass stops at the first one that
  // cannot be placed yet: a follow-up waits until its parent is laid out at
  // measured height, and later roots wait so they land right of it.
  const unanchoredIds = ordered
    .filter((conv) => !anchors[conv.id] && threadNodes(conv).length > 0)
    .map((conv) => conv.id)
    .join("|");
  const treeOrder = useMemo(() => {
    const visible = new Set(ordered.map((conv) => conv.id));
    const out: Conversation[] = [];
    const visit = (conv: Conversation) => {
      out.push(conv);
      ordered.filter((child) => child.parentThreadId === conv.id).forEach(visit);
    };
    ordered.filter((conv) => !conv.parentThreadId || !visible.has(conv.parentThreadId)).forEach(visit);
    return out;
  }, [ordered]);
  useEffect(() => {
    if (!layoutKey || layout.key !== layoutKey || !unanchoredIds) return;
    const result = layoutResultRef.current;
    const occupied: CanvasBox[] = [
      ...Object.values(result.threads).map((thread) => thread.reserve),
      ...Object.values(result.obstacles),
    ];
    const reserveAt = (cx: number, top: number) =>
      occupied.push({ left: cx - NEW_THREAD_W / 2, right: cx + NEW_THREAD_W / 2, top, bottom: top + FLOATING_DRAFT_H });
    const additions: Record<string, ThreadAnchor> = {};
    for (const conv of treeOrder) {
      const groups = buildThreadGroups(threadNodes(conv));
      if (anchors[conv.id] || groups.length === 0) continue;
      const parent = conv.parentThreadId ? conversationById.get(conv.parentThreadId) : undefined;
      if (parent && conv.parentNodeId) {
        const parentPlacement = result.threads[parent.id];
        const parentGroups = buildThreadGroups(threadNodes(parent));
        const parentMeasured = parentGroups.every((group) => nodeHeights[`${parent.id}:${groupCardContent(group.nodes).id}`] !== undefined);
        if (!parentPlacement || !parentMeasured) break;
        const anchorId = canvasNodeIdForThreadNode(parent.id, parentGroups, conv.parentNodeId);
        const anchorTop = result.cards[anchorId]?.y ?? parentPlacement.top;
        const siblingBoxes = visibleConversations.flatMap((other) => {
          if (other.id === conv.id || other.parentThreadId !== parent.id || !other.parentNodeId) return [];
          const placement = result.threads[other.id];
          return placement && canvasNodeIdForThreadNode(parent.id, parentGroups, other.parentNodeId) === anchorId ? [placement.box] : [];
        });
        const spot =
          peekPendingSpawn(followUpSpawnKey(parent.id, conv.parentNodeId)) ??
          followUpSpot({
            parentReserve: parentPlacement.reserve,
            anchorTop,
            siblingBoxes,
            size: { width: NEW_THREAD_W, height: FLOATING_DRAFT_H },
            occupied,
          });
        additions[conv.id] = { dx: spot.cx - parentPlacement.cx, dy: spot.top - anchorTop };
        reserveAt(spot.cx, spot.top);
        continue;
      }
      const spot = peekPendingSpawn(rootSpawnKey(conv.title)) ?? nextRootSpot(occupied, NEW_THREAD_W);
      additions[conv.id] = { cx: spot.cx, top: spot.top };
      reserveAt(spot.cx, spot.top);
    }
    if (Object.keys(additions).length === 0) return;
    // Functional and idempotent: a repeated run never replaces a stored anchor.
    setLayout((prev) => {
      if (prev.key !== layoutKey) return prev;
      const missing = Object.entries(additions).filter(([id]) => !prev.anchors[id]);
      return missing.length === 0 ? prev : { ...prev, anchors: { ...prev.anchors, ...Object.fromEntries(missing) } };
    });
  }, [anchors, conversationById, layout.key, layoutKey, nodeHeights, nodes, threadNodes, treeOrder, unanchoredIds, visibleConversations]);

  const baseEdges = useMemo<Edge[]>(() => {
    const es: Edge[] = [];
    const solid = { stroke: "var(--accent)", strokeWidth: 1.5, opacity: 0.55 };
    const dashed = { strokeDasharray: "6 6", stroke: "var(--line)", strokeWidth: 1.5 };

    ordered.forEach((conv) => {
      const groups = buildThreadGroups(threadNodes(conv));
      if (groups.length === 0) return;

      if (conv.parentThreadId && conv.parentNodeId) {
        const parent = allConversationById.get(conv.parentThreadId);
        const parentGroups = parent ? buildThreadGroups(threadNodes(parent)) : null;
        const sourceId = parentGroups
          ? canvasNodeIdForThreadNode(conv.parentThreadId, parentGroups, conv.parentNodeId)
          : `${conv.parentThreadId}:${conv.parentNodeId}`;
        const targetNode = groupCardContent(groups[0].nodes);
        es.push({
          id: `e:branch:${conv.parentThreadId}:${conv.parentNodeId}:${conv.id}:${targetNode.id}`,
          source: sourceId,
          sourceHandle: (parentGroups ? subToolSourceHandle(parentGroups, conv.parentNodeId) : undefined) ?? FOLLOW_UP_SOURCE_HANDLE,
          target: `${conv.id}:${targetNode.id}`,
          targetHandle: FOLLOW_UP_TARGET_HANDLE,
          type: "followUp",
          style: solid,
        });
      }

      for (let i = 0; i < groups.length - 1; i++) {
        const sourceNode = groupCardContent(groups[i].nodes);
        const targetNode = groupCardContent(groups[i + 1].nodes);
        es.push({
          id: `${conv.id}:e:${sourceNode.id}:${targetNode.id}`,
          source: `${conv.id}:${sourceNode.id}`,
          target: `${conv.id}:${targetNode.id}`,
          style: dashed,
        });
      }
    });

    branchDrafts.forEach((draft) => {
      es.push({
        id: `e:draft:${draft.parentCanvasNodeId}:${draft.id}`,
        source: draft.parentCanvasNodeId,
        sourceHandle: draft.sourceHandle ?? FOLLOW_UP_SOURCE_HANDLE,
        target: draft.id,
        targetHandle: FOLLOW_UP_TARGET_HANDLE,
        type: "followUp",
        style: solid,
      });
    });

    return es;
  }, [allConversationById, branchDrafts, ordered, threadNodes]);

  // Hovering a thread lights up its follow-up connectors and the cards at their
  // other ends, so a follow-up's origin is clear however far away it sits.
  const [hoverThreadId, setHoverThreadId] = useState<string | null>(null);
  const { edges, linkedCardIds, linkedToolRowCss } = useMemo(() => {
    if (!hoverThreadId) return { edges: baseEdges, linkedCardIds: new Set<string>(), linkedToolRowCss: "" };
    const inThread = (id: string) => id.startsWith(`${hoverThreadId}:`);
    const linked = new Set<string>();
    const linkedWhole = new Set<string>();
    const toolRows: Array<{ nodeId: string; toolId: string }> = [];
    const out = baseEdges.map((edge) => {
      if (edge.type !== "followUp" || (!inThread(edge.source) && !inThread(edge.target))) return edge;
      const other = inThread(edge.source) ? edge.target : edge.source;
      linked.add(other);
      const toolId = other === edge.source ? toolIdFromHandle(edge.sourceHandle) : null;
      if (toolId) toolRows.push({ nodeId: other, toolId });
      else linkedWhole.add(other);
      return { ...edge, zIndex: 1, style: { ...edge.style, opacity: 1, strokeWidth: 2.25 } };
    });
    // A follow-up from one tool of an open tool group leaves from that tool's row,
    // so the row gets the ring instead of the group button. The rows are only known
    // by id here, hence a rule per row.
    const linkedToolRowCss = toolRows
      .map(({ nodeId, toolId }) => {
        const node = `.react-flow__node[data-id="${CSS.escape(nodeId)}"]`;
        const row = `[data-tool-card-id="${CSS.escape(toolId)}"]`;
        const ring = `${node} ${row} { outline: 2px solid var(--accent); outline-offset: -1px; }`;
        return linkedWhole.has(nodeId) ? ring : `${ring}\n${node}:has(${row}) .${LINK_BOX_CLASS} { outline: none; }`;
      })
      .join("\n");
    return { edges: out, linkedCardIds: linked, linkedToolRowCss };
  }, [baseEdges, hoverThreadId]);
  useEffect(() => {
    setNodes((current) => {
      let changed = false;
      const next = current.map((node) => {
        const want = linkedCardIds.has(node.id) ? FOLLOW_UP_LINK_CLASS : undefined;
        if (node.className === want) return node;
        changed = true;
        return { ...node, className: want };
      });
      return changed ? next : current;
    });
  }, [linkedCardIds, setNodes]);

  // Entry: once per canvas, after every node has been measured and laid out at
  // its real height, put the camera back where the user left it, or fit
  // everything on a first visit. Nothing else refits automatically.
  const entryKey = focusedConversation ? canvasWorkKey(allConversationById, focusedConversation) : "empty";
  const contentReady =
    nodes.length > 0 &&
    !unanchoredIds &&
    nodes.every(
      (node) =>
        Boolean(node.measured?.width && node.measured?.height) &&
        (node.type !== "card" || nodeHeights[node.id] !== undefined),
    );
  useEffect(() => {
    if (!contentReady || fittedEntryKeyRef.current === entryKey) return;
    // Two frames: positions settle after the last height lands, then React Flow syncs them.
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        fittedEntryKeyRef.current = entryKey;
        const saved = layoutKey ? loadCanvasLayout(layoutKey).viewport : undefined;
        if (saved && viewportShowsContent(saved)) moveCamera(saved, 0);
        else fitAllView(0);
      });
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [contentReady, entryKey, fitAllView, layoutKey, moveCamera, viewportShowsContent]);

  // Starting the first question remounts the canvas, which drops the ref.
  useEffect(() => {
    if (activeConv && isRunningConversation(activeConv)) followActiveRef.current = { skip: null, sawRunning: true };
    // Mount only: later runs turn following on where the user submits.
  }, []);

  // Follow: keep the newest card of the conversation the user just asked in view.
  const followedConversationId = props.activeId ?? focusThreadId;
  useEffect(() => {
    const follow = followActiveRef.current;
    if (!follow || fittedEntryKeyRef.current !== entryKey || !followedConversationId) return;
    if (followedConversationId === follow.skip) return;
    const conv = conversationById.get(followedConversationId);
    if (!conv) return;
    const cards = nodes.filter((node) => node.type === "card" && node.id.startsWith(`${conv.id}:`));
    if (cards.length === 0) return;
    const newest = cards.reduce((last, node) => (node.position.y > last.position.y ? node : last));
    // Settled only by status: turnInFlight drops when the HTTP turn returns,
    // a moment before the final events (and the answer card) arrive. After
    // settling, keep revealing briefly: the last card still gets measured and
    // moved into place.
    const settled = conv.status === "done" || conv.status === "stopped" || conv.status === "error" || conv.status === "waiting_user";
    if (!settled) follow.sawRunning = true;
    if (settled && follow.sawRunning && !follow.settled) {
      follow.settled = true;
      window.setTimeout(() => {
        if (followActiveRef.current === follow) followActiveRef.current = null;
      }, FOLLOW_SETTLE_MS);
    }
    const frame = requestAnimationFrame(() => {
      if (followActiveRef.current === follow) revealNodes([newest.id]);
    });
    return () => cancelAnimationFrame(frame);
  }, [conversationById, entryKey, followedConversationId, nodeHeights, nodes, revealNodes]);

  // A side panel that opens over the selected card slides the canvas, not the zoom.
  const chromeWidthsRef = useRef({ left: leftChromeWidth, right: rightChromeWidth });
  const selectedNodeId = selectedNode?.id ?? null;
  useEffect(() => {
    const previous = chromeWidthsRef.current;
    chromeWidthsRef.current = { left: leftChromeWidth, right: rightChromeWidth };
    const grewLeft = leftChromeWidth > previous.left;
    const grewRight = rightChromeWidth > previous.right;
    if ((!grewLeft && !grewRight) || !selectedNodeId) return;
    const frame = requestAnimationFrame(() => {
      // The left panel floats at mid-height: leave a card alone unless the panel really covers it.
      if (grewLeft && !grewRight && leftPanelBoxRef.current) {
        const panel = leftPanelBoxRef.current.getBoundingClientRect();
        const card = document.querySelector(`.react-flow__node[data-id="${CSS.escape(selectedNodeId)}"]`)?.getBoundingClientRect();
        const margin = 16;
        const covered =
          card &&
          card.left < panel.right + margin &&
          card.right > panel.left - margin &&
          card.top < panel.bottom + margin &&
          card.bottom > panel.top - margin;
        if (card && !covered) return;
      }
      revealNodes([selectedNodeId]);
    });
    return () => cancelAnimationFrame(frame);
  }, [leftChromeWidth, revealNodes, rightChromeWidth, selectedNodeId]);

  // Reveal a question box the user just opened, if it landed off screen.
  useEffect(() => {
    const id = revealNodeIdRef.current;
    if (!id) return;
    if (!nodes.some((node) => node.id === id)) {
      const pending = branchDrafts.some((draft) => draft.id === id) || floatingDrafts.some((draft) => draft.id === id);
      if (!pending) revealNodeIdRef.current = null;
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (revealNodeIdRef.current === id && revealNodes([id])) revealNodeIdRef.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [branchDrafts, floatingDrafts, nodes, revealNodes]);

  const onNodeClick: NodeMouseHandler<CanvasNode> = (_, node) => {
    if (node.type !== "card") return;
    const threadId = node.id.split(":")[0];
    if (threadId !== followedConversationId) stopFollowing();
    props.onSelectConversation(threadId);
    setFocusThreadId(threadId);
    setInspectedTool(null);
    setDetailOpen((open) => open && opensInspector(node.data.tn));
    setNodes((current) => current.map((item) => ({ ...item, selected: item.id === node.id })));
  };

  const onNodeDoubleClick: NodeMouseHandler<CanvasNode> = (_, node) => {
    if (node.type !== "card") return;
    const threadId = node.id.split(":")[0];
    if (threadId !== followedConversationId) stopFollowing();
    props.onSelectConversation(threadId);
    setFocusThreadId(threadId);
    setInspectedTool(null);
    setDetailOpen(opensInspector(node.data.tn));
    setNodes((current) => current.map((item) => ({ ...item, selected: item.id === node.id })));
  };

  function focusThread(id: string) {
    stopFollowing();
    props.onSelectConversation(id);
    setFocusThreadId(id);
    setLeftPanel(null);
    const ids = nodes.filter((n) => n.id.startsWith(`${id}:`)).map((n) => n.id);
    focusCanvasNodes(ids, { ...THREAD_FOCUS, duration: 400 });
  }

  function fitCanvasView() {
    stopFollowing();
    fitAllView(320);
  }

  function toggleLeftPanel(panel: Exclude<LeftPanel, null>) {
    setLeftPanel((current) => (current === panel ? null : panel));
  }

  function startLeftPanelResize(edge: Exclude<ResizeEdge, null>) {
    setResizeEdge(edge);
  }

  return (
    <div
      className={cn(
        "relative flex overflow-hidden bg-surface text-ink",
        props.embedded ? "h-full w-full" : "h-screen w-screen",
        !props.embedded && props.transitionPhase === "enter" && "canvas-full-transition-enter",
        !props.embedded && props.transitionPhase === "exit" && "canvas-full-transition-exit",
      )}
    >
      <div className="flex min-h-0 flex-1">
        <main ref={canvasHostRef} className="relative min-w-0 flex-1">
            <div className={cn("pointer-events-none absolute top-1/2 z-20 flex -translate-y-1/2 flex-col items-start", props.embedded ? "left-3" : "left-5")}>
              <div
                className={cn(
                  "pointer-events-auto flex flex-col items-center bg-card/96 shadow-[0_18px_48px_rgba(15,23,42,0.10)] ring-1 ring-line/50",
                  props.embedded ? "rounded-[22px] py-3" : "rounded-[28px] py-4",
                )}
                style={{ width: props.embedded ? 44 : MINI_RAIL_W }}
              >
            <button
              onClick={addFloatingDraft}
              title="New thread"
              aria-label="New thread"
              className={cn(
                "flex items-center justify-center bg-hover text-ink transition-colors hover:bg-card",
                props.embedded ? "h-9 w-9 rounded-[16px]" : "h-11 w-11 rounded-[20px]",
              )}
            >
              <Plus className={props.embedded ? "h-4 w-4" : "h-5 w-5"} />
            </button>
            <button
              onClick={
                hasCanvasDataSources || props.onConnectData
                  ? () => toggleLeftPanel("data")
                  : () => toggleLeftPanel("schema")
              }
              title={hasCanvasDataSources || props.onConnectData ? "Connect data" : "Database graph"}
              aria-label={hasCanvasDataSources || props.onConnectData ? "Connect data" : "Database graph"}
              className={cn(
                "flex items-center justify-center text-muted transition-colors hover:bg-hover hover:text-ink",
                props.embedded ? "mt-2.5 h-9 w-9 rounded-[16px]" : "mt-3 h-11 w-11 rounded-[20px]",
                (((hasCanvasDataSources || props.onConnectData) && leftPanel === "data") || (!hasCanvasDataSources && !props.onConnectData && leftPanel === "schema")) &&
                  "bg-hover text-ink",
              )}
            >
              <Database className={props.embedded ? "h-4 w-4" : "h-5 w-5"} />
            </button>
            <button
              onClick={() => toggleLeftPanel("threads")}
              title="Threads"
              aria-label="Threads"
              className={cn(
                "flex items-center justify-center text-muted transition-colors hover:bg-hover hover:text-ink",
                props.embedded ? "mt-2.5 h-9 w-9 rounded-[16px]" : "mt-3 h-11 w-11 rounded-[20px]",
                leftPanel === "threads" && "bg-hover text-ink",
              )}
            >
              <Clock3 className={props.embedded ? "h-4 w-4" : "h-5 w-5"} />
            </button>
            {/* Signed in, Settings is in the user menu. */}
            {!account && (
              <button
                onClick={props.onOpenLlmConfig}
                title="Model settings"
                aria-label="Model settings"
                className={cn(
                  "flex items-center justify-center text-muted transition-colors hover:bg-hover hover:text-ink",
                  props.embedded ? "mt-2.5 h-9 w-9 rounded-[16px]" : "mt-3 h-11 w-11 rounded-[20px]",
                )}
              >
                <Settings2 className={props.embedded ? "h-4 w-4" : "h-5 w-5"} />
              </button>
            )}
            <div className={cn("h-px bg-line/70", props.embedded ? "my-3 w-6" : "my-4 w-7")} />
            <button
              onClick={props.onNewFlow}
              title="Home"
              aria-label="Home"
              className={cn(
                "flex items-center justify-center text-muted transition-colors hover:bg-hover hover:text-ink",
                props.embedded ? "h-9 w-9 rounded-[16px]" : "h-11 w-11 rounded-[20px]",
              )}
            >
              <Home className={props.embedded ? "h-4 w-4" : "h-5 w-5"} />
            </button>
            {/* The menu ends level with the toolbar, past its py-4. */}
            {!props.embedded && <UserMenu variant="avatar" className="mt-3 h-11 w-11" menuClassName="-bottom-4" />}
              </div>
            </div>
            {leftPanel && (
              <div
                className={cn(
                  "pointer-events-none absolute z-20",
                  "top-1/2 -translate-y-1/2",
                )}
                style={{ left: effectiveLeftPanelLeft }}
              >
                <div
                  ref={leftPanelBoxRef}
                  className="nodrag nopan nowheel pointer-events-auto relative flex max-h-[calc(100vh-140px)] flex-col overflow-hidden rounded-[28px] border border-line/70 bg-[linear-gradient(180deg,#f5f7f2_0%,#fafaf8_100%)] shadow-[0_24px_60px_rgba(15,23,42,0.12)]"
                  style={{
                    width: effectiveLeftPanelWidth,
                    height: effectiveLeftPanelHeight,
                  }}
                >
                  {leftPanelResizable && (
                    <>
                      <button
                        type="button"
                        aria-label="Resize panel"
                        title="Drag to resize"
                        onMouseDown={() => startLeftPanelResize("right")}
                        className={cn(
                          "absolute right-0 top-0 z-10 h-full w-3 translate-x-1/2 cursor-ew-resize",
                          "before:absolute before:bottom-6 before:left-1/2 before:top-6 before:w-[2px] before:-translate-x-1/2 before:rounded-full before:bg-line/65 before:opacity-0 before:transition-opacity hover:before:opacity-100",
                          resizeEdge === "right" && "before:opacity-100",
                        )}
                      />
                      <button
                        type="button"
                        aria-label="Resize panel height from top"
                        title="Drag to resize"
                        onMouseDown={() => startLeftPanelResize("top")}
                        className={cn(
                          "absolute left-0 top-0 z-10 h-3 w-full -translate-y-1/2 cursor-ns-resize",
                          "before:absolute before:left-6 before:right-6 before:top-1/2 before:h-[2px] before:-translate-y-1/2 before:rounded-full before:bg-line/65 before:opacity-0 before:transition-opacity hover:before:opacity-100",
                          resizeEdge === "top" && "before:opacity-100",
                        )}
                      />
                      <button
                        type="button"
                        aria-label="Resize panel height from bottom"
                        title="Drag to resize"
                        onMouseDown={() => startLeftPanelResize("bottom")}
                        className={cn(
                          "absolute bottom-0 left-0 z-10 h-3 w-full translate-y-1/2 cursor-ns-resize",
                          "before:absolute before:left-6 before:right-6 before:top-1/2 before:h-[2px] before:-translate-y-1/2 before:rounded-full before:bg-line/65 before:opacity-0 before:transition-opacity hover:before:opacity-100",
                          resizeEdge === "bottom" && "before:opacity-100",
                        )}
                      />
                      <button
                        type="button"
                        aria-label="Resize panel from top left"
                        title="Drag to resize"
                        onMouseDown={() => startLeftPanelResize("topLeft")}
                        className="absolute left-0 top-0 z-20 h-5 w-5 -translate-x-1/3 -translate-y-1/3 cursor-nwse-resize"
                      />
                      <button
                        type="button"
                        aria-label="Resize panel from top right"
                        title="Drag to resize"
                        onMouseDown={() => startLeftPanelResize("topRight")}
                        className="absolute right-0 top-0 z-20 h-5 w-5 translate-x-1/3 -translate-y-1/3 cursor-nesw-resize"
                      />
                      <button
                        type="button"
                        aria-label="Resize panel from bottom left"
                        title="Drag to resize"
                        onMouseDown={() => startLeftPanelResize("bottomLeft")}
                        className="absolute bottom-0 left-0 z-20 h-5 w-5 -translate-x-1/3 translate-y-1/3 cursor-nesw-resize"
                      />
                      <button
                        type="button"
                        aria-label="Resize panel from bottom right"
                        title="Drag to resize"
                        onMouseDown={() => startLeftPanelResize("bottomRight")}
                        className="absolute bottom-0 right-0 z-20 h-5 w-5 translate-x-1/3 translate-y-1/3 cursor-nwse-resize"
                      />
                    </>
                  )}
                  {leftPanel === "threads" ? (
                    <CanvasRail
                      conversations={props.conversations}
                      activeId={focusThreadId}
                      onSelectThread={focusThread}
                      onDeleteThread={props.onDeleteConversation}
                    />
                  ) : leftPanel === "data" ? (
                    <CanvasDataSourcePanel
                      sources={props.dataSources ?? []}
                      selectedSourceId={props.selectedDataSourceId ?? null}
                      onSelectSource={props.onSelectDataSource}
                      onSelectAutoSource={props.onSelectAutoDataSource}
                      sourceMismatch={props.sourceMismatch}
                      onUseSuggestedSource={props.onUseSuggestedDataSource}
                      onConfirmSelectedSource={props.onConfirmSelectedDataSource}
                      onConnectData={props.onConnectData}
                      onDisconnectDataGroup={props.onDisconnectDataGroup}
                    />
                  ) : (
                    <CanvasSchemaPanel
                      canvasDb={activeConv?.database ?? selectedDataSource?.display_name ?? props.canvasDb}
                      source={selectedDataSource}
                      conversations={props.conversations}
                      activeId={focusThreadId}
                      panelWidth={leftPanelWidth}
                    />
                  )}
                </div>
              </div>
            )}

            {revertError && (
              <div
                role="alert"
                onClick={() => setRevertError(null)}
                className="absolute left-1/2 top-4 z-30 -translate-x-1/2 cursor-pointer rounded-xl border border-line bg-card px-3 py-1.5 text-[12px] text-red-600 shadow-sm"
              >
                {revertError}
              </div>
            )}

            {linkedToolRowCss && <style>{linkedToolRowCss}</style>}
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              onNodesChange={onNodesChange}
              onNodeClick={onNodeClick}
              onNodeDoubleClick={onNodeDoubleClick}
              onNodeDragStart={onNodeDragStart}
              onNodeMouseEnter={(_, node) => setHoverThreadId(node.type === "card" ? node.id.split(":")[0] : null)}
              onNodeMouseLeave={() => setHoverThreadId(null)}
              onNodeDragStop={onNodeDragStop}
              // A user pan or zoom carries an input event; our own camera moves do not.
              onMoveStart={(event) => {
                if (!event) return;
                stopFollowing();
                cameraTargetRef.current = null;
              }}
              // Remember where the camera is for the next visit, once entry has run.
              onMoveEnd={(_, viewport) => {
                if (layoutKey && fittedEntryKeyRef.current === entryKey) saveCanvasViewport(layoutKey, viewport);
              }}
              minZoom={0.2}
              maxZoom={2}
              panOnScroll
              panOnScrollMode={PanOnScrollMode.Free}
              zoomOnScroll={false}
              preventScrolling
              deleteKeyCode={null}
              proOptions={{ hideAttribution: true }}
              className={cn("canvas-dot-background", movingThread && "canvas-moving-thread")}
            >
            <Background gap={24} size={1} color="rgba(95, 109, 102, 0.16)" />
            {canvasHint && (
              <Panel position="top-center" className="pointer-events-auto">
                <div className="flex items-center gap-3 rounded-full border border-accent/30 bg-card/95 px-4 py-2 text-[13px] font-medium text-muted shadow-[0_14px_36px_rgba(15,23,42,0.12)] backdrop-blur">
                  <span>{canvasHint}</span>
                  {props.onConnectData && (
                    <button
                      type="button"
                      onClick={props.onConnectData}
                      title="Add a database or file to query"
                      className="rounded-full bg-accent px-3 py-1 text-[12px] font-semibold text-accent-ink transition hover:opacity-90"
                    >
                      Connect data
                    </button>
                  )}
                </div>
              </Panel>
            )}
            {activeConv?.provisional && (activeConv.sourceMismatch || activeConv.status === "error") && (
              <Panel position="top-center" className="pointer-events-auto max-w-md">
                <ChatStartupNotice conversation={activeConv} onConfirmSource={props.onConfirmStartupSource} onNewChat={props.onNewFlow} />
              </Panel>
            )}
            {!props.hideModeSwitch && (
              <Panel position="top-left" className="flex flex-wrap items-center gap-2">
                <FlowModeSwitch
                  mode="workspace"
                  onModeChange={(mode) => {
                    if (mode === "agent") props.onShowChat();
                  }}
                />
                {props.onToggleTemporaryChat && (
                  <TemporaryChatControl active={props.temporaryChat ?? false} onToggle={props.onToggleTemporaryChat} />
                )}
                {selectedDataSource && (
                  <button
                    type="button"
                    aria-pressed={leftPanel === "schema"}
                    onClick={() => toggleLeftPanel("schema")}
                    title={`Inspect ${selectedDataSource.display_name} schema`}
                    className={cn(
                      "inline-flex h-10 items-center gap-2 rounded-full border px-3.5 text-[12.5px] font-medium shadow-sm transition",
                      leftPanel === "schema"
                        ? "border-accent bg-accent-soft text-accent"
                        : "border-line bg-card/95 text-ink hover:bg-hover",
                    )}
                  >
                    <DialectIcon dialect={selectedDataSource.engine} className="h-4 w-4" />
                    <span className="max-w-[160px] truncate">{selectedDataSource.display_name}</span>
                    <GitBranch className="h-3.5 w-3.5 text-muted" />
                  </button>
                )}
              </Panel>
            )}
            <Panel
              position="top-right"
              className={cn(
                "flex items-center border border-line bg-card font-semibold text-ink shadow-sm",
                props.embedded
                  ? "h-10 gap-1.5 rounded-[20px] px-1.5 text-[12px]"
                  : "h-12 gap-2 rounded-[24px] px-2 text-[13px]",
              )}
            >
              {props.onStartOverWorkspace && (
                <>
                  <button
                    type="button"
                    onClick={props.onStartOverWorkspace}
                    aria-label="Start over"
                    title="Start over"
                    className={props.embedded ? toolbarIconButton(true) : cn(toolbarTextButton(false), "text-muted hover:text-ink")}
                  >
                    <RotateCcw className={props.embedded ? "h-3.5 w-3.5" : "h-4 w-4"} />
                    {!props.embedded && <span>Start over</span>}
                  </button>
                  <ToolbarDivider embedded={props.embedded} />
                </>
              )}
              {((props.embedded && props.onExpandCanvas) || props.onCollapseCanvas) && (
                <>
                  <button
                    type="button"
                    aria-label={props.embedded && props.onExpandCanvas ? "Expand canvas" : "Shrink canvas"}
                    title={props.embedded && props.onExpandCanvas ? "Expand canvas" : "Shrink canvas"}
                    onClick={props.embedded && props.onExpandCanvas ? props.onExpandCanvas : props.onCollapseCanvas}
                    className={toolbarIconButton(props.embedded)}
                  >
                    {props.embedded ? (
                      <Maximize2 className="h-3.5 w-3.5" />
                    ) : (
                      <Minimize2 className="h-4 w-4" />
                    )}
                  </button>
                  <ToolbarDivider embedded={props.embedded} />
                </>
              )}
              <div className="flex items-center">
                <button
                  type="button"
                  aria-label="Fit view"
                  title="Fit view"
                  onClick={fitCanvasView}
                  className={toolbarIconButton(props.embedded)}
                >
                  <Scan className={props.embedded ? "h-3.5 w-3.5" : "h-4 w-4"} />
                </button>
                <CanvasZoomControl
                  percent={zoomPercent}
                  embedded={props.embedded}
                  onChange={(percent) => {
                    stopFollowing();
                    cameraTargetRef.current = null;
                    void rf.zoomTo(percent / 100, { duration: 180 });
                  }}
                />
                <button
                  type="button"
                  aria-label={allCardsExpanded ? "Collapse all cards" : "Expand all cards"}
                  title={allCardsExpanded ? "Collapse all cards" : "Expand all cards"}
                  onClick={toggleAllCardsExpanded}
                  className={toolbarIconButton(props.embedded)}
                >
                  {allCardsExpanded ? (
                    <FoldVertical className={props.embedded ? "h-3.5 w-3.5" : "h-4 w-4"} />
                  ) : (
                    <UnfoldVertical className={props.embedded ? "h-3.5 w-3.5" : "h-4 w-4"} />
                  )}
                </button>
              </div>
              <ToolbarDivider embedded={props.embedded} />
              <button
                type="button"
                onClick={() => {
                  if (runningConversation) props.onStop(runningConversation.id);
                }}
                disabled={!runningConversation}
                aria-label="Pause AurigaSQL"
                title={runningConversation ? "Pause AurigaSQL" : "AurigaSQL is idle"}
                className={toolbarTextButton(props.embedded)}
              >
                <Pause className={props.embedded ? "h-3 w-3" : "h-3.5 w-3.5"} />
                Pause
              </button>
              <ToolbarDivider embedded={props.embedded} />
              <button
                type="button"
                onClick={() => {
                  if (inspectorNode) setDetailOpen((open) => !open);
                }}
                disabled={!inspectorNode}
                aria-label="Open detail"
                title={inspectorNode ? "Detail" : "Select a card to view detail"}
                className={toolbarTextButton(props.embedded)}
              >
                Detail
              </button>
            </Panel>
          </ReactFlow>
        </main>
        <CanvasInspector
          node={inspectorNode ?? null}
          open={detailOpen}
          onOpenChange={setDetailOpen}
          contained={props.embedded}
        />
      </div>
    </div>
  );
}

// Top-right canvas toolbar: every control shares one height, so spacing comes
// from button padding plus a fixed gap around each divider.
function toolbarIconButton(embedded?: boolean) {
  return cn(
    "inline-flex shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink",
    embedded ? "h-7 w-7" : "h-8 w-8",
  );
}

function toolbarTextButton(embedded?: boolean) {
  return cn(
    "inline-flex shrink-0 items-center rounded-lg transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent",
    embedded ? "h-7 gap-1 px-2.5" : "h-8 gap-1.5 px-3",
  );
}

function ToolbarDivider(props: { embedded?: boolean }) {
  return <div className={cn("w-px shrink-0 bg-line", props.embedded ? "h-5" : "h-6")} />;
}

export function CanvasPage(props: Parameters<typeof CanvasInner>[0]) {
  return (
    // Reset local drafts, layout, selection, and viewport; history lives in App.
    <ReactFlowProvider key={props.workspaceResetToken}>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  );
}
