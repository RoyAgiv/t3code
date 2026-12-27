import type {
  OwnerWorkersLocalMarker,
  OwnerWorkersMarkerReservation,
} from "@t3tools/client-runtime/owner-workers-client";

const PREFIX = "t3code:owner-placement-draft:v1:";
/** Browser-owned draft IDs are device-local; Web Locks serialize all tabs.
 * No lock/storage support means unknown, not permission to dispatch.
 */
export const webOwnerWorkersMarker: OwnerWorkersLocalMarker = {
  async read(draftId) {
    if (!/^[A-Za-z0-9:_%.-]{1,280}$/.test(draftId) || typeof localStorage === "undefined")
      return "unknown";
    try {
      const value = localStorage.getItem(PREFIX + draftId);
      return value === null
        ? "absent"
        : value === "workers" || value === "macbook"
          ? value
          : "unknown";
    } catch {
      return "unknown";
    }
  },
  async reserve(draftId, mode) {
    if (
      !/^[A-Za-z0-9:_%.-]{1,280}$/.test(draftId) ||
      typeof navigator === "undefined" ||
      !navigator.locks ||
      typeof localStorage === "undefined"
    )
      return "unknown";
    try {
      const key = PREFIX + draftId;
      return await navigator.locks.request(
        key,
        { mode: "exclusive" },
        (): OwnerWorkersMarkerReservation => {
          const previous = localStorage.getItem(key);
          if (previous !== null && previous !== mode)
            return previous === "workers" || previous === "macbook" ? "conflict" : "unknown";
          if (previous === null) localStorage.setItem(key, mode);
          if (localStorage.getItem(key) !== mode) return "unknown";
          return previous === null ? "created" : "existing";
        },
      );
    } catch {
      return "unknown";
    }
  },
};
