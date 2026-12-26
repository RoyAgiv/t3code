import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { describe, expect, vi } from "vite-plus/test";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import {
  WorkersGatewayProvisioning,
  resolveProvisionedWorkersGateway,
  resolveProvisionedWorkersGatewayFrom,
} from "./WorkersGatewayProvisioning.ts";
import {
  type WorkersAuthorityKey,
  type WorkersGatewayDeps,
  WorkersUnauthorizedError,
} from "./WorkersGatewayService.ts";

function fixture() {
  const owner = "t3-cloud-owner-v1:" + "a".repeat(64);
  let active = true;
  const session: AuthenticatedSession = {
    sessionId: AuthSessionId.make("synthetic-session"),
    subject: "cloud-connect",
    method: "dpop-access-token",
    scopes: ["orchestration:read", "orchestration:operate"],
    proofKeyThumbprint: "A".repeat(43),
  };
  // This fixture deliberately supplies no actual relay or authority.
  const resolveConnectOwnerScope = vi.fn((request: AuthenticatedSession) =>
    Effect.sync(() => (active && request === session ? owner : null)),
  );
  // The production composition reads only this identity observer. Full
  // CloudLink signed mint, active DPoP session, revoke and epoch are covered
  // separately with its actual layer; no unrelated service stubs are needed.
  const identitySource = { resolveConnectOwnerScope };
  const readIdentitySource = vi.fn(() => identitySource);
  const receipt = vi.fn(async (key: WorkersAuthorityKey) => ({
    ...key,
    state: "verified_absent",
    historyVerified: true,
  }));
  const create = vi.fn(async () => null);
  const provisioned: Omit<WorkersGatewayDeps, "verifier"> = {
    transport: { create, receipt },
    issuedBindingVerifier: { verify: async () => null },
    mappings: { candidatesFor: async () => null },
  };
  return {
    session,
    readIdentitySource,
    provisioned,
    create,
    receipt,
    resolveConnectOwnerScope,
    revoke: () => {
      active = false;
    },
  };
}

describe("server Workers provisioning seam", () => {
  it.effect(
    "keeps ordinary server startup unprovisioned and does not invoke identity or transport",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        expect(yield* resolveProvisionedWorkersGateway()).toBeUndefined();
        expect(
          yield* resolveProvisionedWorkersGatewayFrom(Effect.sync(f.readIdentitySource)),
        ).toBeUndefined();
        expect(
          yield* resolveProvisionedWorkersGateway().pipe(
            Effect.provideService(WorkersGatewayProvisioning, f.provisioned),
          ),
        ).toBeUndefined();
        expect(f.readIdentitySource).not.toHaveBeenCalled();
        expect(f.resolveConnectOwnerScope).not.toHaveBeenCalled();
        expect(f.receipt).not.toHaveBeenCalled();
        expect(f.create).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "resolves a deliberately supplied synthetic service and checks its actual current session for each receipt",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        const gateway = yield* resolveProvisionedWorkersGatewayFrom(
          Effect.sync(f.readIdentitySource),
        ).pipe(Effect.provideService(WorkersGatewayProvisioning, f.provisioned));
        expect(gateway).toBeDefined();
        expect(f.readIdentitySource).toHaveBeenCalledTimes(1);
        const input = {
          commandId: "workers-fixture",
          logicalProjectId: "fixture-project",
          repoIdentity: "fixture-repo",
          title: "Fixture",
          message: "No actual provider",
        };
        yield* Effect.promise(async () => {
          await expect(gateway!.workerReceipt(f.session, input)).resolves.toEqual({
            status: "unavailable",
            commandId: input.commandId,
            reason: "not_started",
          });
        });
        expect(f.resolveConnectOwnerScope).toHaveBeenCalledTimes(2);
        expect(f.receipt).toHaveBeenCalledTimes(1);
        f.revoke();
        yield* Effect.promise(async () => {
          await expect(gateway!.workerReceipt(f.session, input)).rejects.toBeInstanceOf(
            WorkersUnauthorizedError,
          );
        });
        expect(f.receipt).toHaveBeenCalledTimes(1);
        expect(f.create).not.toHaveBeenCalled();
      }),
  );
});
