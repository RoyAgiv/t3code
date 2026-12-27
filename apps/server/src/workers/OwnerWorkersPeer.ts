import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { OrchestrationV2RpcSchemas } from "@t3tools/contracts/orchestrationV2";
import { CloudLink } from "../cloud/CloudLink.ts";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { createCloudLinkWorkersIdentityVerifier } from "./CloudLinkWorkersGateway.ts";
import {
  createOwnerWorkersServiceProofIssuer,
  type OwnerWorkersServiceSigningTrust,
} from "./OwnerWorkersServiceProof.ts";
import {
  WorkersGatewayService,
  type WorkersIdentityVerifier,
  type WorkersGatewayDeps,
} from "./WorkersGatewayService.ts";

type Operation = Parameters<ReturnType<typeof createOwnerWorkersServiceProofIssuer>>[1];
interface PeerBinding {
  readonly peerId: string;
  readonly owner: string;
  readonly device: string;
  readonly issuerEpoch: string;
  readonly custodyEpoch: string;
  readonly keyId: string;
  readonly generation: string;
}

/** Private mutually authenticated channel. Exchange must enforce the pin on
 * the actual stream before writing and when reading, including reconnects. */
export interface OwnerWorkersChannel extends Pick<
  WorkersGatewayDeps,
  "mappings" | "issuedBindingVerifier"
> {
  readonly binding: PeerBinding;
  current(): Promise<PeerBinding | null>;
  readSigningTrust(): Promise<OwnerWorkersServiceSigningTrust | null>;
  exchange(
    pin: PeerBinding,
    envelope: { Operation: Operation; Proof: string; Request_Bytes: Uint8Array },
  ): Promise<unknown>;
}

export class WorkersPeerProvisioning extends Context.Service<
  WorkersPeerProvisioning,
  {
    forSession(session: AuthenticatedSession): OwnerWorkersChannel | null;
  }
>()("t3/workers/OwnerWorkersPeer/WorkersPeerProvisioning") {}

const decodeDraft = Schema.decodeUnknownSync(OrchestrationV2RpcSchemas.ownerDraftRead.output);
const matches = (a: PeerBinding, b: PeerBinding | null) =>
  b !== null &&
  a.peerId === b.peerId &&
  a.owner === b.owner &&
  a.device === b.device &&
  a.issuerEpoch === b.issuerEpoch &&
  a.custodyEpoch === b.custodyEpoch &&
  a.keyId === b.keyId &&
  a.generation === b.generation;
const hex = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const epoch = (s: string) => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(s);

export function createSessionWorkersGateway(
  session: AuthenticatedSession,
  identity: WorkersIdentityVerifier,
  channel: OwnerWorkersChannel,
) {
  const pin = Object.freeze({ ...channel.binding });
  const sessionId = session.sessionId;
  if (
    !hex(pin.peerId) ||
    !hex(pin.keyId) ||
    !epoch(pin.generation) ||
    !epoch(pin.issuerEpoch) ||
    !epoch(pin.custodyEpoch) ||
    !/^t3-cloud-owner-v1:[a-f0-9]{64}$/.test(pin.owner) ||
    !pin.device ||
    session.proofKeyThumbprint !== pin.device
  )
    return undefined;
  const active = () =>
    session.sessionId === sessionId &&
    session.proofKeyThumbprint === pin.device &&
    session.subject === "cloud-connect" &&
    session.method === "dpop-access-token";
  // A new authenticated generation needs a new session. A stale channel
  // must stay unusable even if a subsequent read replays its old pin.
  let invalidated = false;
  const verifier: WorkersIdentityVerifier = {
    async verify(caller) {
      if (caller !== session || invalidated) return null;
      try {
        if (
          active() &&
          matches(pin, await channel.current()) &&
          (await identity.verify(caller)) === pin.owner &&
          matches(pin, await channel.current()) &&
          active() &&
          !invalidated
        )
          return pin.owner;
      } catch {
        invalidated = true;
        return null;
      }
      invalidated = true;
      return null;
    },
  };
  const issue = createOwnerWorkersServiceProofIssuer({
    identityVerifier: verifier,
    readSigningTrust: () => channel.readSigningTrust(),
  });
  async function request<T extends { readonly operation: Operation }>(input: T) {
    const bytes = Buffer.from(JSON.stringify(input));
    const proof = await issue(session, input.operation, bytes);
    if (!proof) return null;
    // Correlate with the proof just minted locally. The authenticated reply
    // never supplies the expected account, device, epochs, nonce or digest.
    const claim = JSON.parse(Buffer.from(proof.split(".")[0]!, "base64url").toString("utf8")) as {
      keyId: string;
      ownerScope: string;
      deviceProof: string;
      issuerEpoch: string;
      custodyEpoch: string;
      nonce: string;
      requestHash: string;
      expiresAt: number;
    };
    if (
      claim.ownerScope !== pin.owner ||
      claim.deviceProof !== pin.device ||
      claim.keyId !== pin.keyId ||
      claim.issuerEpoch !== pin.issuerEpoch ||
      claim.custodyEpoch !== pin.custodyEpoch ||
      !active()
    )
      return null;
    const reply = structuredClone(
      await channel.exchange(pin, {
        Operation: input.operation,
        Proof: proof,
        Request_Bytes: bytes,
      }),
    ) as Record<string, unknown> | null;
    if (
      !reply ||
      reply.owner !== pin.owner ||
      reply.device !== pin.device ||
      reply.keyId !== pin.keyId ||
      reply.issuerEpoch !== pin.issuerEpoch ||
      reply.custodyEpoch !== pin.custodyEpoch ||
      reply.nonce !== claim.nonce ||
      reply.requestHash !== claim.requestHash ||
      reply.operation !== input.operation ||
      (await verifier.verify(session)) !== pin.owner ||
      Effect.runSync(Clock.currentTimeMillis) >= claim.expiresAt * 1000
    )
      return null;
    return reply.answer;
  }

  return new WorkersGatewayService({
    verifier,
    mappings: channel.mappings,
    issuedBindingVerifier: {
      async verify(intent, witness) {
        const reserved = structuredClone(
          await channel.issuedBindingVerifier.verify(intent, witness),
        );
        if (
          !reserved ||
          reserved.custodyEpoch !== pin.custodyEpoch ||
          reserved.binding.issuerEpoch !== pin.issuerEpoch ||
          (await verifier.verify(session)) !== pin.owner
        )
          return null;
        return reserved;
      },
    },
    journal: async (input) => decodeDraft(await request(input)),
    transport: {
      create: (body, key) =>
        key.ownerAccountId === pin.owner
          ? request({ operation: "createWorkers", body } as const)
          : Promise.resolve(null),
      receipt: (key) =>
        key.ownerAccountId === pin.owner
          ? request({ operation: "workerReceipt", commandId: key.commandId } as const)
          : Promise.resolve(null),
    },
  });
}

export const resolveOwnerPeerFactory = Effect.fn("WorkersPeerProvisioning.resolve")(function* () {
  const provision = yield* Effect.serviceOption(WorkersPeerProvisioning);
  if (Option.isNone(provision)) return undefined;
  const cloud = yield* Effect.serviceOption(CloudLink);
  return (session: AuthenticatedSession) => {
    if (Option.isNone(cloud)) return undefined;
    try {
      const channel = provision.value.forSession(session);
      if (!channel) return undefined;
      return createSessionWorkersGateway(
        session,
        createCloudLinkWorkersIdentityVerifier(cloud.value, Effect.runPromise),
        channel,
      );
    } catch {
      return undefined;
    }
  };
});
