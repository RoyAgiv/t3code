import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Existing rows remain NULL; only a newly verified cloud mint can supply provenance.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE auth_pairing_links ADD COLUMN cloud_owner_provenance TEXT`;
  yield* sql`ALTER TABLE auth_sessions ADD COLUMN cloud_owner_provenance TEXT`;
});
