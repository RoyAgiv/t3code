import type * as Effect from "effect/Effect";
import type { CloudLink } from "../cloud/CloudLink.ts";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import {
  WorkersGatewayService,
  type WorkersGatewayDeps,
  type WorkersIdentityVerifier,
} from "./WorkersGatewayService.ts";

type CurrentCloudOwner = Pick<CloudLink["Service"], "resolveConnectOwnerScope">;
type RunIdentityEffect = (effect: Effect.Effect<string | null>) => Promise<string | null>;

/**
 * Server-private identity observation only. The real CloudLink resolver
 * rereads active DPoP session, trusted device, linked account and current
 * local epoch under existing locks. Never substitute a session subject,
 * session id, device key, caller-supplied account, or cached verification.
 */
export function createCloudLinkWorkersIdentityVerifier(
  cloudLink: CurrentCloudOwner,
  runIdentityEffect: RunIdentityEffect,
): WorkersIdentityVerifier {
  return {
    async verify(session: AuthenticatedSession): Promise<string | null> {
      if (
        session.subject !== "cloud-connect" ||
        session.method !== "dpop-access-token" ||
        !session.proofKeyThumbprint ||
        !/^[A-Za-z0-9_-]{43}$/.test(session.proofKeyThumbprint) ||
        !cloudLink.resolveConnectOwnerScope
      )
        return null;
      try {
        const owner = await runIdentityEffect(cloudLink.resolveConnectOwnerScope(session));
        return typeof owner === "string" && /^t3-cloud-owner-v1:[a-f0-9]{64}$/.test(owner)
          ? owner
          : null;
      } catch {
        return null;
      }
    },
  };
}

/**
 * Only a trusted server composition may supply these dependencies, after
 * independently establishing service-authenticated transport, issuer binding
 * verification, canonical custody and enrolled mapping authority. The current
 * server supplies none. No default transport, grant, or binding verifier.
 */
export function createCloudLinkWorkersGateway(
  cloudLink: CurrentCloudOwner,
  runIdentityEffect: RunIdentityEffect,
  provisioned?: Omit<WorkersGatewayDeps, "verifier">,
): WorkersGatewayService | undefined {
  if (
    !cloudLink.resolveConnectOwnerScope ||
    !provisioned ||
    typeof provisioned.transport?.create !== "function" ||
    typeof provisioned.transport?.receipt !== "function" ||
    typeof provisioned.issuedBindingVerifier?.verify !== "function" ||
    typeof provisioned.mappings?.candidatesFor !== "function"
  )
    return undefined;
  return new WorkersGatewayService({
    ...provisioned,
    verifier: createCloudLinkWorkersIdentityVerifier(cloudLink, runIdentityEffect),
  });
}
