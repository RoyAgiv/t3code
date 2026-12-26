// oxlint-disable-next-line effecttsgo/node-builtin-import -- This pure synchronous domain separator handles no keys or credentials.
import * as NodeCrypto from "node:crypto";
import { assert, it } from "@effect/vitest";
import {
  createVerifiedMintOwnerProvenance,
  resolveCurrentCloudOwnerScope,
} from "./CloudConnectOwnerProvenance.ts";

const jkt = () => {
  const jwk = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({
    format: "jwk",
  });
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
    .digest("base64url");
};
const firstKey = jkt(),
  secondKey = jkt();
const issuer = "https://synthetic-relay.test",
  subject = "synthetic-account-A";
const epoch = "11111111-1111-4111-8111-111111111111";
const freshEpoch = "22222222-2222-4222-8222-222222222222";
const mint = {
  issuer,
  subject,
  environmentId: "synthetic-env-A",
  proofKeyThumbprint: firstKey,
  linkEpoch: epoch,
};
const link = {
  issuer,
  cloudUserId: subject,
  environmentId: mint.environmentId,
  linkEpoch: epoch,
  revoked: false,
};
const proof = createVerifiedMintOwnerProvenance(mint)!;
const owner = resolveCurrentCloudOwnerScope(proof, link, firstKey)!;

it("derives an exact same-account digest without persisting raw subject", () => {
  assert.equal(
    owner,
    "t3-cloud-owner-v1:" +
      NodeCrypto.createHash("sha256")
        .update(JSON.stringify(["t3-cloud-owner/v1", issuer, subject]))
        .digest("hex"),
  );
  assert.notInclude(proof, subject);
});
it("same account across device keys, environments and link epochs has one scope, but proofs are bound", () => {
  const p = createVerifiedMintOwnerProvenance({
    ...mint,
    proofKeyThumbprint: secondKey,
    environmentId: "synthetic-env-B",
    linkEpoch: freshEpoch,
  });
  assert.equal(
    resolveCurrentCloudOwnerScope(
      p,
      { ...link, environmentId: "synthetic-env-B", linkEpoch: freshEpoch },
      secondKey,
    ),
    owner,
  );
  assert.equal(resolveCurrentCloudOwnerScope(p, link, firstKey), null);
});
it("different account and issuer never share scope", () => {
  for (const [i, u] of [
    [issuer, "synthetic-account-B"],
    ["https://other-relay.test", subject],
  ]) {
    const p = createVerifiedMintOwnerProvenance({ ...mint, issuer: i!, subject: u! });
    assert.notEqual(
      resolveCurrentCloudOwnerScope(p, { ...link, issuer: i!, cloudUserId: u! }, firstKey),
      owner,
    );
    assert.equal(resolveCurrentCloudOwnerScope(p, link, firstKey), null);
  }
});
it("wrong key, wrong environment, revoked link and same-account relink deny", () => {
  assert.equal(resolveCurrentCloudOwnerScope(proof, link, secondKey), null);
  for (const v of [
    { ...link, environmentId: "wrong-env" },
    { ...link, revoked: true },
    { ...link, linkEpoch: freshEpoch },
    { ...link, cloudUserId: "wrong-account" },
  ]) {
    assert.equal(resolveCurrentCloudOwnerScope(proof, v, firstKey), null);
  }
});
it("legacy, corrupt and unauthenticated provenance fail closed", () => {
  for (const bad of [
    null,
    "",
    "{}",
    proof + " ",
    JSON.stringify({ ...JSON.parse(proof), unexpected: true }),
    JSON.stringify({ ...JSON.parse(proof), ownerScope: "t3-cloud-owner-v1:" + "0".repeat(64) }),
  ]) {
    assert.equal(resolveCurrentCloudOwnerScope(bad, link, firstKey), null);
  }
});
it("invalid verified-mint metadata cannot produce a custody record", () => {
  for (const invalid of [
    { ...mint, issuer: "http://invalid.test" },
    { ...mint, subject: "" },
    { ...mint, proofKeyThumbprint: "not-a-jkt" },
    { ...mint, linkEpoch: "legacy" },
  ]) {
    assert.equal(createVerifiedMintOwnerProvenance(invalid), null);
  }
});
