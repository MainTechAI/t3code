import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// One verdict per thread, for the activity it was read at, so a restart does not read every
// stopped thread again.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE thread_settlement_reviews (
      thread_id TEXT PRIMARY KEY,
      activity_at INTEGER NOT NULL,
      done INTEGER NOT NULL,
      reason TEXT NOT NULL
    )
  `;
});
