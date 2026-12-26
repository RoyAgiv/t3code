import type {
  OwnerWorkersLocalMarker,
  OwnerWorkersMarkerReservation,
} from "@t3tools/client-runtime/owner-workers-client";
import { t3Platform } from "../platform/native.ts";

/** Native draft IDs are generated on this device; one app runtime owns the
 * saved draft/outbox. The same existing cache-file API persists mode before
 * dispatch. A provisioned remote port also requires owner-global reservation.
 */
const writes = new Map<string, Promise<OwnerWorkersMarkerReservation>>();
export const mobileOwnerWorkersMarker: OwnerWorkersLocalMarker = {
  async read(draftId) {
    if (!/^[A-Za-z0-9_%.-]{1,280}$/.test(draftId)) return "unknown";
    try {
      const value = await t3Platform().readCacheFile(
        "owner-placement-draft-v1-" + draftId + ".txt",
      );
      return value === undefined
        ? "absent"
        : value === "workers" || value === "macbook"
          ? value
          : "unknown";
    } catch {
      return "unknown";
    }
  },
  reserve(draftId, mode) {
    if (!/^[A-Za-z0-9_%.-]{1,280}$/.test(draftId))
      return Promise.resolve<OwnerWorkersMarkerReservation>("unknown");
    const prior = writes.get(draftId) ?? Promise.resolve<OwnerWorkersMarkerReservation>("unknown");
    const next = prior
      .catch(() => "unknown")
      .then(async (): Promise<OwnerWorkersMarkerReservation> => {
        try {
          const key = "owner-placement-draft-v1-" + draftId + ".txt";
          const previous = await t3Platform().readCacheFile(key);
          if (previous !== undefined && previous !== mode)
            return previous === "workers" || previous === "macbook" ? "conflict" : "unknown";
          if (previous === undefined) await t3Platform().writeCacheFile(key, mode);
          if ((await t3Platform().readCacheFile(key)) !== mode) return "unknown";
          return previous === undefined ? "created" : "existing";
        } catch {
          return "unknown";
        }
      });
    writes.set(draftId, next);
    void next.finally(() => {
      if (writes.get(draftId) === next) writes.delete(draftId);
    });
    return next;
  },
};
