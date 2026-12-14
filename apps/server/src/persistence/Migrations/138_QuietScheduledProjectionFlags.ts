import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// JavaScript String.prototype.trim whitespace characters for SQLite trim().
const JS_TRIM_CHARS =
  "char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)";

export const trimmedTextSql = (payloadExpr: string) =>
  `trim(json_extract(${payloadExpr}, '$.text'), ${JS_TRIM_CHARS})`;

/**
 * Shared SQL predicate for a scheduled run with no output and no non-empty non-prompt messages,
 * matching ProjectionStore's `isSilentRunForShell`. The run completed, or a restart cut it and a
 * continuation took over. The unary + removes run_id's TEXT affinity so SQLite seeks both keys
 * of the continuation index.
 */
export const emptyScheduledRunCondition = (runAlias: string) => `(
  (
    ${runAlias}.status = 'completed'
    OR (
      ${runAlias}.status = 'cancelled'
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs continuation
          INDEXED BY orchestration_v2_projection_runs_restart_continuation_idx
        WHERE continuation.thread_id = ${runAlias}.thread_id
          AND json_valid(continuation.payload_json)
          AND json_extract(continuation.payload_json, '$.restartContinuationOfRunId') =
            +${runAlias}.run_id
      )
    )
  )
  AND json_valid(${runAlias}.payload_json)
  AND json_extract(${runAlias}.payload_json, '$.output') IS NULL
  AND EXISTS (
    SELECT 1 FROM orchestration_v2_projection_messages scheduled_prompt
    WHERE scheduled_prompt.message_id = json_extract(${runAlias}.payload_json, '$.userMessageId')
      AND json_valid(scheduled_prompt.payload_json)
      AND json_extract(scheduled_prompt.payload_json, '$.scheduledTaskId') IS NOT NULL
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_messages run_message
    WHERE run_message.run_id = ${runAlias}.run_id
      AND run_message.message_id <> json_extract(${runAlias}.payload_json, '$.userMessageId')
      AND (
        NOT json_valid(run_message.payload_json)
        OR ${trimmedTextSql("run_message.payload_json")} <> ''
        OR coalesce(json_array_length(run_message.payload_json, '$.attachments'), 0) > 0
      )
  )
)`;

/**
 * Shared SQL predicate for a human-authored user prompt (not a scheduled task prompt).
 * Matches `orchestration_v2_projection_messages_latest_human_user_idx`.
 */
export const humanUserMessageCondition = (alias?: string) => {
  const prefix = alias === undefined ? "" : `${alias}.`;
  return `(
    ${prefix}role = 'user'
    AND json_valid(${prefix}payload_json)
    AND json_extract(${prefix}payload_json, '$.createdBy') = 'user'
    AND json_extract(${prefix}payload_json, '$.scheduledTaskId') IS NULL
  )`;
};

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE orchestration_v2_projection_runs
    ADD COLUMN quiet_scheduled INTEGER NOT NULL DEFAULT 0
  `;
  yield* sql`
    ALTER TABLE orchestration_v2_projection_messages
    ADD COLUMN quiet_scheduled_prompt INTEGER NOT NULL DEFAULT 0
  `;

  yield* sql.unsafe(`
    UPDATE orchestration_v2_projection_runs
    SET quiet_scheduled = 1
    WHERE ${emptyScheduledRunCondition("orchestration_v2_projection_runs")}
  `);

  yield* sql`
    UPDATE orchestration_v2_projection_messages
    SET quiet_scheduled_prompt = 1
    WHERE message_id IN (
      SELECT json_extract(payload_json, '$.userMessageId')
      FROM orchestration_v2_projection_runs
      WHERE quiet_scheduled = 1
        AND json_valid(payload_json)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_non_quiet_ordinal_idx
    ON orchestration_v2_projection_runs(thread_id, ordinal DESC, run_id DESC)
    WHERE quiet_scheduled = 0
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_non_quiet_completed_requested_idx
    ON orchestration_v2_projection_runs(thread_id, requested_at)
    WHERE status = 'completed' AND quiet_scheduled = 0
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_latest_non_quiet_user_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE role = 'user' AND quiet_scheduled_prompt = 0
  `;
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_latest_human_user_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE ${humanUserMessageCondition()}
  `);

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS orchestration_v2_projection_runs_sync_quiet_prompt
    AFTER UPDATE OF quiet_scheduled ON orchestration_v2_projection_runs
    WHEN OLD.quiet_scheduled <> NEW.quiet_scheduled
      AND json_valid(NEW.payload_json)
    BEGIN
      UPDATE orchestration_v2_projection_messages
      SET quiet_scheduled_prompt = NEW.quiet_scheduled
      WHERE message_id = json_extract(NEW.payload_json, '$.userMessageId')
        AND quiet_scheduled_prompt <> NEW.quiet_scheduled;
    END
  `;

  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_threads_shell_history_idx
    ON orchestration_v2_projection_provider_threads(
      ${shellProviderHistoryThreadIdExpr()},
      ${shellProviderHistoryInstanceExpr()},
      ${shellProviderHistoryCreatedAtExpr()},
      provider_thread_id
    )
    WHERE ${shellProviderHistoryCondition()}
  `);
});

/**
 * Shared SQL expressions for `orchestration_v2_projection_provider_threads_shell_history_idx`,
 * letting shell reads seek the first provider thread per distinct instance in O(K log N).
 */
export function shellProviderHistoryThreadIdExpr(alias?: string) {
  const prefix = alias === undefined ? "" : `${alias}.`;
  return `CASE WHEN ${prefix}thread_id <> '' THEN ${prefix}thread_id WHEN json_valid(${prefix}payload_json) THEN json_extract(${prefix}payload_json, '$.appThreadId') END`;
}

export function shellProviderHistoryInstanceExpr(alias?: string) {
  const prefix = alias === undefined ? "" : `${alias}.`;
  return `COALESCE(${prefix}provider_instance_id, ${prefix}provider)`;
}

export function shellProviderHistoryCreatedAtExpr(alias?: string) {
  const prefix = alias === undefined ? "" : `${alias}.`;
  return `CASE WHEN json_valid(${prefix}payload_json) THEN json_extract(${prefix}payload_json, '$.createdAt') END`;
}

export function shellProviderHistoryCondition(alias?: string) {
  const prefix = alias === undefined ? "" : `${alias}.`;
  return `(
    ${prefix}thread_id IS NOT NULL
    AND ${prefix}owner_node_id IS NULL
    AND CASE WHEN json_valid(${prefix}payload_json)
      THEN json_extract(${prefix}payload_json, '$.appThreadId') IS NOT NULL
        AND (${prefix}thread_id = '' OR ${prefix}thread_id = json_extract(${prefix}payload_json, '$.appThreadId'))
        AND json_extract(${prefix}payload_json, '$.ownerNodeId') IS NULL
        AND json_extract(${prefix}payload_json, '$.createdAt') IS NOT NULL
      ELSE 0 END
  )`;
}
