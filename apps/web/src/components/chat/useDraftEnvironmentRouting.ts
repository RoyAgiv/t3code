import { useMessages, msg, useGT } from "gt-react";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useLoadBalancedEnvironment } from "../../hooks/useLoadBalancedEnvironment";
import { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { type ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  resolveReportedProviderEnabled,
  type OwnerPlacementPolicy,
} from "@t3tools/contracts/settings";
import { isAutomaticWorkerEnvironment } from "@t3tools/client-runtime/placement-policy";
import {
  buildWorkersGatewayCreateInput,
  sendWorkersGatewayCreate,
  workersGatewayTransport,
} from "@t3tools/client-runtime/workers-gateway";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isTriagePrompt, replaceTriagePlaybookLink } from "@t3tools/shared/triagePrompt";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { shallow } from "zustand/shallow";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useComposerDraftStore, DraftId } from "../../composerDraftStore";
import { type EnvironmentPresentation, useEnvironmentProviders } from "../../state/environments";
import { currentClientMetadata } from "../../connection/platform";
import { readProject, readProjects, subscribeProjects, useProjects } from "../../state/entities";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { DraftSessionState } from "../../composerDraftStore";
import {
  automaticWorkersSendWarning,
  environmentsReadingEveryThread,
  loadBalancingSendWarning,
} from "./composerSend.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { retargetDraftWorkspace } from "../../lib/retargetDraftWorkspace";
import { trackPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import { vcsEnvironment } from "../../state/vcs";
import { readInitialBranchRefs } from "../../state/queries";
import { resolveDefaultWorktreeBaseBranch } from "../BranchToolbar.logic";
import { seedDraftModelSelection } from "../../lib/seedDraftModelSelection";
import { workersReservationLedger } from "../../state/workersReservations";
import { draftFanoutSelectionsAtom } from "./chatViewSend";

interface DraftEnvironmentRoutingInput {
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly envLocked: boolean;
  readonly automaticEnvironment: boolean;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  readonly environmentById: ReadonlyMap<EnvironmentId, EnvironmentPresentation>;
  readonly providersByEnvironment: ReturnType<typeof useEnvironmentProviders>;
  readonly loadBalancingSettings: {
    readonly loadBalancingWeights: Readonly<Record<string, number>>;
  };
  /** Owner two-choice placement; null/absent keeps legacy generic balancing. */
  readonly ownerPlacementPolicy?: OwnerPlacementPolicy | null;
  readonly workersGatewayModelSelection?: ModelSelection | null;
  readonly referencedThreadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly activeProviderInstanceId: ProviderInstanceId | null;
  readonly selectedProvider: ProviderDriverKind;
  readonly composerHasAttachments: boolean;
  readonly activeProjectKey: string | null;
  readonly activeProjectIsScratch: boolean;
  readonly projectGroupingSettings: ReturnType<typeof selectProjectGroupingSettings>;
  readonly sendInFlightRef: { readonly current: boolean };
}

// Multiple-model selections are kept per route, so a draft moving machine takes them along.
export function carryFanoutSelections(
  draft: Pick<DraftSessionState, "environmentId" | "threadId">,
  environmentId: EnvironmentId,
) {
  if (draft.environmentId === environmentId) return;
  const selectionsOn = (id: EnvironmentId) =>
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(id, draft.threadId)));
  appAtomRegistry.set(
    selectionsOn(environmentId),
    appAtomRegistry.get(selectionsOn(draft.environmentId)),
  );
}

// A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
function readDestinationWorkspace(draft: DraftSessionState, projectRef: ScopedProjectRef) {
  return retargetDraftWorkspace(draft, projectRef, AbortSignal.timeout(5_000));
}

// The base a new worktree starts from follows the draft to another machine when it exists there.
function worktreeBase(draft: DraftSessionState) {
  return draft.envMode === "worktree" && draft.worktreePath === null ? draft.branch : null;
}

function changesProject(draft: DraftSessionState, projectRef: ScopedProjectRef) {
  return (
    draft.environmentId !== projectRef.environmentId || draft.projectId !== projectRef.projectId
  );
}

/**
 * Which machine an unsent draft runs on: automatic load balancing across the
 * project's machines, or a manual switch, which may first open a scratch
 * project on the target machine. A triage draft takes its session along: the
 * target machine prepares one, and the playbook link follows.
 */
export function useDraftEnvironmentRouting(input: DraftEnvironmentRoutingInput) {
  const m = useMessages();
  const gt = useGT();
  const {
    draftId,
    draftThread,
    envLocked,
    automaticEnvironment,
    logicalProjectEnvironments,
    environmentById,
    providersByEnvironment,
    loadBalancingSettings,
    ownerPlacementPolicy,
    workersGatewayModelSelection,
    referencedThreadContexts,
    activeProviderInstanceId,
    selectedProvider,
    composerHasAttachments,
    activeProjectKey,
    activeProjectIsScratch,
    projectGroupingSettings,
    sendInFlightRef,
  } = input;
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const getDraftSession = useComposerDraftStore((store) => store.getDraftSession);
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const setPrompt = useComposerDraftStore((store) => store.setPrompt);
  const prepareTriage = useAtomCommand(serverEnvironment.prepareTriage, { reportFailure: false });
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );
  const allProjects = useProjects();
  const readRefs = useAtomCommand(vcsEnvironment.readRefs, { reportFailure: false });
  const { openScratchProject } = useScratchProject();
  const balancedId = draftThread?.loadBalancedEnvironmentId;
  // Owner placement never ranks locally: the gateway ingress ranks at send,
  // so composing-time load balancing (and its pinning effect) stays inert.
  const needsLoadBalancing =
    automaticEnvironment &&
    !ownerPlacementPolicy &&
    (!balancedId ||
      (!composerHasAttachments &&
        !draftThread?.promotedTo &&
        environmentById.get(balancedId)?.connection.phase !== "connected"));
  const eligibleEnvironmentIds = automaticEnvironment
    ? logicalProjectEnvironments
        .filter((candidate) => {
          const environment = environmentById.get(candidate.environmentId);
          return (
            environment?.connection.phase === "connected" &&
            (loadBalancingSettings.loadBalancingWeights[candidate.environmentId] ?? 50) > 0 &&
            providersByEnvironment
              .get(candidate.environmentId)
              ?.some(
                (provider) =>
                  (activeProviderInstanceId === null ||
                    provider.instanceId === activeProviderInstanceId) &&
                  provider.driver === selectedProvider &&
                  (environment.serverConfig?.settings
                    ? resolveReportedProviderEnabled(
                        environment.serverConfig.settings,
                        candidate.projectId,
                        provider,
                      )
                    : provider.enabled) &&
                  provider.installed &&
                  provider.status !== "error" &&
                  provider.auth.status !== "unauthenticated" &&
                  provider.availability !== "unavailable",
              ) &&
            // Owner placement: Automatic workers are only the authorized,
            // positively classified linux machines — never the workstation,
            // a held machine, or the client's primary by label or icon.
            (!ownerPlacementPolicy ||
              isAutomaticWorkerEnvironment(
                {
                  environmentId: candidate.environmentId,
                  os: environment.serverConfig?.environment.platform.os,
                },
                ownerPlacementPolicy,
              ))
          );
        })
        .toSorted((a, b) => {
          if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
          return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
        })
        .map((candidate) => candidate.environmentId)
    : [];
  const draftEnvironmentId = automaticEnvironment ? (draftThread?.environmentId ?? null) : null;
  const linkedEnvironments = useLinkedEnvironments(draftEnvironmentId);
  const loadBalancingCandidates = environmentsReadingEveryThread({
    threadContexts: referencedThreadContexts,
    candidateEnvironmentIds: eligibleEnvironmentIds,
    draftEnvironmentId,
    linkedEnvironments,
  });
  const loadBalancing = useLoadBalancedEnvironment(
    needsLoadBalancing ? loadBalancingCandidates : [],
    loadBalancingSettings.loadBalancingWeights,
    ownerPlacementPolicy ? { ledger: workersReservationLedger, commandId: draftId } : undefined,
  );
  // Terminal release: once accepted as a thread, telemetry accounts for the load.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the Workers reservation once the draft is accepted as a thread
  useEffect(() => {
    if (draftThread?.promotedTo && draftId) workersReservationLedger.release(draftId);
  }, [draftThread?.promotedTo, draftId]);
  const mountedRoutingScope = useRef<object | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates send preparation when the draft or project scope closes
  useLayoutEffect(() => {
    mountedRoutingScope.current = { draftId, activeProjectKey };
    return () => {
      mountedRoutingScope.current = null;
    };
  }, [draftId, activeProjectKey]);
  const readRouting = useStableCallback(() => ({ input, loadBalancingCandidates }));
  const readWorktreeBase = async (projectRef: ScopedProjectRef, branch: string | null) => {
    const cwd = readProject(projectRef)?.workspaceRoot;
    if (!cwd) return null;
    const { environmentId } = projectRef;
    const call = { signal: AbortSignal.timeout(5_000) };
    if (branch) {
      let cursor: number | undefined;
      do {
        const matching = await readRefs(
          {
            environmentId,
            input: {
              cwd,
              query: branch.slice(0, 256),
              cursor,
              includeMatchingRemoteRefs: true,
              // Only a refresh confirms a base created outside T3 Code since the last listing.
              refresh: cursor === undefined,
            },
          },
          call,
        );
        if (matching._tag !== "Success") break;
        if (matching.value.refs.some((ref) => ref.name === branch)) return branch;
        cursor = matching.value.nextCursor ?? undefined;
      } while (cursor !== undefined && !call.signal.aborted);
    }
    const result = await readRefs({ environmentId, input: { cwd, limit: 2 } }, call);
    return result._tag === "Success" ? resolveDefaultWorktreeBaseBranch(result.value.refs) : null;
  };
  const readWorktreeBaseStable = useStableCallback(readWorktreeBase);
  // Hostless Workers ingress: candidates are the already-eligible admitted
  // workers; the ingress ranks them and returns an immutable mapping. Any
  // missing transport, identity, candidate, or rejection fails closed.
  const routeViaWorkersGateway = async (draft: DraftSessionState) => {
    if (!ownerPlacementPolicy || !draftId || !workersGatewayTransport()) return null;
    const project = allProjects.find(
      (candidate) =>
        candidate.environmentId === draft.environmentId && candidate.id === draft.projectId,
    );
    if (!project) return null;
    const candidateIds = new Set(loadBalancingCandidates);
    const candidates = logicalProjectEnvironments.flatMap((candidate) =>
      candidate.projectId !== null && candidateIds.has(candidate.environmentId)
        ? [
            {
              host: environmentById.get(candidate.environmentId)?.label ?? candidate.label,
              environmentId: candidate.environmentId,
              projectId: candidate.projectId,
            },
          ]
        : [],
    );
    const input = buildWorkersGatewayCreateInput({
      commandId: draftId,
      logicalProjectId: deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings),
      repoIdentity: project.repositoryIdentity
        ? repositoryGroupingKeyOf(project.repositoryIdentity)
        : null,
      candidates,
      title: project.title,
      message: getComposerDraft(draftId)?.prompt ?? "",
      modelSelection: workersGatewayModelSelection ?? undefined,
    });
    if (!input) return null;
    const result = await sendWorkersGatewayCreate(input);
    return result.ok ? result.mapping : null;
  };
  const refreshBeforeSend = (isGitRepo = true) => {
    if (!draftId || !draftThread || draftThread.promotedTo) return null;
    const originalDraft = getDraftSession(draftId);
    const scope = mountedRoutingScope.current;
    if (!originalDraft || originalDraft.promotedTo || !scope) return null;
    // Owner placement routes an unpinned fresh draft at send time too: the
    // first pin is the routing decision, after which the host is stable.
    const shouldBalance =
      automaticEnvironment &&
      !composerHasAttachments &&
      (originalDraft.loadBalancedEnvironmentId != null || ownerPlacementPolicy != null);
    if (
      !shouldBalance &&
      (!isGitRepo ||
        activeProjectIsScratch ||
        originalDraft.envMode !== "worktree" ||
        originalDraft.worktreePath !== null ||
        originalDraft.branch !== null)
    )
      return null;
    const composerDraft = useComposerDraftStore.getState().getComposerDraft(draftId);
    const readCurrentRouting = () => {
      const current = readRouting();
      const latestDraft = getDraftSession(draftId);
      const draftMatches =
        latestDraft === originalDraft ||
        // The picker may fill an empty base while any of the routing reads are pending.
        // A local pick also switches to manual. Accept that only when staying on this machine.
        (originalDraft.envMode === "worktree" &&
          originalDraft.branch === null &&
          latestDraft?.branch != null &&
          shallow(latestDraft, {
            ...originalDraft,
            branch: latestDraft.branch,
            environmentSelection:
              !shouldBalance && latestDraft.environmentSelection === "manual"
                ? "manual"
                : (originalDraft.environmentSelection ?? "auto"),
            // A fresh draft lacks this key; any store update writes it as null.
            loadBalancedEnvironmentId: originalDraft.loadBalancedEnvironmentId ?? null,
          }));
      return mountedRoutingScope.current === scope &&
        current.input.draftId === draftId &&
        current.input.activeProjectKey === activeProjectKey &&
        current.input.selectedProvider === selectedProvider &&
        current.input.activeProviderInstanceId === activeProviderInstanceId &&
        draftMatches &&
        (!shouldBalance ||
          (current.input.automaticEnvironment &&
            !current.input.composerHasAttachments &&
            current.input.loadBalancingSettings.loadBalancingWeights ===
              loadBalancingSettings.loadBalancingWeights &&
            current.loadBalancingCandidates.join("\n") === loadBalancingCandidates.join("\n") &&
            useComposerDraftStore.getState().getComposerDraft(draftId) === composerDraft))
        ? current
        : null;
    };
    const applyRoutedEnvironment = async (
      environmentId: EnvironmentId | null,
    ): Promise<boolean> => {
      const current = readCurrentRouting();
      if (!current) return false;
      const target = current.input.logicalProjectEnvironments.find(
        (candidate) => candidate.environmentId === environmentId,
      );
      if (!target?.projectId) {
        toastManager.add({
          type: "warning",
          // Owner placement never falls back or pretends the send queued:
          // the draft stays unsent and unchanged for the user to place by hand.
          ...(ownerPlacementPolicy
            ? automaticWorkersSendWarning(m)
            : loadBalancingSendWarning(
                {
                  pending: false,
                  threadContexts: referencedThreadContexts,
                  candidateEnvironmentIds: loadBalancingCandidates,
                  draftEnvironmentId,
                  linkedEnvironments,
                },
                m,
              )),
        });
        return false;
      }
      const projectRef = scopeProjectRef(target.environmentId, target.projectId);
      const moved = changesProject(originalDraft, projectRef);
      const workspace = moved ? await readDestinationWorkspace(originalDraft, projectRef) : {};
      const isWorktree = (workspace.envMode ?? originalDraft.envMode) === "worktree";
      const branch =
        isWorktree && (moved || originalDraft.branch === null)
          ? await readWorktreeBase(projectRef, originalDraft.branch)
          : moved
            ? null
            : originalDraft.branch;
      if (
        !readCurrentRouting()?.input.logicalProjectEnvironments.some(
          (candidate) =>
            candidate.environmentId === environmentId && candidate.projectId === target.projectId,
        )
      )
        return false;
      if (
        ownerPlacementPolicy &&
        workersReservationLedger.bind(draftId, target.environmentId) !== target.environmentId
      )
        return false;
      carryFanoutSelections(originalDraft, target.environmentId);
      // The send must read the target project's composer and provider context after retargeting.
      flushSync(() =>
        setDraftThreadContext(draftId, {
          projectRef,
          environmentSelection: "auto",
          loadBalancedEnvironmentId: target.environmentId,
          ...workspace,
          branch,
        }),
      );
      return true;
    };
    // Owner placement: a pinned host is rechecked at send, never reranked. A
    // retry after acceptance must not silently move or double-start; if the
    // pinned worker is no longer eligible the draft waits unsent, unchanged.
    if (shouldBalance && ownerPlacementPolicy && originalDraft.loadBalancedEnvironmentId) {
      const current = readCurrentRouting();
      if (!current) return Promise.resolve(false);
      const pinnedId = originalDraft.loadBalancedEnvironmentId;
      if (
        originalDraft.environmentId === pinnedId &&
        current.loadBalancingCandidates.includes(pinnedId)
      ) {
        return Promise.resolve(true);
      }
      toastManager.add({ type: "warning", ...automaticWorkersSendWarning(m) });
      return Promise.resolve(false);
    }
    // Owner placement ranks only at the gateway ingress: accept its immutable
    // mapping or wait unsent — never rank locally or fall back to this host.
    if (shouldBalance && ownerPlacementPolicy) {
      return (async () => {
        const mapping = await routeViaWorkersGateway(originalDraft);
        const routed = mapping
          ? logicalProjectEnvironments.find(
              (candidate) => candidate.environmentId === mapping.environmentId,
            )
          : undefined;
        if (!mapping || !routed || routed.projectId !== mapping.projectId) {
          toastManager.add({ type: "warning", ...automaticWorkersSendWarning(m) });
          return false;
        }
        return applyRoutedEnvironment(mapping.environmentId as EnvironmentId);
      })();
    }
    // A first send can beat the branch picker even when the machine is already chosen.
    if (!shouldBalance) {
      const { environmentId, projectId } = originalDraft;
      const cwd = readProject(scopeProjectRef(environmentId, projectId))?.workspaceRoot;
      if (!cwd) return null;
      return readInitialBranchRefs(environmentId, cwd).then((refs): boolean | "changed" => {
        if (!readCurrentRouting()) return "changed";
        const branch = resolveDefaultWorktreeBaseBranch(refs);
        const currentBranch = getDraftSession(draftId)?.branch;
        // A failed or empty lookup cannot contradict a base the user has already picked.
        if (currentBranch != null)
          return branch === null || currentBranch === branch ? true : "changed";
        if (branch !== null) {
          flushSync(() =>
            setDraftThreadContext(draftId, {
              branch,
              environmentSelection: originalDraft.environmentSelection ?? "auto",
            }),
          );
        }
        return true;
      });
    }
    return loadBalancing.refreshSelection(loadBalancingCandidates).then(applyRoutedEnvironment);
  };
  const environmentChangeScope = `${draftId ?? ""}:${activeProjectKey ?? ""}`;
  // The busy state belongs to the request that set it, so an older request settling late
  // (abandoned, or superseded by a newer switch) can never clear a newer one's.
  const [busyEnvironmentChange, setBusyEnvironmentChange] = useState<{
    readonly environmentId: EnvironmentId;
    readonly scope: string;
  } | null>(null);
  const isEnvironmentChanging = busyEnvironmentChange?.scope === environmentChangeScope;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the resolved load-balanced environment into the draft store once the async pick settles
  useEffect(() => {
    if (
      !needsLoadBalancing ||
      loadBalancing.pending ||
      !draftId ||
      isEnvironmentChanging ||
      sendInFlightRef.current
    )
      return;
    const target = logicalProjectEnvironments.find(
      (environment) => environment.environmentId === loadBalancing.environmentId,
    );
    if (!target?.projectId) return;
    const draft = getDraftSession(draftId);
    if (!draft) return;
    const projectRef = scopeProjectRef(target.environmentId, target.projectId);
    const base = worktreeBase(draft);
    carryFanoutSelections(draft, target.environmentId);
    setDraftThreadContext(draftId, {
      projectRef,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: target.environmentId,
      ...(base === null ? {} : { branch: base }),
    });
    if (changesProject(draft, projectRef)) {
      const current = { envMode: draft.envMode, startFromOrigin: draft.startFromOrigin };
      const workspace = readDestinationWorkspace(draft, projectRef);
      trackPendingWorkspaceDefault(
        draftId,
        projectRef,
        current,
        workspace.then((resolved) => ({ ...current, ...resolved })),
      );
      if (base !== null) {
        // The base stays only while the destination keeps the draft a worktree and has the branch.
        void Promise.all([workspace, readWorktreeBaseStable(projectRef, base)]).then(
          ([resolvedWorkspace, resolvedBase]) => {
            const latest = getDraftSession(draftId);
            if (
              latest?.environmentId !== projectRef.environmentId ||
              latest.projectId !== projectRef.projectId ||
              latest.environmentSelection !== "auto" ||
              latest.worktreePath !== null ||
              latest.branch !== base
            )
              return;
            const branch =
              (resolvedWorkspace.envMode ?? draft.envMode) !== "worktree"
                ? null
                : (resolvedBase ?? base);
            if (branch !== base)
              setDraftThreadContext(draftId, { environmentSelection: "auto", branch });
          },
        );
      }
    }
  }, [
    needsLoadBalancing,
    loadBalancing.pending,
    loadBalancing.environmentId,
    isEnvironmentChanging,
    draftId,
    logicalProjectEnvironments,
    sendInFlightRef,
    getDraftSession,
    setDraftThreadContext,
    readWorktreeBaseStable,
  ]);
  // A change in flight belongs to the draft and project it started on.
  const environmentChangeRef = useRef<{
    readonly controller: AbortController;
    readonly environmentId: EnvironmentId;
    readonly scope: string;
  } | null>(null);
  const environmentChangeScopeRef = useRef("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the current change scope into a ref that async environment switches compare against
  useLayoutEffect(() => {
    environmentChangeScopeRef.current = environmentChangeScope;
  });
  // Leaving the scope, or unmounting, abandons a change still in flight.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- abandons an in-flight environment change when the draft or project scope changes or unmounts
  useLayoutEffect(
    () => () => {
      if (environmentChangeRef.current?.scope === environmentChangeScope) {
        environmentChangeRef.current.controller.abort();
        environmentChangeRef.current = null;
      }
    },
    [environmentChangeScope],
  );
  const readPendingEnvironmentChange = () => {
    const pending = environmentChangeRef.current;
    return pending !== null && pending.scope === environmentChangeScopeRef.current ? pending : null;
  };
  const onAutoEnvironment = () => {
    if (envLocked || !draftId || sendInFlightRef.current) return;
    if (composerHasAttachments) {
      toastManager.add({
        type: "warning",
        id: "load-balancing-attachments",
        title: m(msg("Keep attachments on this machine")),
        description: m(
          msg(
            "Remove attachments before choosing automatic routing, then attach them on the selected machine.",
          ),
        ),
      });
      return;
    }
    environmentChangeRef.current?.controller.abort();
    environmentChangeRef.current = null;
    setBusyEnvironmentChange(null);
    // An explicit re-pick is the one deliberate rerank: free the old pin first.
    // Under owner placement the gateway ranks at send, so no local refresh.
    if (ownerPlacementPolicy) workersReservationLedger.release(draftId);
    if (!ownerPlacementPolicy) {
      loadBalancing.refresh(
        logicalProjectEnvironments
          .filter(
            ({ environmentId }) =>
              environmentById.get(environmentId)?.connection.phase === "connected",
          )
          .map(({ environmentId }) => environmentId),
      );
    }
    const draft = getDraftSession(draftId);
    setDraftThreadContext(draftId, {
      environmentSelection: "auto",
      loadBalancedEnvironmentId: null,
      branch: draft ? worktreeBase(draft) : null,
      worktreePath: null,
    });
  };
  const onAutoEnvironmentStable = useStableCallback(onAutoEnvironment);
  const autoEnvironmentLabel = automaticEnvironment
    ? ownerPlacementPolicy
      ? !needsLoadBalancing
        ? gt`Automatic workers`
        : loadBalancing.pending
          ? gt`Checking workers…`
          : loadBalancing.failed
            ? gt`Automatic workers unavailable`
            : gt`Automatic workers`
      : !needsLoadBalancing
        ? gt`Auto balance`
        : loadBalancing.pending
          ? gt`Checking machines…`
          : loadBalancing.failed
            ? gt`Auto balance unavailable`
            : gt`Auto balance`
    : undefined;

  const onEnvironmentChange = (nextEnvironmentId: EnvironmentId) => {
    if (envLocked || !draftId || sendInFlightRef.current) return;
    const originalDraft = getDraftSession(draftId);
    if (!originalDraft || originalDraft.promotedTo) return;
    const target = logicalProjectEnvironments.find(
      (env) => env.environmentId === nextEnvironmentId,
    );
    if (!target) return;
    environmentChangeRef.current?.controller.abort();
    const request = {
      controller: new AbortController(),
      environmentId: target.environmentId,
      scope: environmentChangeScope,
    };
    environmentChangeRef.current = request;
    setBusyEnvironmentChange(null);
    const readSwitchingDraft = () => {
      const currentDraft = getDraftSession(draftId);
      if (
        environmentChangeRef.current !== request ||
        pastedSecretReferenceFiles(getComposerDraft(draftId)?.prompt ?? "").length > 0 ||
        environmentChangeScopeRef.current !== request.scope ||
        sendInFlightRef.current ||
        !currentDraft ||
        currentDraft.promotedTo ||
        currentDraft.environmentId !== originalDraft.environmentId ||
        currentDraft.projectId !== originalDraft.projectId
      )
        return null;
      return currentDraft;
    };
    // `triagePrompt` is the prompt the target machine prepared for a triage draft.
    const retarget = async (
      project: (typeof allProjects)[number],
      triagePrompt?: string,
    ): Promise<void> => {
      const draft = readSwitchingDraft();
      if (!draft) return;
      const projectRef = scopeProjectRef(target.environmentId, project.id);
      // Use the catalog-backed list: an unpaired machine can still have a cached project snapshot.
      const findDestination = (projects: typeof allProjects) =>
        projects.find(
          (candidate) =>
            candidate.environmentId === projectRef.environmentId &&
            candidate.id === projectRef.projectId,
        );
      const workspaceRoot = findDestination(readProjects())?.workspaceRoot;
      const controller = new AbortController();
      const unsubscribe = subscribeProjects((projects) => {
        if (findDestination(projects)?.workspaceRoot !== workspaceRoot) controller.abort();
      });
      const workspaceRead =
        workspaceRoot === undefined
          ? Promise.resolve({})
          : retargetDraftWorkspace(
              draft,
              projectRef,
              AbortSignal.any([request.controller.signal, controller.signal]),
            );
      const base = worktreeBase(draft);
      const [defaultWorkspace, resolvedBase] = await Promise.all([
        workspaceRead.finally(unsubscribe),
        base === null ? null : readWorktreeBase(projectRef, base),
      ]);
      const currentDraft = readSwitchingDraft();
      if (!currentDraft) return;
      const destination = findDestination(readProjects());
      if (!destination) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not switch machine")),
            description: m(msg("This project is no longer available.")),
          }),
        );
        return;
      }
      if (controller.signal.aborted || destination.workspaceRoot !== workspaceRoot) {
        return retarget(destination, triagePrompt);
      }
      const workspace: Partial<Pick<DraftSessionState, "envMode" | "startFromOrigin">> =
        currentDraft.workspaceExplicit || currentDraft.worktreePath !== null
          ? {}
          : defaultWorkspace;
      if (triagePrompt !== undefined) {
        // Read now, so text typed while the machine prepared the session is kept.
        const prompt = getComposerDraft(draftId)?.prompt ?? "";
        const nextPrompt = replaceTriagePlaybookLink(prompt, triagePrompt);
        if (nextPrompt !== prompt) setPrompt(draftId, nextPrompt);
      }
      const moved = changesProject(currentDraft, projectRef);
      const keptBase =
        moved &&
        resolvedBase !== null &&
        (workspace.envMode ?? currentDraft.envMode) === "worktree" &&
        worktreeBase(currentDraft) === base
          ? { branch: resolvedBase }
          : {};
      carryFanoutSelections(currentDraft, target.environmentId);
      if (activeProjectIsScratch) {
        setLogicalProjectDraftThreadId(
          deriveLogicalProjectKeyFromSettings(destination, projectGroupingSettings),
          projectRef,
          draftId,
          {
            environmentSelection: "manual",
            loadBalancedEnvironmentId: null,
            ...workspace,
            ...keptBase,
          },
        );
      } else {
        setDraftThreadContext(draftId, {
          projectRef,
          environmentSelection: "manual",
          loadBalancedEnvironmentId: null,
          ...workspace,
          ...keptBase,
        });
      }
      if (ownerPlacementPolicy) workersReservationLedger.release(draftId);
      if (moved) seedDraftModelSelection(draftId, projectRef);
    };
    const finish = () => {
      if (environmentChangeRef.current === request) environmentChangeRef.current = null;
      setBusyEnvironmentChange((busy) => (busy === request ? null : busy));
    };
    const knownProject = allProjects.find(
      (project) =>
        project.environmentId === target.environmentId && project.id === target.projectId,
    );
    // The playbook and context files exist only on the machine that prepared them.
    const followsTriage = isTriagePrompt(getComposerDraft(draftId)?.prompt ?? "");
    if (target.projectId !== null && !knownProject) {
      finish();
      return;
    }
    const prepareTriagePrompt = async () => {
      const prepared = await prepareTriage({
        environmentId: target.environmentId,
        input: { client: currentClientMetadata() },
      });
      if (prepared._tag === "Success") return prepared.value.prompt;
      if (!isAtomCommandInterrupted(prepared)) {
        const error = squashAtomCommandFailure(prepared);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not switch machine")),
            description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
          }),
        );
      }
      return null;
    };
    const switchMachine = async () => {
      const triagePrompt = followsTriage ? await prepareTriagePrompt() : undefined;
      if (triagePrompt === null) return;
      const project =
        knownProject ??
        (await openScratchProject(target.environmentId, m(msg("Could not switch machine"))));
      if (project) await retarget(project, triagePrompt);
    };
    setBusyEnvironmentChange(request);
    void switchMachine().finally(finish);
  };
  const onEnvironmentChangeStable = useStableCallback(onEnvironmentChange);

  return {
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    onAutoEnvironmentStable,
    autoEnvironmentLabel,
    isEnvironmentChanging,
    readPendingEnvironmentChange,
    onEnvironmentChangeStable,
  };
}
