import { createSignal } from "solid-js";
import type { DocumentBuffersService } from "./documentBuffers";
import { isQuitCancelledError } from "./transport";

export type QuitPhase =
  | "idle"
  | "probing"
  | "awaiting_decision"
  | "saving_documents"
  | "draining_persistence"
  | "confirming"
  | "completed";

export interface ConfirmQuitOptions {
  shouldAbort?: () => boolean;
  flushTimeoutMs?: number;
  probeGen?: number;
  ignorePersistenceFailures?: boolean;
  ignoreEditorRecoveryFailures?: boolean;
  retryFailedWrites?: boolean;
  onPersistenceDrained?: () => void;
}

export interface QuitCoordinatorDeps {
  buffers: Pick<
    DocumentBuffersService,
    | "getAllDirtyBuffers"
    | "hasAnyDirtyBuffers"
    | "saveAllDirtyBuffers"
    | "discardAllDirtyBuffers"
  > &
    Partial<
      Pick<
        DocumentBuffersService,
        | "flushPendingRecoveryWrites"
        | "getPendingRecoveryDeletionPromises"
        | "getRecoveryDeletionFailures"
        | "hasRecoveryWriteFailures"
        | "hasUnpersistedDirtyBuffers"
      >
    >;
  flushPendingDraftWrites?: () => void;
  hasPendingDraftWrites?: () => boolean;
  hasDraftWriteFailures?: () => boolean;
  setDirtyBufferCount?: (count: number) => Promise<void>;
  ackQuitProbe?: (
    probeGen?: number,
  ) => Promise<{ acknowledged: boolean; probe_gen: number }>;
  confirmQuit?: (opts?: ConfirmQuitOptions) => Promise<void>;
  blurActiveElement?: () => void;
  onNotifyError?: (message: string) => void;
  dirtySyncBaseRetryMs?: number;
  dirtySyncMaxRetryMs?: number;
}

export type PersistenceFailureCategory =
  | "editorRecovery"
  | "editorRecoveryDeletion"
  | "promptDrafts"
  | "commentDrafts"
  | "interviewDrafts"
  | "preferences"
  | "store";

export interface PersistenceFailureItem {
  category: PersistenceFailureCategory;
  key?: string;
  error: string;
}

export interface PersistenceFailureDetails {
  timedOut: boolean;
  categories: PersistenceFailureCategory[];
  items: PersistenceFailureItem[];
}

export class PersistenceQuitError extends Error {
  readonly details: PersistenceFailureDetails;
  constructor(message: string, details: PersistenceFailureDetails) {
    super(message);
    this.name = "PersistenceQuitError";
    this.details = details;
  }
}

export function getPersistenceFailureDetails(
  err: unknown,
): PersistenceFailureDetails | null {
  if (
    err instanceof PersistenceQuitError ||
    (err instanceof Error &&
      "details" in err &&
      err.details &&
      typeof err.details === "object" &&
      Array.isArray((err.details as PersistenceFailureDetails).categories))
  ) {
    return (err as PersistenceQuitError).details;
  }
  return null;
}

export interface QuitCoordinator {
  phase: () => QuitPhase;
  promptOpen: () => boolean;
  busy: () => boolean;
  confirming: () => boolean;
  error: () => string;
  persistenceFailure: () => boolean;
  persistenceFailureDetails: () => PersistenceFailureDetails | null;
  activeProbeGen: () => number | undefined;
  shouldPreventUnload: () => boolean;
  syncDirtyCount: (count: number, force?: boolean) => void;
  requestQuit: (eventProbeGen?: number) => Promise<void>;
  requestConfirmQuit: (opts?: {
    probeGen?: number;
    ignorePersistenceFailures?: boolean;
    ignoreEditorRecoveryFailures?: boolean;
    retryFailedWrites?: boolean;
  }) => Promise<void>;
  saveAllAndQuit: () => Promise<void>;
  retryQuit: () => Promise<void>;
  discardAndQuit: () => Promise<void>;
  cancelQuit: () => void;
  openPersistenceFailure: (
    detail: string,
    details?: PersistenceFailureDetails | null,
  ) => void;
  dispose: () => void;
}

export function isPersistenceQuitError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "PersistenceQuitError" || err.name === "QuitPersistenceError")
  );
}

const DEFAULT_DIRTY_SYNC_BASE_RETRY_MS = 200;
const DEFAULT_DIRTY_SYNC_MAX_RETRY_MS = 3200;

export function createQuitCoordinator(
  deps: QuitCoordinatorDeps,
): QuitCoordinator {
  const baseRetryMs =
    deps.dirtySyncBaseRetryMs ?? DEFAULT_DIRTY_SYNC_BASE_RETRY_MS;
  const maxRetryMs =
    deps.dirtySyncMaxRetryMs ?? DEFAULT_DIRTY_SYNC_MAX_RETRY_MS;

  const [phase, setPhase] = createSignal<QuitPhase>("idle");
  const [error, setError] = createSignal("");
  const [persistenceFailure, setPersistenceFailure] = createSignal(false);
  const [persistenceFailureDetails, setPersistenceFailureDetails] =
    createSignal<PersistenceFailureDetails | null>(null);

  let ackedDirtyCount: number | null = null;
  let desiredDirtyCount = 0;
  let dirtySyncInFlight = false;
  let dirtySyncForce = false;
  let dirtySyncRetryDelayMs = baseRetryMs;
  let dirtySyncRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let allowUnloadWithoutPrompt = false;
  let confirmQuitSeq = 0;
  let probeAttemptSeq = 0;
  let activeQuitProbeGen: number | undefined;

  const promptOpen = () => {
    const p = phase();
    return p === "awaiting_decision" || p === "saving_documents";
  };

  const busy = () => phase() === "saving_documents";

  const confirming = () => {
    const p = phase();
    return p === "draining_persistence" || p === "confirming";
  };

  function clearDirtySyncRetryTimer() {
    if (dirtySyncRetryTimer !== undefined) {
      clearTimeout(dirtySyncRetryTimer);
      dirtySyncRetryTimer = undefined;
    }
  }

  function scheduleDirtySyncRetry() {
    if (disposed || !deps.setDirtyBufferCount) return;
    if (!dirtySyncForce && desiredDirtyCount === ackedDirtyCount) return;
    if (dirtySyncRetryTimer !== undefined) return;
    const delay = dirtySyncRetryDelayMs;
    dirtySyncRetryDelayMs = Math.min(dirtySyncRetryDelayMs * 2, maxRetryMs);
    dirtySyncRetryTimer = setTimeout(() => {
      dirtySyncRetryTimer = undefined;
      void flushDirtyBufferCount();
    }, delay);
  }

  async function flushDirtyBufferCount() {
    if (disposed || dirtySyncInFlight || !deps.setDirtyBufferCount) return;
    clearDirtySyncRetryTimer();
    dirtySyncInFlight = true;
    try {
      while (
        !disposed &&
        (dirtySyncForce || desiredDirtyCount !== ackedDirtyCount)
      ) {
        const nextCount = desiredDirtyCount;
        const wasForced = dirtySyncForce;
        dirtySyncForce = false;
        try {
          await deps.setDirtyBufferCount(nextCount);
          ackedDirtyCount = nextCount;
          dirtySyncRetryDelayMs = baseRetryMs;
        } catch {
          // Any failed update leaves Rust's state uncertain (e.g. request reached
          // Rust but its response was lost), so invalidate ackedDirtyCount and
          // preserve forced sync across failures with bounded backoff.
          ackedDirtyCount = null;
          if (wasForced) dirtySyncForce = true;
          scheduleDirtySyncRetry();
          break;
        }
      }
    } finally {
      dirtySyncInFlight = false;
      if (
        !disposed &&
        dirtySyncRetryTimer === undefined &&
        (dirtySyncForce || desiredDirtyCount !== ackedDirtyCount)
      ) {
        void flushDirtyBufferCount();
      }
    }
  }

  function scheduleDirtyBufferSync(count: number, force = false) {
    const countChanged = count !== desiredDirtyCount;
    desiredDirtyCount = count;
    if (force) dirtySyncForce = true;
    if (dirtySyncForce || desiredDirtyCount !== ackedDirtyCount) {
      if (dirtySyncRetryTimer !== undefined) {
        if (!force && !countChanged) return;
        clearDirtySyncRetryTimer();
        dirtySyncRetryDelayMs = baseRetryMs;
      }
      void flushDirtyBufferCount();
    }
  }

  function syncDirtyCount(count: number, force = false) {
    if (count > 0) {
      allowUnloadWithoutPrompt = false;
      if (phase() === "completed") {
        setPhase("idle");
      }
    }
    scheduleDirtyBufferSync(count, force);
  }

  function openDecisionPrompt(
    nextError = "",
    isPersistenceError = false,
    details: PersistenceFailureDetails | null = null,
  ): void {
    setError(nextError);
    setPersistenceFailure(isPersistenceError);
    setPersistenceFailureDetails(isPersistenceError ? details : null);
    setPhase("awaiting_decision");
  }

  async function requestConfirmQuit(opts?: {
    probeGen?: number;
    ignorePersistenceFailures?: boolean;
    ignoreEditorRecoveryFailures?: boolean;
    retryFailedWrites?: boolean;
  }): Promise<void> {
    if (disposed || !deps.confirmQuit || confirming()) return;
    deps.flushPendingDraftWrites?.();
    deps.buffers.flushPendingRecoveryWrites?.();

    const seq = ++confirmQuitSeq;
    allowUnloadWithoutPrompt = false;
    const hasPendingDeletions =
      (deps.buffers.getPendingRecoveryDeletionPromises?.().length ?? 0) > 0;
    const ignoreEditorRecovery =
      opts?.ignoreEditorRecoveryFailures ?? Boolean(opts?.ignorePersistenceFailures);
    setPhase(
      opts?.ignorePersistenceFailures &&
        ignoreEditorRecovery &&
        !hasPendingDeletions
        ? "confirming"
        : "draining_persistence",
    );
    deps.blurActiveElement?.();

    try {
      if (opts?.ignorePersistenceFailures) {
        await drainRecoveryDeletions();
        if (disposed) return;
      }
      await deps.confirmQuit({
        probeGen: opts?.probeGen ?? activeQuitProbeGen,
        ignorePersistenceFailures: opts?.ignorePersistenceFailures,
        ignoreEditorRecoveryFailures: opts?.ignoreEditorRecoveryFailures,
        retryFailedWrites: opts?.retryFailedWrites,
        onPersistenceDrained: () => {
          if (seq === confirmQuitSeq && !disposed) {
            setPhase("confirming");
          }
        },
      });
      if (disposed) return;
      if (seq === confirmQuitSeq) {
        allowUnloadWithoutPrompt = true;
        setPhase("completed");
      }
    } catch (err) {
      if (disposed) return;
      if (seq === confirmQuitSeq) {
        allowUnloadWithoutPrompt = false;
      }
      const detail = err instanceof Error ? err.message : String(err ?? "");
      if (isPersistenceQuitError(err)) {
        const details = getPersistenceFailureDetails(err);
        const includesEditorRecovery =
          !details ||
          details.categories.includes("editorRecovery") ||
          details.categories.includes("editorRecoveryDeletion");
        if (includesEditorRecovery) {
          const dirtyCount = deps.buffers.getAllDirtyBuffers().length;
          if (deps.buffers.hasAnyDirtyBuffers() || dirtyCount > 0) {
            scheduleDirtyBufferSync(Math.max(dirtyCount, 1), true);
          }
        }
        openDecisionPrompt(detail, true, details);
      } else if (isQuitCancelledError(err)) {
        // Fallback dialog already cancelled or superseded this quit request.
        if (seq === confirmQuitSeq) {
          setPhase("idle");
        }
      } else {
        deps.onNotifyError?.(
          detail ? `Could not quit: ${detail}` : "Could not quit.",
        );
        if (seq === confirmQuitSeq) {
          setPhase("idle");
        }
      }
    }
  }

  async function requestQuit(eventProbeGen?: number): Promise<void> {
    if (disposed) return;
    const attemptSeq = ++probeAttemptSeq;
    if (phase() === "idle" || phase() === "completed") {
      setPhase("probing");
    }

    let probeGen: number | undefined = eventProbeGen;
    if (deps.ackQuitProbe) {
      try {
        const ack = await deps.ackQuitProbe(eventProbeGen);
        if (disposed) return;
        if (ack && ack.acknowledged === false) {
          if (attemptSeq === probeAttemptSeq && phase() === "probing") {
            setPhase("idle");
          }
          return;
        }
        if (ack && typeof ack.probe_gen === "number") {
          probeGen = ack.probe_gen;
        }
      } catch {
        // Proceed with quit handshake even if ack_quit_probe fails on a mock bridge.
      }
    }

    if (disposed) return;

    // Reject superseded or stale probes.
    if (attemptSeq !== probeAttemptSeq) {
      return;
    }
    if (
      probeGen !== undefined &&
      activeQuitProbeGen !== undefined &&
      probeGen < activeQuitProbeGen
    ) {
      if (phase() === "probing") {
        setPhase("idle");
      }
      return;
    }

    if (probeGen !== undefined) {
      activeQuitProbeGen = probeGen;
    }

    if (confirming() || promptOpen()) {
      return;
    }

    // Hot exit: flush pending recovery/draft writes and quit without a modal
    // whenever durable persistence succeeds. Only fall back to the decision
    // modal if recovery persistence actually fails.
    if (deps.confirmQuit) {
      await requestConfirmQuit({ probeGen });
    } else if (phase() === "probing") {
      setPhase("idle");
    }
  }

  async function saveAllAndQuit(): Promise<void> {
    if (disposed || busy()) return;
    setPhase("saving_documents");
    setError("");
    setPersistenceFailure(false);
    setPersistenceFailureDetails(null);

    const result = await deps.buffers.saveAllDirtyBuffers();
    if (disposed) return;

    if (result.failed.length > 0) {
      const names = result.failed.map((f) => f.title).join(", ");
      openDecisionPrompt(
        `Could not save ${names}. Cancel to resolve conflicts or discard changes.`,
        false,
      );
      return;
    }

    if (deps.buffers.hasAnyDirtyBuffers()) {
      const remaining = deps.buffers.getAllDirtyBuffers();
      const names = remaining.map((item) => item.title).join(", ");
      scheduleDirtyBufferSync(Math.max(remaining.length, 1), true);
      openDecisionPrompt(
        names
          ? `Unsaved changes remain in ${names}. Save again or cancel to review.`
          : "Unsaved changes remain. Save again or cancel to review.",
        false,
      );
      return;
    }

    if (!deps.confirmQuit) {
      setPhase("idle");
      return;
    }
    await requestConfirmQuit({ retryFailedWrites: true });
  }

  async function drainRecoveryDeletions(timeoutMs = 5000): Promise<void> {
    if (!deps.buffers.getPendingRecoveryDeletionPromises) return;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const pending = deps.buffers.getPendingRecoveryDeletionPromises();
      if (pending.length === 0) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new PersistenceQuitError(
          "Timed out waiting for discarded editor recovery snapshots to be deleted before quitting.",
          {
            timedOut: true,
            categories: ["editorRecoveryDeletion"],
            items: [
              {
                category: "editorRecoveryDeletion",
                error: "Timed out deleting discarded editor recovery snapshots",
              },
            ],
          },
        );
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), remaining);
      });
      const settled = await Promise.race([
        Promise.all(pending).then(() => "drained" as const),
        timeoutPromise,
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (settled === "timeout") {
        throw new PersistenceQuitError(
          "Timed out waiting for discarded editor recovery snapshots to be deleted before quitting.",
          {
            timedOut: true,
            categories: ["editorRecoveryDeletion"],
            items: [
              {
                category: "editorRecoveryDeletion",
                error: "Timed out deleting discarded editor recovery snapshots",
              },
            ],
          },
        );
      }
      const nextPending = deps.buffers.getPendingRecoveryDeletionPromises();
      if (
        nextPending.length === 0 ||
        (nextPending.length === pending.length &&
          nextPending.every((p, idx) => p === pending[idx]))
      ) {
        break;
      }
    }
    const deletionFailures = deps.buffers.getRecoveryDeletionFailures?.() ?? [];
    if (deletionFailures.length > 0) {
      const first =
        deletionFailures[0]?.error ?? "Failed to delete recovery snapshot";
      const extra =
        deletionFailures.length > 1
          ? ` (+${deletionFailures.length - 1} more)`
          : "";
      throw new PersistenceQuitError(
        `Failed to clear discarded editor recovery state before quitting: ${first}${extra}`,
        {
          timedOut: false,
          categories: ["editorRecoveryDeletion"],
          items: deletionFailures.map((f) => ({
            category: "editorRecoveryDeletion" as const,
            key: f.key,
            error: f.error,
          })),
        },
      );
    }
  }

  async function retryQuit(): Promise<void> {
    if (disposed || busy()) return;
    setError("");
    setPersistenceFailure(false);
    setPersistenceFailureDetails(null);
    if (!deps.confirmQuit) {
      setPhase("idle");
      return;
    }
    await requestConfirmQuit({ retryFailedWrites: true });
  }

  async function discardAndQuit(): Promise<void> {
    if (disposed || busy()) return;
    const consentedToDiscardPersistence = persistenceFailure();
    const details = persistenceFailureDetails();
    const includesEditorRecovery =
      !consentedToDiscardPersistence ||
      !details ||
      details.categories.includes("editorRecovery") ||
      details.categories.includes("editorRecoveryDeletion");
    if (
      consentedToDiscardPersistence &&
      !includesEditorRecovery &&
      deps.buffers.hasRecoveryWriteFailures?.()
    ) {
      const mergedCategories: PersistenceFailureCategory[] = [
        ...(details?.categories ?? []),
      ];
      if (!mergedCategories.includes("editorRecovery")) {
        mergedCategories.push("editorRecovery");
      }
      const mergedItems: PersistenceFailureItem[] = [
        ...(details?.items ?? []),
        {
          category: "editorRecovery",
          error: "Editor recovery failed to save before quitting",
        },
      ];
      openPersistenceFailure(
        "Failed to save editor recovery state before quitting. Save, retry, or explicitly discard changes.",
        {
          timedOut: details?.timedOut ?? false,
          categories: mergedCategories,
          items: mergedItems,
        },
      );
      return;
    }
    if (includesEditorRecovery) {
      deps.buffers.discardAllDirtyBuffers();
    }
    setError("");
    setPersistenceFailure(false);
    setPersistenceFailureDetails(null);
    if (!deps.confirmQuit) {
      setPhase("idle");
      return;
    }
    await requestConfirmQuit({
      ignorePersistenceFailures: consentedToDiscardPersistence,
      ignoreEditorRecoveryFailures:
        consentedToDiscardPersistence && includesEditorRecovery,
    });
  }

  function cancelQuit(): void {
    if (busy()) return;
    setError("");
    setPersistenceFailure(false);
    setPersistenceFailureDetails(null);
    setPhase("idle");
  }

  function openPersistenceFailure(
    detail: string,
    details: PersistenceFailureDetails | null = null,
  ): void {
    if (disposed) return;
    const includesEditorRecovery =
      !details ||
      details.categories.includes("editorRecovery") ||
      details.categories.includes("editorRecoveryDeletion");
    if (includesEditorRecovery) {
      const dirtyCount = deps.buffers.getAllDirtyBuffers().length;
      if (deps.buffers.hasAnyDirtyBuffers() || dirtyCount > 0) {
        scheduleDirtyBufferSync(Math.max(dirtyCount, 1), true);
      }
    }
    openDecisionPrompt(detail, true, details);
  }

  function shouldPreventUnload(): boolean {
    if (allowUnloadWithoutPrompt) return false;
    return (
      persistenceFailure() ||
      Boolean(deps.buffers.hasRecoveryWriteFailures?.()) ||
      Boolean(deps.buffers.hasUnpersistedDirtyBuffers?.()) ||
      Boolean(deps.hasPendingDraftWrites?.()) ||
      Boolean(deps.hasDraftWriteFailures?.())
    );
  }

  function dispose(): void {
    disposed = true;
    clearDirtySyncRetryTimer();
  }

  return {
    phase,
    promptOpen,
    busy,
    confirming,
    error,
    persistenceFailure,
    persistenceFailureDetails,
    activeProbeGen: () => activeQuitProbeGen,
    shouldPreventUnload,
    syncDirtyCount,
    requestQuit,
    requestConfirmQuit,
    saveAllAndQuit,
    retryQuit,
    discardAndQuit,
    cancelQuit,
    openPersistenceFailure,
    dispose,
  };
}
