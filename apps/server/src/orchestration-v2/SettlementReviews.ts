import { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

export interface SettlementReview {
  /** The thread's latest activity when it was read; newer activity makes the verdict stale. */
  readonly activityAtMs: number;
  readonly done: boolean;
  readonly reason: string;
}

/**
 * A model's verdict on whether a stopped thread is finished. Each read costs a model call, so the
 * verdict is kept until the thread has new activity, and persisted so a restart reads nothing twice.
 */
export class SettlementReviews extends Context.Service<
  SettlementReviews,
  {
    readonly get: (threadId: ThreadId) => SettlementReview | undefined;
    readonly record: (threadId: ThreadId, review: SettlementReview) => Effect.Effect<void>;
    readonly forget: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/SettlementReviews") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly threadId: string;
    readonly activityAtMs: number;
    readonly done: number;
    readonly reason: string;
  }>`
    SELECT thread_id AS "threadId", activity_at AS "activityAtMs", done, reason
    FROM thread_settlement_reviews
  `.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("reading thread settlement reviews failed", { cause }).pipe(Effect.as([])),
    ),
  );
  // Mirrors the table: the settlement sweep asks about every candidate thread once a minute.
  const reviews = new Map<ThreadId, SettlementReview>(
    rows.map((row) => [
      ThreadId.make(row.threadId),
      { activityAtMs: row.activityAtMs, done: row.done === 1, reason: row.reason },
    ]),
  );
  return SettlementReviews.of({
    get: (threadId) => reviews.get(threadId),
    record: Effect.fn("SettlementReviews.record")(function* (threadId, review) {
      reviews.set(threadId, review);
      yield* sql`
        INSERT INTO thread_settlement_reviews (thread_id, activity_at, done, reason)
        VALUES (${threadId}, ${review.activityAtMs}, ${review.done ? 1 : 0}, ${review.reason})
        ON CONFLICT (thread_id) DO UPDATE SET
          activity_at = excluded.activity_at,
          done = excluded.done,
          reason = excluded.reason
      `.pipe(Effect.ignore({ log: true }));
    }),
    forget: Effect.fn("SettlementReviews.forget")(function* (threadId) {
      if (!reviews.delete(threadId)) return;
      yield* sql`
        DELETE FROM thread_settlement_reviews WHERE thread_id = ${threadId}
      `.pipe(Effect.ignore({ log: true }));
    }),
  });
});

export const layer = Layer.effect(SettlementReviews, make);
