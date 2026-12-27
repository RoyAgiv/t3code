// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synthetic ephemeral Ed25519 proof fixture.
import * as NodeCrypto from "node:crypto";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { createCloudLinkWorkersIdentityVerifier } from "./CloudLinkWorkersGateway.ts";
import {
  createSessionWorkersGateway,
  WorkersPeerProvisioning,
  resolveOwnerPeerFactory,
} from "./OwnerWorkersPeer.ts";
import { createOwnerWorkersServiceProofIssuer } from "./OwnerWorkersServiceProof.ts";

const now = 1_800_000_000_000;
const owner = "t3-cloud-owner-v1:" + "a".repeat(64);
const proofKeyThumbprint = Buffer.alloc(32, 4).toString("base64url");
const session: AuthenticatedSession = {
  sessionId: AuthSessionId.make("fixture-session"),
  subject: "cloud-connect",
  method: "dpop-access-token",
  scopes: ["orchestration:read", "orchestration:operate"],
  proofKeyThumbprint,
};
const bytes = Buffer.from('{"draftId":"fixture"}');

function fixture() {
  const keys = NodeCrypto.generateKeyPairSync("ed25519");
  const trust = {
    issuer: "https://fixture.invalid/",
    issuerEpoch: "issuer-1",
    custodyEpoch: "custody-1",
    privateKey: keys.privateKey,
    revoked: false as const,
  };
  let reads = 0;
  const identityVerifier = createCloudLinkWorkersIdentityVerifier(
    {
      resolveConnectOwnerScope: () => {
        reads++;
        return Effect.succeed(owner);
      },
    },
    Effect.runPromise,
  );
  const issue = createOwnerWorkersServiceProofIssuer({
    identityVerifier,
    readSigningTrust: async () => trust,
    now: () => now,
  });
  return { issue, keys, trust, identityVerifier, reads: () => reads };
}

describe("dedicated owner Workers service proof issuer", () => {
  it("binds real private verifier scope and exact request bytes to a dedicated short proof", async () => {
    const f = fixture();
    const proof = await f.issue(session, "createWorkers", bytes);
    expect(proof).not.toBeNull();
    if (!proof) throw new Error("fixture proof missing");
    const [payload, signature] = proof.split(".");
    if (!payload || !signature) throw new Error("fixture proof invalid");
    const claim = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    expect(claim).toMatchObject({
      version: 1,
      issuer: f.trust.issuer,
      audience: "urn:macs-connect:t3-owner-journal:v1",
      issuerEpoch: f.trust.issuerEpoch,
      custodyEpoch: f.trust.custodyEpoch,
      ownerScope: owner,
      deviceProof: proofKeyThumbprint,
      operation: "createWorkers",
      requestHash: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
      issuedAt: now / 1000,
      expiresAt: now / 1000 + 30,
    });
    expect(
      NodeCrypto.verify(
        null,
        Buffer.from("macs-connect-t3-owner-service/v1\0" + payload),
        f.keys.publicKey,
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
    expect(f.reads()).toBe(2);
    expect(await f.issue(session, "createWorkers", bytes)).not.toBe(proof);
  });

  it("denies missing provisioning, wrong session scope and revoked owner", async () => {
    const f = fixture();
    expect(
      await createOwnerWorkersServiceProofIssuer()(session, "createWorkers", bytes),
    ).toBeNull();
    expect(
      await f.issue({ ...session, scopes: ["orchestration:read"] }, "createWorkers", bytes),
    ).toBeNull();
    expect(await f.issue({ ...session, subject: "other" }, "createWorkers", bytes)).toBeNull();
    const denied = createOwnerWorkersServiceProofIssuer({
      identityVerifier: { verify: async () => null },
      readSigningTrust: async () => f.trust,
    });
    expect(await denied(session, "createWorkers", bytes)).toBeNull();
  });

  it("denies a device or link revoked during the final signing trust observation", async () => {
    const f = fixture();
    let trustReads = 0;
    let revoked = false;
    const issue = createOwnerWorkersServiceProofIssuer({
      identityVerifier: { verify: async () => (revoked ? null : owner) },
      readSigningTrust: async () => {
        trustReads++;
        if (trustReads === 2) revoked = true;
        return f.trust;
      },
      now: () => now,
    });
    expect(await issue(session, "createWorkers", bytes)).toBeNull();
    expect(trustReads).toBe(2);
  });

  it("denies identity, signing epoch or body drift after mint attempt", async () => {
    const f = fixture();
    for (const failure of ["owner", "epoch", "body"]) {
      let reads = 0;
      let trustReads = 0;
      const mutable = Buffer.from(bytes);
      const issue = createOwnerWorkersServiceProofIssuer({
        identityVerifier: {
          verify: async () => {
            reads++;
            if (failure === "body" && reads === 2) mutable[0] = 0;
            return failure === "owner" && reads === 2 ? null : owner;
          },
        },
        readSigningTrust: async () => {
          trustReads++;
          return failure === "epoch" && trustReads === 2
            ? { ...f.trust, custodyEpoch: "rotated" }
            : f.trust;
        },
        now: () => now,
      });
      expect(await issue(session, "createWorkers", mutable)).toBeNull();
    }
  });
});

it("binds the peer to a single owner session and rejects swapped or reappearing channel generations", async () => {
  const f = fixture();
  const binding = {
    peerId: "f".repeat(64),
    owner,
    device: proofKeyThumbprint,
    issuerEpoch: f.trust.issuerEpoch,
    custodyEpoch: f.trust.custodyEpoch,
    keyId: NodeCrypto.createHash("sha256")
      .update(f.keys.publicKey.export({ type: "spki", format: "der" }))
      .digest("hex"),
    generation: "g1",
  };
  let calls = 0;
  const server = createSessionWorkersGateway(session, f.identityVerifier, {
    binding,
    current: async () => binding,
    readSigningTrust: async () => f.trust,
    mappings: { candidatesFor: async () => null },
    issuedBindingVerifier: { verify: async () => null },
    exchange: async (pin, { Proof, Operation }) => {
      calls++;
      const proof = JSON.parse(Buffer.from(Proof.split(".")[0]!, "base64url").toString("utf8"));
      return {
        ...pin,
        operation: Operation,
        requestHash: proof.requestHash,
        nonce: calls === 1 ? proof.nonce : "stale",
        answer: { operation: "read", draftId: "new", state: "verified_absent" },
      };
    },
  });
  const input = { operation: "read" as const, draftId: "new" };
  await expect(server!.ownerDraft({ ...session }, input)).rejects.toThrow();
  expect(await server!.ownerDraft(session, input)).toMatchObject({ state: "verified_absent" });
  expect(await server!.ownerDraft(session, input)).toBeNull();
  binding.generation = "g2";
  await expect(server!.ownerDraft(session, input)).rejects.toThrow();
  binding.generation = "g1";
  await expect(server!.ownerDraft(session, input)).rejects.toThrow();
  expect(calls).toBe(2);
});
it.effect("does not construct an owner peer without an authenticated CloudLink", () =>
  Effect.gen(function* () {
    const factory = yield* resolveOwnerPeerFactory().pipe(
      Effect.provideService(WorkersPeerProvisioning, { forSession: () => null }),
    );
    expect(factory?.(session)).toBeUndefined();
  }),
);
