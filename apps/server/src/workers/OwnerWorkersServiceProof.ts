// Dedicated source-only issuer for the future canonical owner journal.
// No runtime registration, key provisioning, or credential reuse.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Ed25519 service proof and exact request-byte digest.
import * as NodeCrypto from "node:crypto";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import type { WorkersIdentityVerifier } from "./WorkersGatewayService.ts";

const AUDIENCE = "urn:macs-connect:t3-owner-journal:v1";
const DOMAIN = "macs-connect-t3-owner-service/v1\0";
const READ_OPERATIONS = new Set(["read", "resolveProject", "workerReceipt"]);
const WRITE_OPERATIONS = new Set(["rememberWorkers", "reserveExplicitLocal", "createWorkers"]);
const epoch = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(value);
const scope = (value: unknown): value is string =>
  typeof value === "string" && /^t3-cloud-owner-v1:[a-f0-9]{64}$/.test(value);
const device = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[A-Za-z0-9_-]{43}$/.test(value) &&
  Buffer.from(value, "base64url").toString("base64url") === value;
const issuer = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 300) return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.href === value &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash
    );
  } catch {
    return false;
  }
};
const hash = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

export interface OwnerWorkersServiceSigningTrust {
  readonly issuer: string;
  readonly issuerEpoch: string;
  readonly custodyEpoch: string;
  readonly privateKey: NodeCrypto.KeyObject;
  readonly revoked: false;
}
function validTrust(
  value: OwnerWorkersServiceSigningTrust | null,
): value is OwnerWorkersServiceSigningTrust {
  return Boolean(
    value &&
    issuer(value.issuer) &&
    epoch(value.issuerEpoch) &&
    epoch(value.custodyEpoch) &&
    value.privateKey instanceof NodeCrypto.KeyObject &&
    value.privateKey.type === "private" &&
    value.privateKey.asymmetricKeyType === "ed25519" &&
    value.revoked === false,
  );
}
const keyId = (key: NodeCrypto.KeyObject): string =>
  hash(NodeCrypto.createPublicKey(key).export({ type: "spki", format: "der" }));
type Operation =
  | "read"
  | "rememberWorkers"
  | "reserveExplicitLocal"
  | "resolveProject"
  | "createWorkers"
  | "workerReceipt";

/**
 * Use ONLY the current CloudLink verifier from
 * createCloudLinkWorkersIdentityVerifier, which rechecks the authenticated
 * DPoP session and pinned issuer/link/device epoch. Neither ownerScope nor
 * signer trust may be supplied by the calling request. Private signing trust
 * is a separately approved dedicated recipient key pair and custody epoch;
 * never use the relay, environment, upstream MCP or local HMAC credentials.
 * No configured provider means no proof. Signing is identity evidence, not
 * an owner grant or proof of complete canonical history.
 */
export function createOwnerWorkersServiceProofIssuer(
  options: {
    readonly identityVerifier?: WorkersIdentityVerifier;
    readonly readSigningTrust?: () => Promise<OwnerWorkersServiceSigningTrust | null>;
    readonly now?: () => number;
  } = {},
) {
  const currentTime = options.now ?? Date.now;
  return async (
    session: AuthenticatedSession,
    operation: Operation,
    requestBytes: Uint8Array,
  ): Promise<string | null> => {
    try {
      const required = READ_OPERATIONS.has(operation)
        ? "orchestration:read"
        : WRITE_OPERATIONS.has(operation)
          ? "orchestration:operate"
          : null;
      if (
        !required ||
        !session.scopes.some((value) => value === required) ||
        session.subject !== "cloud-connect" ||
        session.method !== "dpop-access-token" ||
        !device(session.proofKeyThumbprint) ||
        !(requestBytes instanceof Uint8Array) ||
        !requestBytes.byteLength ||
        requestBytes.byteLength > 262144 ||
        !options.identityVerifier ||
        !options.readSigningTrust
      )
        return null;
      const bytes = Buffer.from(requestBytes),
        deviceProof = session.proofKeyThumbprint;
      const owner = await options.identityVerifier.verify(session);
      if (!scope(owner)) return null;
      const trust = await options.readSigningTrust();
      if (!validTrust(trust)) return null;
      const id = keyId(trust.privateKey),
        issuedAt = Math.floor(currentTime() / 1000);
      if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) return null;
      // Exact field order is part of the v1 wire bytes; receiver rejects a
      // noncanonical representation, extra keys or duplicate JSON fields.
      const claim = {
        version: 1,
        issuer: trust.issuer,
        audience: AUDIENCE,
        keyId: id,
        issuerEpoch: trust.issuerEpoch,
        custodyEpoch: trust.custodyEpoch,
        ownerScope: owner,
        deviceProof,
        operation,
        requestHash: hash(bytes),
        nonce: NodeCrypto.randomBytes(32).toString("base64url"),
        issuedAt,
        expiresAt: issuedAt + 30,
      };
      const payload = Buffer.from(JSON.stringify(claim), "utf8").toString("base64url");
      const signature = NodeCrypto.sign(
        null,
        Buffer.from(DOMAIN + payload, "utf8"),
        trust.privateKey,
      ).toString("base64url");
      // Observe the current signing trust first. The real authoritative
      // CloudLink owner verification must be the last asynchronous read:
      // a device or link may revoke during the trust observation.
      const current = await options.readSigningTrust();
      const again = await options.identityVerifier.verify(session);
      const finished = Math.floor(currentTime() / 1000);
      if (
        again !== owner ||
        !validTrust(current) ||
        current.issuer !== claim.issuer ||
        current.issuerEpoch !== claim.issuerEpoch ||
        current.custodyEpoch !== claim.custodyEpoch ||
        keyId(current.privateKey) !== id ||
        !Number.isSafeInteger(finished) ||
        finished >= claim.expiresAt ||
        issuedAt > finished + 2 ||
        session.subject !== "cloud-connect" ||
        session.method !== "dpop-access-token" ||
        session.proofKeyThumbprint !== deviceProof ||
        !session.scopes.some((value) => value === required) ||
        !bytes.equals(requestBytes)
      )
        return null;
      return payload + "." + signature;
    } catch {
      return null;
    }
  };
}
