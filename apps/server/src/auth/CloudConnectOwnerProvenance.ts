// oxlint-disable-next-line effecttsgo/node-builtin-import -- This pure synchronous domain separator handles no keys or credentials.
import * as NodeCrypto from "node:crypto";

// Local provenance is a custody record, not a bearer credential or external issuer.
interface Provenance {
  readonly schema: "t3-cloud-connect-owner/v1";
  readonly ownerScope: string;
  readonly issuer: string;
  readonly environmentId: string;
  readonly proofKeyThumbprint: string;
  readonly linkEpoch: string;
}
interface CurrentLink {
  readonly issuer: string;
  readonly cloudUserId: string;
  readonly environmentId: string;
  readonly linkEpoch: string;
  readonly revoked: boolean;
}
const nonempty = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 1024 && !/[\x00-\x1f\x7f]/.test(v);
const key = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v);
const scope = (v: unknown): v is string =>
  typeof v === "string" && /^t3-cloud-owner-v1:[a-f0-9]{64}$/.test(v);
const epoch = (v: unknown): v is string =>
  typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const validIssuer = (v: unknown): v is string => {
  if (!nonempty(v)) return false;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
};
const deriveScope = (issuer: string, user: string) =>
  "t3-cloud-owner-v1:" +
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify(["t3-cloud-owner/v1", issuer, user]))
    .digest("hex");

function parse(value: unknown): Provenance | null {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const x = JSON.parse(value);
    if (
      !x ||
      typeof x !== "object" ||
      Array.isArray(x) ||
      Object.keys(x).sort().join(",") !==
        "environmentId,issuer,linkEpoch,ownerScope,proofKeyThumbprint,schema" ||
      x.schema !== "t3-cloud-connect-owner/v1" ||
      !scope(x.ownerScope) ||
      !validIssuer(x.issuer) ||
      !nonempty(x.environmentId) ||
      !key(x.proofKeyThumbprint) ||
      !epoch(x.linkEpoch)
    )
      return null;
    const canonical: Provenance = {
      schema: x.schema,
      ownerScope: x.ownerScope,
      issuer: x.issuer,
      environmentId: x.environmentId,
      proofKeyThumbprint: x.proofKeyThumbprint,
      linkEpoch: x.linkEpoch,
    };
    return JSON.stringify(canonical) === value ? canonical : null;
  } catch {
    return null;
  }
}

/** Only called by CloudLink after pinned relay JWT verification and replay-guard consumption. */
export function createVerifiedMintOwnerProvenance(input: {
  readonly issuer: string;
  readonly subject: string;
  readonly environmentId: string;
  readonly proofKeyThumbprint: string;
  readonly linkEpoch: string;
}): string | null {
  if (
    !validIssuer(input.issuer) ||
    !nonempty(input.subject) ||
    !nonempty(input.environmentId) ||
    !key(input.proofKeyThumbprint) ||
    !epoch(input.linkEpoch)
  )
    return null;
  const value: Provenance = {
    schema: "t3-cloud-connect-owner/v1",
    ownerScope: deriveScope(input.issuer, input.subject),
    issuer: input.issuer,
    environmentId: input.environmentId,
    proofKeyThumbprint: input.proofKeyThumbprint,
    linkEpoch: input.linkEpoch,
  };
  return JSON.stringify(value);
}

/** Current authenticated session is independently checked for active DPoP row + trusted key by EnvironmentAuth. */
export function resolveCurrentCloudOwnerScope(
  provenance: string | null,
  current: CurrentLink,
  proofKeyThumbprint: string,
): string | null {
  const p = parse(provenance);
  if (
    !p ||
    current.revoked !== false ||
    !validIssuer(current.issuer) ||
    !nonempty(current.cloudUserId) ||
    !nonempty(current.environmentId) ||
    !epoch(current.linkEpoch) ||
    !key(proofKeyThumbprint)
  )
    return null;
  return p.issuer === current.issuer &&
    p.ownerScope === deriveScope(current.issuer, current.cloudUserId) &&
    p.environmentId === current.environmentId &&
    p.linkEpoch === current.linkEpoch &&
    p.proofKeyThumbprint === proofKeyThumbprint
    ? p.ownerScope
    : null;
}
