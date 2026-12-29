import { workspaceAreaProps } from "../lib/workspaceFocus";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { parseScopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  LAST_USED_PROJECT_STORAGE_KEY,
  lastUsedProjectKeySchema,
} from "../hooks/useHandleNewThread";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { workspaceRecoveryAtom } from "../state/shell";
import { T, useGT } from "gt-react";
import { MessageSquareDashedIcon, PlusIcon } from "lucide-react";

import { openCommandPalette } from "../commandPaletteBus";
import { isElectron } from "../env";
import { useScratchProject } from "../hooks/useScratchProject";
import { usePrimaryEnvironmentId } from "../state/environments";
import { Button } from "./ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

export function useWorkspaceRecovery() {
  const recovery = useAtomValue(workspaceRecoveryAtom);
  const [lastProject] = useLocalStorage(
    LAST_USED_PROJECT_STORAGE_KEY,
    null,
    lastUsedProjectKeySchema,
  );
  // This hint survives a relaunch. It can disprove first use, never select a server or restore data.
  const state = recovery ?? (lastProject && parseScopedProjectKey(lastProject) ? "previous" : null);
  const gt = useGT();
  if (state === null) return null;
  const title =
    state === "previous"
      ? gt`No projects found`
      : state === "loading"
        ? gt`Loading environments`
        : state === "disconnected"
          ? gt`No environments connected`
          : gt`Environment unavailable`;
  return { state, title };
}

export function NoProjectsHero() {
  const recovery = useWorkspaceRecovery();
  const gt = useGT();
  const contentArea = workspaceAreaProps("home", 1, gt`Home`);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { scratchEnvironmentId, startScratchThread } = useScratchProject();
  const scratchTargetEnvironmentId = scratchEnvironmentId(primaryEnvironmentId);

  return (
    <SidebarInset
      {...contentArea}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        {/* The desktop window only moves where CSS opts in, so keep a titlebar strip. */}
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <Empty size="hero" className="flex-1">
          <div className="w-full max-w-lg px-8 py-12">
            {recovery ? (
              <EmptyHeader role="status" className="max-w-none">
                <EmptyTitle>{recovery.title}</EmptyTitle>
                <EmptyDescription>
                  {recovery.state === "previous"
                    ? gt`The connected environment did not report any projects.`
                    : recovery.state === "loading"
                      ? gt`Checking saved environments on this device.`
                      : gt`T3 Code could not confirm this workspace.`}
                </EmptyDescription>
                <div className="mt-6 flex justify-center gap-2">
                  {recovery.state === "catalog-error" ? (
                    <Button size="sm" onClick={() => window.location.reload()}>
                      <T>Reload app</T>
                    </Button>
                  ) : (
                    <Button size="sm" render={<Link to="/settings/connections" />}>
                      <T>Open Environments</T>
                    </Button>
                  )}
                  {recovery.state === "previous" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => openCommandPalette({ open: "add-project" })}
                    >
                      <T>Add project</T>
                    </Button>
                  ) : null}
                </div>
              </EmptyHeader>
            ) : (
              <EmptyHeader className="max-w-none">
                <EmptyTitle>
                  <T>What should we work on?</T>
                </EmptyTitle>
                <EmptyDescription>
                  {scratchTargetEnvironmentId === null
                    ? gt`Add a project to start your first thread.`
                    : gt`Add a project, or start without one.`}
                </EmptyDescription>
                <div className="mt-6 flex justify-center gap-2">
                  <Button size="sm" onClick={() => openCommandPalette({ open: "add-project" })}>
                    <PlusIcon className="size-4" />
                    <T>Add project</T>
                  </Button>
                  {scratchTargetEnvironmentId === null ? null : (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void startScratchThread(scratchTargetEnvironmentId)}
                    >
                      <MessageSquareDashedIcon className="size-4" />
                      <T>Start without a project</T>
                    </Button>
                  )}
                </div>
              </EmptyHeader>
            )}
          </div>
        </Empty>
      </div>
    </SidebarInset>
  );
}
