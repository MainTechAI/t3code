import { ProjectId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ThreadFileScopeService from "./ThreadFileScopeService.ts";

const PROJECT_ID = ProjectId.make("project-parallel-scope");
const THREAD_A = ThreadId.make("thread-a");
const THREAD_B = ThreadId.make("thread-b");
const MAIN_CHECKOUT = "C:\\Users\\dev\\repo";
const WORKTREE_B = "C:\\Users\\dev\\repo-wt-b";

describe("ThreadFileScopeService", () => {
  it.effect("keeps checkout-wide promises local and resolves aliases before matching", () =>
    Effect.gen(function* () {
      const service = yield* ThreadFileScopeService.ThreadFileScopeService;
      for (const workspacePath of [MAIN_CHECKOUT, "/home/dev/repo", "//server/share/repo"]) {
        const scope = {
          threadId: THREAD_A,
          projectId: PROJECT_ID,
          workspacePath,
          title: "Workspace",
          branch: "main",
          mode: "auto-approve" as const,
          replace: true,
        };
        const access = (path: string) =>
          service.checkToolAccess({
            threadId: THREAD_A,
            workspacePath,
            mode: scope.mode,
            kind: "write",
            targetPaths: [path],
          });
        yield* service.declareScope({ ...scope, writePaths: ["**/*"] });
        assert.isTrue((yield* access("src/../file.ts")).allowed);
        for (const path of [
          "../other/file.ts",
          workspacePath + "/../other/file.ts",
          "/tmp/file.ts",
          "D:/other/file.ts",
        ]) {
          assert.isFalse((yield* access(path)).allowed, path);
        }
        const other = yield* service.checkToolAccess({
          threadId: THREAD_A,
          workspacePath: WORKTREE_B,
          mode: scope.mode,
          kind: "write",
          targetPaths: ["file.ts"],
        });
        assert.isFalse(other.allowed);
        yield* service.declareScope({ ...scope, writePaths: ["src/file.ts"] });
        assert.isTrue((yield* access(workspacePath + "/../repo/src/file.ts")).allowed);
        assert.isTrue((yield* access(workspacePath + "/./src/file.ts")).allowed);
        if (workspacePath.startsWith("//")) {
          assert.isTrue((yield* access("//SERVER/SHARE/REPO/SRC/file.ts")).allowed);
        }
        // Explicitly declared files outside the checkout remain usable.
        yield* service.declareScope({ ...scope, readPaths: ["../shared/licence.txt"] });
        const external = yield* service.checkToolAccess({
          threadId: THREAD_A,
          workspacePath,
          mode: scope.mode,
          kind: "read",
          targetPaths: [workspacePath + "/../shared/licence.txt"],
        });
        assert.isTrue(external.allowed);
      }
    }).pipe(Effect.provide(ThreadFileScopeService.layer)),
  );

  it.effect(
    "keeps explicit external files separate and leaves old promises in the previous checkout",
    () =>
      Effect.gen(function* () {
        const service = yield* ThreadFileScopeService.ThreadFileScopeService;
        const scope = {
          projectId: PROJECT_ID,
          workspacePath: MAIN_CHECKOUT,
          title: "Work",
          branch: "main",
          mode: "auto-approve" as const,
        };
        yield* service.declareScope({ ...scope, threadId: THREAD_A, writePaths: ["**/*"] });
        const shared = yield* service.declareScope({
          ...scope,
          threadId: THREAD_B,
          readPaths: ["../shared/licence.txt"],
        });
        assert.strictEqual(shared.status, "approved");
        const conflict = yield* service.declareScope({
          ...scope,
          threadId: THREAD_A,
          writePaths: ["C:/Users/dev/shared/./licence.txt"],
        });
        assert.strictEqual(conflict.status, "conflict");
        const moved = yield* service.declareScope({
          ...scope,
          threadId: THREAD_A,
          workspacePath: WORKTREE_B,
          writePaths: ["docs/"],
        });
        assert.deepStrictEqual(moved.scope?.writePaths, ["docs"]);
      }).pipe(Effect.provide(ThreadFileScopeService.layer)),
  );

  it.effect("allows concurrent shared read promises (& + &) on the same checkout", () =>
    Effect.gen(function* () {
      const service = yield* ThreadFileScopeService.ThreadFileScopeService;

      const first = yield* service.declareScope({
        threadId: THREAD_A,
        projectId: PROJECT_ID,
        title: "Investigate auth",
        workspacePath: MAIN_CHECKOUT,
        branch: "main",
        readPaths: ["apps/server/src/auth.ts"],
        mode: "auto-approve",
      });
      const second = yield* service.declareScope({
        threadId: THREAD_B,
        projectId: PROJECT_ID,
        title: "Review auth tests",
        workspacePath: MAIN_CHECKOUT,
        branch: "main",
        readPaths: ["apps/server/src/auth.ts"],
        mode: "auto-approve",
      });

      assert.strictEqual(first.status, "approved");
      assert.strictEqual(second.status, "approved");
      assert.strictEqual(second.conflicts.length, 0);
    }).pipe(Effect.provide(ThreadFileScopeService.layer)),
  );

  it.effect(
    "blocks overlapping exclusive writes (&mut) and write/read conflicts on same checkout",
    () =>
      Effect.gen(function* () {
        const service = yield* ThreadFileScopeService.ThreadFileScopeService;

        const first = yield* service.declareScope({
          threadId: THREAD_A,
          projectId: PROJECT_ID,
          title: "Refactor auth",
          workspacePath: MAIN_CHECKOUT,
          branch: "main",
          summary: "Refactoring auth middleware",
          writePaths: ["apps/server/src/auth.ts"],
          readPaths: ["apps/server/src/server.ts"],
          mode: "auto-approve",
        });
        assert.strictEqual(first.status, "approved");

        const writeWrite = yield* service.declareScope({
          threadId: THREAD_B,
          projectId: PROJECT_ID,
          title: "Edit auth too",
          workspacePath: MAIN_CHECKOUT,
          branch: "main",
          writePaths: ["apps/server/src/auth.ts"],
          mode: "auto-approve",
        });
        assert.strictEqual(writeWrite.status, "conflict");
        assert.strictEqual(writeWrite.conflicts[0]?.kind, "write-write");
        assert.strictEqual(writeWrite.conflicts[0]?.holderThreadId, THREAD_A);

        const readWrite = yield* service.declareScope({
          threadId: THREAD_B,
          projectId: PROJECT_ID,
          title: "Read auth while A writes",
          workspacePath: MAIN_CHECKOUT,
          branch: "main",
          readPaths: ["apps/server/src/auth.ts"],
          mode: "auto-approve",
        });
        assert.strictEqual(readWrite.status, "conflict");
        assert.strictEqual(readWrite.conflicts[0]?.kind, "read-write");

        const writeRead = yield* service.declareScope({
          threadId: THREAD_B,
          projectId: PROJECT_ID,
          title: "Write file A is reading",
          workspacePath: MAIN_CHECKOUT,
          branch: "main",
          writePaths: ["apps/server/src/server.ts"],
          mode: "auto-approve",
        });
        assert.strictEqual(writeRead.status, "conflict");
        assert.strictEqual(writeRead.conflicts[0]?.kind, "write-read");
      }).pipe(Effect.provide(ThreadFileScopeService.layer)),
  );

  it.effect("reports advisory overlap without blocking across separate worktrees", () =>
    Effect.gen(function* () {
      const service = yield* ThreadFileScopeService.ThreadFileScopeService;

      yield* service.declareScope({
        threadId: THREAD_A,
        projectId: PROJECT_ID,
        title: "Feature A",
        workspacePath: MAIN_CHECKOUT,
        branch: "feat/a",
        writePaths: ["apps/web/src/App.tsx"],
        mode: "auto-approve",
      });

      const second = yield* service.declareScope({
        threadId: THREAD_B,
        projectId: PROJECT_ID,
        title: "Feature B",
        workspacePath: WORKTREE_B,
        branch: "feat/b",
        writePaths: ["apps/web/src/App.tsx"],
        mode: "auto-approve",
      });

      assert.strictEqual(second.status, "approved");
      assert.strictEqual(second.conflicts.length, 0);
      assert.strictEqual(second.advisoryOverlaps.length, 1);
      assert.strictEqual(second.advisoryOverlaps[0]?.sameCheckout, false);
    }).pipe(Effect.provide(ThreadFileScopeService.layer)),
  );

  it.effect(
    "enforces declared read/write promises and sibling exclusive writes on tool calls",
    () =>
      Effect.gen(function* () {
        const service = yield* ThreadFileScopeService.ThreadFileScopeService;

        yield* service.declareScope({
          threadId: THREAD_A,
          projectId: PROJECT_ID,
          title: "Scoped editor",
          workspacePath: MAIN_CHECKOUT,
          branch: "main",
          writePaths: ["apps/server/src/auth.ts"],
          readPaths: ["packages/contracts/src/**"],
          mode: "auto-approve",
        });

        // Inside promised write scope (absolute Windows path matches relative promise)
        const allowedWrite = yield* service.checkToolAccess({
          threadId: THREAD_A,
          workspacePath: MAIN_CHECKOUT,
          kind: "write",
          targetPaths: ["C:\\Users\\dev\\repo\\apps\\server\\src\\auth.ts"],
          mode: "auto-approve",
        });
        assert.isTrue(allowedWrite.allowed);

        // Write promise implicitly permits reading the same file
        const allowedImplicitRead = yield* service.checkToolAccess({
          threadId: THREAD_A,
          workspacePath: MAIN_CHECKOUT,
          kind: "read",
          targetPaths: ["apps/server/src/auth.ts"],
          mode: "auto-approve",
        });
        assert.isTrue(allowedImplicitRead.allowed);

        // Glob read promise matches nested file
        const allowedGlobRead = yield* service.checkToolAccess({
          threadId: THREAD_A,
          workspacePath: MAIN_CHECKOUT,
          kind: "read",
          targetPaths: ["packages/contracts/src/settings.ts"],
          mode: "auto-approve",
        });
        assert.isTrue(allowedGlobRead.allowed);

        // Editing outside promised write scope is denied
        const deniedWrite = yield* service.checkToolAccess({
          threadId: THREAD_A,
          workspacePath: MAIN_CHECKOUT,
          kind: "write",
          targetPaths: ["apps/server/src/server.ts"],
          mode: "auto-approve",
        });
        assert.isFalse(deniedWrite.allowed);
        if (!deniedWrite.allowed) {
          assert.strictEqual(deniedWrite.reason, "outside-promised-scope");
        }

        // Reading outside promised read scope is denied
        const deniedRead = yield* service.checkToolAccess({
          threadId: THREAD_A,
          workspacePath: MAIN_CHECKOUT,
          kind: "read",
          targetPaths: ["README.md"],
          mode: "auto-approve",
        });
        assert.isFalse(deniedRead.allowed);

        // Sibling thread B cannot touch A's exclusively promised file even before declaring its own scope
        const deniedSibling = yield* service.checkToolAccess({
          threadId: THREAD_B,
          workspacePath: MAIN_CHECKOUT,
          kind: "write",
          targetPaths: ["apps/server/src/auth.ts"],
          mode: "auto-approve",
        });
        assert.isFalse(deniedSibling.allowed);
        if (!deniedSibling.allowed) {
          assert.strictEqual(deniedSibling.reason, "sibling-write-conflict");
        }

        // Releasing A's run frees the lock immediately
        yield* service.releaseActiveRun(THREAD_A);
        const allowedAfterRelease = yield* service.checkToolAccess({
          threadId: THREAD_B,
          workspacePath: MAIN_CHECKOUT,
          kind: "write",
          targetPaths: ["apps/server/src/auth.ts"],
          mode: "auto-approve",
        });
        assert.isTrue(allowedAfterRelease.allowed);
      }).pipe(Effect.provide(ThreadFileScopeService.layer)),
  );

  it.effect("honors require-approval and off modes and builds compact parallel context", () =>
    Effect.gen(function* () {
      const service = yield* ThreadFileScopeService.ThreadFileScopeService;

      yield* service.registerActiveRun({
        threadId: THREAD_A,
        projectId: PROJECT_ID,
        title: "Add voice notes",
        workspacePath: MAIN_CHECKOUT,
        branch: "feat/voice",
        promptText: "Implement raw audio voice note recording in composer",
      });

      const pending = yield* service.declareScope({
        threadId: THREAD_A,
        projectId: PROJECT_ID,
        title: "Add voice notes",
        workspacePath: MAIN_CHECKOUT,
        branch: "feat/voice",
        writePaths: ["apps/web/src/speech/useVoiceAudioRecorder.ts"],
        mode: "require-approval",
      });
      assert.strictEqual(pending.status, "pending");

      const blockedPending = yield* service.checkToolAccess({
        threadId: THREAD_A,
        workspacePath: MAIN_CHECKOUT,
        kind: "write",
        targetPaths: ["apps/web/src/speech/useVoiceAudioRecorder.ts"],
        mode: "require-approval",
      });
      assert.isFalse(blockedPending.allowed);
      if (!blockedPending.allowed) {
        assert.strictEqual(blockedPending.reason, "scope-pending-approval");
      }

      yield* service.approvePendingScope(THREAD_A);
      const siblings = yield* service.listSiblings({
        projectId: PROJECT_ID,
        excludeThreadId: THREAD_B,
        workspacePath: MAIN_CHECKOUT,
      });
      const context = ThreadFileScopeService.buildParallelThreadContext({
        siblings,
        scopeMode: "auto-approve",
      });
      assert.include(context, "<t3_parallel_threads>");
      assert.include(context, "Add voice notes");
      assert.include(context, "SAME checkout");
      assert.include(context, "apps/web/src/speech/useVoiceAudioRecorder.ts");

      const disabled = yield* service.checkToolAccess({
        threadId: THREAD_A,
        workspacePath: MAIN_CHECKOUT,
        kind: "write",
        targetPaths: ["anywhere.ts"],
        mode: "off",
      });
      assert.isTrue(disabled.allowed);
    }).pipe(Effect.provide(ThreadFileScopeService.layer)),
  );
});
