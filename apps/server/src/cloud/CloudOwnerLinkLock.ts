import * as Effect from "effect/Effect";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_CONNECT_OWNER_LINK_EPOCH } from "./config.ts";
import { acquireServiceSelectionLock } from "./serviceSelectionLock.ts";

// Existing native interprocess lock primitive. Server callers take endpoint lock first.
// CLI cleanup takes only this lock, never an endpoint/host-request lock while held.
// Memory-only test stores have no cross-process writers; positive owner resolution still
// requires a persistent owner store. Never call this recursively.
export const withCloudOwnerLinkLock = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  if (secrets.directory === undefined) return yield* effect;
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () =>
        acquireServiceSelectionLock(`${secrets.directory}/${CLOUD_CONNECT_OWNER_LINK_EPOCH}`),
      catch: (cause) =>
        new ServerSecretStore.SecretStorePersistError({
          resource: CLOUD_CONNECT_OWNER_LINK_EPOCH,
          cause,
        }),
    }),
    () => effect,
    (release) => Effect.sync(release).pipe(Effect.ignore),
  );
});
export const invalidateCloudOwnerLink = (secrets: ServerSecretStore.ServerSecretStore["Service"]) =>
  secrets.set(CLOUD_CONNECT_OWNER_LINK_EPOCH, new TextEncoder().encode("revoked"));
