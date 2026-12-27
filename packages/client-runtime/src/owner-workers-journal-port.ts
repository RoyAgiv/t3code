import * as Schema from "effect/Schema";
import {
  OrchestrationV2CreateWorkersInput,
  OrchestrationV2WorkersOutcome,
} from "@t3tools/contracts/orchestrationV2";
import {
  OWNER_WORKERS_JOURNAL_PROTOCOL,
  type OwnerWorkersCanonicalConnection,
  type OwnerWorkersJournalEntry,
  type OwnerWorkersJournalRequest,
  type OwnerWorkersJournalResponse,
  type OwnerWorkersJournalIntent,
  type OwnerWorkersJournalReady,
} from "@t3tools/contracts/ownerWorkersJournal";
import type { OwnerWorkersClientPort } from "./owner-workers-client.ts";

const decodeIntent = Schema.decodeUnknownSync(OrchestrationV2CreateWorkersInput);
const decodeOutcome = Schema.decodeUnknownSync(OrchestrationV2WorkersOutcome);
const draftPattern = /^[A-Za-z0-9:_.%-]{1,190}$/;
const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 1024;
const exact = (value: object, keys: ReadonlyArray<string>): boolean =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

/** Compare exact JSON contents, not a caller-provided hash or an inherited property. */
function canonical(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (typeof value !== "object") throw Error("non-JSON journal value");
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw Error("non-plain journal value");
  return (
    "{" +
    Object.keys(value)
      .sort()
      .map((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !("value" in descriptor)) throw Error("non-data journal property");
        return JSON.stringify(key) + ":" + canonical(descriptor.value);
      })
      .join(",") +
    "}"
  );
}
const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

function snapshot<T>(value: T): T {
  const freeze = (entry: unknown): void => {
    if (entry !== null && typeof entry === "object") {
      for (const child of Object.values(entry)) freeze(child);
      Object.freeze(entry);
    }
  };
  const copy = JSON.parse(canonical(value)) as T;
  freeze(copy);
  return copy;
}

function validIntent(draftId: string, input: unknown): OrchestrationV2CreateWorkersInput | null {
  if (!draftPattern.test(draftId)) return null;
  try {
    const decoded = decodeIntent(input);
    return decoded.commandId === "workers-" + draftId &&
      (decoded.attachments === undefined || decoded.attachments.length === 0) &&
      same(decoded, input)
      ? snapshot(decoded)
      : null;
  } catch {
    return null;
  }
}

function validSaved(draftId: string, saved: OwnerWorkersJournalIntent): boolean {
  try {
    return (
      exact(saved, ["environmentId", "projectId", "intent"]) &&
      nonempty(saved.environmentId) &&
      nonempty(saved.projectId) &&
      validIntent(draftId, saved.intent) !== null
    );
  } catch {
    return false;
  }
}

function validEntry(draftId: string, entry: OwnerWorkersJournalEntry): boolean {
  return (
    entry.draftId === draftId &&
    (entry.mode === "workers"
      ? exact(entry, ["draftId", "mode", "saved"]) && validSaved(draftId, entry.saved)
      : entry.mode === "macbook" && exact(entry, ["draftId", "mode"]))
  );
}

function ready(value: OwnerWorkersJournalReady): boolean {
  return (
    exact(value, ["protocol", "journal", "mapping", "custody"]) &&
    value.protocol === OWNER_WORKERS_JOURNAL_PROTOCOL &&
    value.journal === "canonical_owner_draft_atomic" &&
    value.mapping === "owner_verified" &&
    value.custody === "canonical_command_history"
  );
}

function validResponse(
  input: OwnerWorkersJournalRequest,
  response: OwnerWorkersJournalResponse,
): boolean {
  if (input.operation !== response.operation) return false;
  if (input.operation === "resolveProject") {
    if (response.operation !== "resolveProject") return false;
    if (response.state === "unknown") return exact(response, ["operation", "state"]);
    const m = response.mapping;
    return (
      response.state === "verified" &&
      exact(response, ["operation", "state", "mapping"]) &&
      exact(m, ["environmentId", "projectId", "logicalProjectId", "repoIdentity"]) &&
      m.environmentId === input.source.environmentId &&
      m.projectId === input.source.projectId &&
      nonempty(m.logicalProjectId) &&
      nonempty(m.repoIdentity)
    );
  }
  if (response.operation === "resolveProject" || response.draftId !== input.draftId) return false;
  if (input.operation === "read") {
    if (response.operation !== "read") return false;
    return response.state === "present"
      ? exact(response, ["operation", "draftId", "state", "entry"]) &&
          validEntry(input.draftId, response.entry)
      : (response.state === "unknown" || response.state === "verified_absent") &&
          exact(response, ["operation", "draftId", "state"]);
  }
  if (response.operation === "read") return false;
  if (response.state === "conflict" || response.state === "unknown")
    return exact(response, ["operation", "draftId", "state"]);
  if (response.state !== "stored" && response.state !== "existing") return false;
  if (
    !exact(response, ["operation", "draftId", "state", "entry"]) ||
    !validEntry(input.draftId, response.entry)
  )
    return false;
  return input.operation === "reserveExplicitLocal"
    ? response.entry.mode === "macbook"
    : response.entry.mode === "workers" && same(response.entry.saved, input.saved);
}

/**
 * Build a port only from an independently provisioned canonical connection.
 * Never install the port here. The real owner session lifecycle is responsible
 * for registration/unregister, and the receiver must fence canonical custody
 * and current authority under the real durable transaction before any effect.
 */
export async function createCanonicalOwnerWorkersPort(
  connection?: OwnerWorkersCanonicalConnection,
): Promise<OwnerWorkersClientPort | null> {
  if (!connection) return null;
  const current = async (): Promise<boolean> => (await connection.isCurrent()) === true;
  const checkReady = async (): Promise<boolean> => {
    try {
      if (!(await current())) return false;
      const raw = await connection.readiness();
      const original = canonical(raw);
      if (!(await current())) return false;
      const checked = await connection.verifyReadiness(raw);
      return (
        (await current()) &&
        checked !== null &&
        ready(checked) &&
        canonical(raw) === original &&
        canonical(checked) === original
      );
    } catch {
      return false;
    }
  };
  if (!(await checkReady())) return null;

  async function request(
    input: OwnerWorkersJournalRequest,
  ): Promise<OwnerWorkersJournalResponse | null> {
    try {
      const immutable = snapshot(input);
      if (!(await checkReady())) return null;
      const raw = await connection!.request(immutable);
      const original = canonical(raw);
      if (!(await current())) return null;
      const checked = await connection!.verifyResponse(immutable, raw);
      if (
        !(await current()) ||
        checked === null ||
        canonical(raw) !== original ||
        canonical(checked) !== original ||
        !validResponse(immutable, checked)
      )
        return null;
      return snapshot(checked);
    } catch {
      return null;
    }
  }

  async function readIntent(draftId: string): Promise<OwnerWorkersJournalIntent | null> {
    if (!draftPattern.test(draftId)) throw Error("invalid owner draft");
    const response = await request({ operation: "read", draftId });
    if (response?.operation === "read") {
      if (response.state === "verified_absent") return null;
      if (response.state === "present" && response.entry.mode === "workers")
        return response.entry.saved;
    }
    // Explicit local, partial publication and unverified history are not absence.
    throw Error("owner draft journal unavailable");
  }

  async function command(
    input: OrchestrationV2CreateWorkersInput,
    operation: "createWorkers" | "workerReceipt",
  ): Promise<OrchestrationV2WorkersOutcome> {
    const unknown = (): OrchestrationV2WorkersOutcome => ({
      status: "uncertain",
      commandId: input.commandId,
      reason: "receipt_unknown",
    });
    try {
      const draftId = input.commandId.startsWith("workers-") ? input.commandId.slice(8) : "";
      const intent = validIntent(draftId, input);
      if (!intent) return unknown();
      const saved = await readIntent(draftId);
      if (!saved || !same(saved.intent, intent) || !(await checkReady())) return unknown();
      const raw = snapshot(await connection![operation](snapshot(intent)));
      if (!(await current())) return unknown();
      const decoded = decodeOutcome(raw);
      const id = decoded.status === "accepted" ? decoded.receipt.commandId : decoded.commandId;
      return id === intent.commandId && same(decoded, raw) ? snapshot(decoded) : unknown();
    } catch {
      return unknown();
    }
  }

  return {
    readIntent,
    async resolveProject(source) {
      if (
        !exact(source, ["environmentId", "projectId"]) ||
        !nonempty(source.environmentId) ||
        !nonempty(source.projectId)
      )
        return null;
      const response = await request({ operation: "resolveProject", source });
      return response?.operation === "resolveProject" && response.state === "verified"
        ? {
            logicalProjectId: response.mapping.logicalProjectId,
            repoIdentity: response.mapping.repoIdentity,
          }
        : null;
    },
    async rememberIntent(draftId, saved) {
      if (!draftPattern.test(draftId) || !validSaved(draftId, saved)) return "unavailable";
      const response = await request({ operation: "rememberWorkers", draftId, saved });
      if (response?.operation !== "rememberWorkers") return "unavailable";
      return response.state === "stored" ||
        response.state === "existing" ||
        response.state === "conflict"
        ? response.state
        : "unavailable";
    },
    async reserveExplicitLocal(draftId) {
      if (!draftPattern.test(draftId)) return false;
      const response = await request({ operation: "reserveExplicitLocal", draftId });
      return (
        response?.operation === "reserveExplicitLocal" &&
        (response.state === "stored" || response.state === "existing")
      );
    },
    createWorkers: (intent) => command(intent, "createWorkers"),
    workerReceipt: (intent) => command(intent, "workerReceipt"),
  };
}

// Both clients use the same authenticated connection for the journal and
// dispatch. A generic remembered environment cannot provide peer evidence.
export interface OwnerWorkersRpcSession extends Pick<
  OwnerWorkersCanonicalConnection,
  "isCurrent" | "readiness" | "verifyReadiness" | "verifyResponse"
> {
  call(
    method:
      | "orchestration.ownerDraftRead"
      | "orchestration.ownerDraftWrite"
      | "orchestration.createWorkers"
      | "orchestration.workerReceipt",
    input: OwnerWorkersJournalRequest | OrchestrationV2CreateWorkersInput,
  ): Promise<unknown>;
}

export function createSessionOwnerWorkersPort(session: OwnerWorkersRpcSession) {
  let retired = false;
  const current = async () => {
    if (retired) return false;
    try {
      if ((await session.isCurrent()) === true && !retired) return true;
    } catch {
      retired = true;
      return false;
    }
    retired = true;
    return false;
  };
  const invoke = async (
    method: "orchestration.createWorkers" | "orchestration.workerReceipt",
    input: OrchestrationV2CreateWorkersInput,
  ) => {
    const raw = snapshot(await session.call(method, input));
    const decoded = decodeOutcome(raw);
    if (!same(decoded, raw)) throw Error("unexpected worker response");
    return decoded;
  };
  return createCanonicalOwnerWorkersPort({
    isCurrent: current,
    readiness: () => session.readiness(),
    verifyReadiness: (raw) => session.verifyReadiness(raw),
    verifyResponse: (input, raw) => session.verifyResponse(input, raw),
    request: (input) =>
      session.call(
        input.operation === "read" || input.operation === "resolveProject"
          ? "orchestration.ownerDraftRead"
          : "orchestration.ownerDraftWrite",
        input,
      ),
    createWorkers: async (input) => invoke("orchestration.createWorkers", input),
    workerReceipt: async (input) => invoke("orchestration.workerReceipt", input),
  });
}
