import type {
  DraftGateState,
  DraftId,
  DraftStatus,
  MailboxId,
  RejectReason,
} from "@contract/index";

export interface GateQueueItemInput {
  id: DraftId;
  mailboxId: MailboxId;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  createdAt: string;
  expiresAt: string;
  dryRun: boolean;
  from: string;
  status: DraftStatus;
  source: "web" | "mcp" | "unknown";
  owner?: string;
  ownerEmail?: string;
  rejectReason?: RejectReason | null;
}

export interface UnifiedGateQueueItem extends GateQueueItemInput {
  isApproval: boolean;
}

export const BLOCKING_RULE_CODES = new Set([
  "empty_body",
  "leftover_placeholder",
  "duplicate",
  "claimed_attachment",
  "quota_exceeded",
  "from_mismatch",
  "smtp_not_configured",
  "stub_mailbox",
  "mailbox_forbidden",
]);

export function computeBlockingCodes(params: {
  ruleWarnings: Array<{ code: string; message: string }>;
  quotaRemaining: number;
  remainingMs: number;
  isOffline: boolean;
}): string[] {
  const codes = new Set<string>();
  for (const warning of params.ruleWarnings) {
    codes.add(warning.code);
  }
  if (params.quotaRemaining <= 0) {
    codes.add("quota_exceeded");
  }
  if (params.remainingMs <= 0) {
    codes.add("expired");
  }
  if (params.isOffline) {
    codes.add("offline");
  }
  return [...codes];
}

export function mergeGateQueue(
  myDrafts: GateQueueItemInput[],
  approvals: GateQueueItemInput[],
): UnifiedGateQueueItem[] {
  const byId = new Map<string, UnifiedGateQueueItem>();
  for (const item of myDrafts) {
    byId.set(item.id, { ...item, isApproval: false });
  }
  for (const item of approvals) {
    byId.set(item.id, { ...item, isApproval: true });
  }
  return [...byId.values()].sort((a, b) => {
    const aMs = Date.parse(a.expiresAt) || Number.MAX_SAFE_INTEGER;
    const bMs = Date.parse(b.expiresAt) || Number.MAX_SAFE_INTEGER;
    if (aMs !== bMs) return aMs - bMs;
    return Date.parse(b.createdAt) - Date.parse(a.createdAt);
  });
}

export type DraftGateAction =
  | { type: "LOAD_START" }
  | {
      type: "LOAD_SUCCESS";
      draftId: DraftId;
      status: DraftStatus;
      rejectReason?: RejectReason | null;
      remainingMs: number;
      preserveDryRunOnce?: boolean;
    }
  | { type: "LOAD_FORBIDDEN"; message?: string }
  | { type: "LOAD_ERROR"; error: string; message: string }
  | { type: "SET_CONFIRMED"; confirmed: boolean }
  | { type: "TOGGLE_DRY_RUN_ONCE"; dryRunOnce: boolean }
  | { type: "SET_REJECT_REASON"; reason: RejectReason }
  | { type: "SUBMIT_START" }
  | { type: "SUBMIT_ABORT" }
  | { type: "SEND_DRY_RUN_OK"; draftId: DraftId }
  | { type: "SEND_SUCCESS"; draftId: DraftId; sentMailboxId?: MailboxId }
  | { type: "SEND_LOCKED"; draftId: DraftId }
  | { type: "SEND_UNKNOWN"; draftId: DraftId }
  | { type: "REJECT_SUCCESS"; draftId: DraftId; rejectReason: RejectReason | null }
  | { type: "TICK_EXPIRED" };

export function draftGateReducer(state: DraftGateState, action: DraftGateAction): DraftGateState {
  switch (action.type) {
    case "LOAD_START":
      return { kind: "loading" };

    case "LOAD_FORBIDDEN":
      return { kind: "forbidden", message: action.message };

    case "LOAD_ERROR":
      return { kind: "error", error: action.error, message: action.message };

    case "LOAD_SUCCESS": {
      if (action.status === "sending") {
        return { kind: "sending", draftId: action.draftId };
      }
      if (action.status === "send_unknown") {
        return { kind: "send_unknown", draftId: action.draftId };
      }
      if (action.status === "sent") {
        return { kind: "sent", draftId: action.draftId, dryRun: false };
      }
      if (action.status === "rejected") {
        return {
          kind: "rejected",
          draftId: action.draftId,
          rejectReason: action.rejectReason ?? null,
        };
      }
      if (action.status === "expired" || action.remainingMs <= 0) {
        return { kind: "expired", draftId: action.draftId };
      }
      const prevDryRunOnce =
        action.preserveDryRunOnce && state.kind === "prepared" ? state.dryRunOnce : false;
      return {
        kind: "prepared",
        draftId: action.draftId,
        confirmed: false,
        dryRunOnce: prevDryRunOnce,
        submitting: false,
      };
    }

    case "SET_CONFIRMED":
      if (state.kind !== "prepared") return state;
      return { ...state, confirmed: action.confirmed };

    case "TOGGLE_DRY_RUN_ONCE":
      if (state.kind !== "prepared" || state.submitting) return state;
      return { ...state, dryRunOnce: action.dryRunOnce };

    case "SET_REJECT_REASON":
      if (state.kind !== "prepared" || state.submitting) return state;
      return { ...state, rejectReason: action.reason };

    case "SUBMIT_START":
      if (state.kind !== "prepared") return state;
      return { ...state, confirmed: true, submitting: true };

    case "SUBMIT_ABORT":
      if (state.kind !== "prepared") return state;
      return { ...state, confirmed: false, submitting: false };

    case "SEND_DRY_RUN_OK":
      return {
        kind: "prepared",
        draftId: action.draftId,
        confirmed: false,
        dryRunOnce: state.kind === "prepared" ? state.dryRunOnce : true,
        submitting: false,
      };

    case "SEND_SUCCESS":
      return {
        kind: "sent",
        draftId: action.draftId,
        dryRun: false,
        sentMailboxId: action.sentMailboxId,
      };

    case "SEND_LOCKED":
      return { kind: "sending", draftId: action.draftId };

    case "SEND_UNKNOWN":
      return { kind: "send_unknown", draftId: action.draftId };

    case "REJECT_SUCCESS":
      return {
        kind: "rejected",
        draftId: action.draftId,
        rejectReason: action.rejectReason,
      };

    case "TICK_EXPIRED":
      if (state.kind !== "prepared" || state.submitting) return state;
      return { kind: "expired", draftId: state.draftId };

    default:
      return state;
  }
}
