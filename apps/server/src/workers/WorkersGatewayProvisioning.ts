import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { CloudLink } from "../cloud/CloudLink.ts";
import { createCloudLinkWorkersGateway } from "./CloudLinkWorkersGateway.ts";
import type { WorkersGatewayDeps } from "./WorkersGatewayService.ts";

/**
 * Explicitly supplied by a separately authenticated, owner-authorized
 * server composition. No default layer or config loader exists. This tag
 * is not a grant, issuer or attestation and must never be populated from
 * remote client input or a generic environment connection.
 */
export class WorkersGatewayProvisioning extends Context.Service<
  WorkersGatewayProvisioning,
  Omit<WorkersGatewayDeps, "verifier">
>()("t3/workers/WorkersGatewayProvisioning") {}

type CurrentIdentitySource = Pick<CloudLink["Service"], "resolveConnectOwnerScope">;

/**
 * Narrow server-only composition seam. The normal caller below supplies only
 * the actual CloudLink context service, never a client-provided identity.
 */
export const resolveProvisionedWorkersGatewayFrom = Effect.fn(
  "WorkersGatewayProvisioning.resolveFrom",
)(function* (readIdentitySource: Effect.Effect<CurrentIdentitySource | undefined>) {
  const provisioned = yield* Effect.serviceOption(WorkersGatewayProvisioning);
  if (Option.isNone(provisioned)) return undefined;
  const cloudLink = yield* readIdentitySource;
  if (cloudLink === undefined) return undefined;
  // CloudLink's captured resolver has no remaining Effect dependencies.
  // Bridge only that identity observation into the existing Promise service.
  return createCloudLinkWorkersGateway(cloudLink, Effect.runPromise, provisioned.value);
});

/** The normal server has no provisioned service: Workers RPCs stay inert. */
export const resolveProvisionedWorkersGateway = Effect.fn("WorkersGatewayProvisioning.resolve")(
  function* () {
    return yield* resolveProvisionedWorkersGatewayFrom(
      Effect.serviceOption(CloudLink).pipe(Effect.map(Option.getOrUndefined)),
    );
  },
);
