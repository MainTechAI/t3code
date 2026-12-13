import { assert, describe, it } from "@effect/vitest";
import { ScheduledTaskId } from "@t3tools/contracts";

import { Provider, Story, Thread } from "../Story.ts";

describe("Spec: Server Restart Continuation & Recovery", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "restart-continuation-off",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "cancels an interrupted turn on startup and automatically continues it when enabled",
    () => {
      const t1 = Thread.ref("restart-auto");
      return autoContinueStory(
        Story.runningTurn(t1, "refactor parser"),

        // Server restarts while turn is running -> old run is cancelled, continuation turn starts.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.runs(t1, ["cancelled", "completed"]),
      );
    },
  );

  it.effect("cancels an interrupted turn without continuing when continuation is disabled", () => {
    const t1 = Thread.ref("restart-disabled");
    return noContinueStory(
      Story.runningTurn(t1, "refactor parser"),

      // Server restarts with continuation disabled -> cancelled, no new startTurn.
      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled"]),
    );
  });

  // A schedule leaves its thread settled, so that settle must not end the check a restart cuts.
  const scheduledTaskId = ScheduledTaskId.make("task:restart-settled");
  const scheduledCheckOnSettledThread = (threadId: ReturnType<typeof Thread.ref>) => [
    Story.when(Thread.create(threadId)),
    Story.when(Thread.settle(threadId)),
    Story.when(Thread.send(threadId, "check the PR", { scheduledTaskId })),
  ];

  it.effect(
    "sends a scheduled check on a settled thread again when a restart cut its start",
    () => {
      const t1 = Thread.ref("restart-scheduled-unsent");
      return autoContinueStory(
        ...scheduledCheckOnSettledThread(t1),
        Story.call(Provider.startTurn, { threadId: t1 }),

        // The provider never accepted the prompt, so the same run sends it again.
        Story.reconcile("startup", { abortInFlightCalls: true }),
        Story.turnStarts(t1, /check the PR/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
        Story.projection(t1, (p) => assert.equal(p.thread.settledOverride, "settled")),
      );
    },
  );

  it.effect.each([
    { name: "quiet", report: undefined, settledOverride: "settled", status: "idle" },
    {
      name: "report",
      report: "PR checks are failing.",
      settledOverride: null,
      status: "completed",
    },
  ] as const)(
    "continues a scheduled check on a settled thread, which reopens only for a report: $name",
    ({ name, report, settledOverride, status }) => {
      const t1 = Thread.ref(`restart-scheduled-${name}`);
      return autoContinueStory(
        ...scheduledCheckOnSettledThread(t1),
        Story.turnStarts(t1, /check the PR/),

        // The continuation is still the schedule's run, so it keeps the thread settled.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.projection(t1, (p) => {
          assert.equal(p.thread.settledOverride, "settled");
          const prompt = p.messages.find((message) => message.id === p.runs.at(-1)?.userMessageId);
          assert.equal(prompt?.scheduledTaskId, scheduledTaskId);
        }),
        ...(report === undefined ? [] : [Story.emit(Provider.assistantMessage(t1, report))]),
        Story.emit(Provider.turnCompleted(t1)),

        // The history keeps both runs. The shell leaves out the cut run its continuation took
        // over, so a quiet check shows no cancelled run and moves nothing.
        Story.runs(t1, ["cancelled", "completed"]),
        Story.shell(t1, (shell) => {
          assert.equal(shell.settledOverride, settledOverride);
          assert.equal(shell.status, status);
          assert.equal(shell.latestUserMessageAt === null, report === undefined);
        }),
      );
    },
  );

  it.effect(
    "upgrades a cut blocking delegate_task to completionWake=always so it wakes its parent",
    () => {
      const parent = Thread.ref("cut-blocking-parent");
      const waited = Thread.ref("cut-blocking-waited");
      const asyncTask = Thread.ref("cut-blocking-async");
      return autoContinueStory(
        Story.runningTurn(parent, "coordinate tasks"),
        Story.when(
          Thread.delegate(parent, "blocking child", {
            as: waited,
            completionWake: "settled_only",
          }),
        ),
        Story.turnStarts(waited, /blocking child/),

        Story.when(
          Thread.delegate(parent, "async child", {
            as: asyncTask,
            completionWake: "always",
          }),
        ),
        Story.turnStarts(asyncTask, /async child/),

        // Restart cuts parent and both children; blocking child is upgraded to wake its parent.
        Story.reconcile("startup"),
        Story.projection(parent, (p) => {
          const waitedTask = p.subagents.find((task) => task.prompt === "blocking child");
          const asyncSub = p.subagents.find((task) => task.prompt === "async child");
          assert.equal(waitedTask?.completionWake, "always");
          assert.equal(asyncSub?.completionWake, "always");
        }),

        // Answer continuations spawned by startup recovery.
        Story.call(Provider.startTurn, { threadId: parent }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: waited }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: asyncTask }),
        Story.succeed(Provider.startTurn),
      );
    },
  );

  it.effect(
    "continues a cut run ahead of queued follow-ups, leaving queued follow-ups held",
    () => {
      const t1 = Thread.ref("restart-queued");
      return autoContinueStory(
        Story.runningTurn(t1, "first task"),
        Story.when(Thread.queue(t1, "queued follow-up")),
        Story.runs(t1, ["running", "queued"]),

        // Restart cancels run 1 and runs continuation FIRST while keeping the queued follow-up held.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.projection(t1, (p) => {
          const queued = p.runs.find((r) => r.status === "queued");
          assert.isDefined(queued);
          assert.isTrue(queued.queueHeld);
        }),
      );
    },
  );

  it.effect("does not continue a run the user already asked to stop before the restart", () => {
    const t1 = Thread.ref("restart-after-stop");
    return autoContinueStory(
      Story.runningTurn(t1, "stop me before restart"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Process dies while interruptTurn is in flight; startup recovery must NOT resume the stopped run.
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.projection(t1, (p) => {
        assert.equal(p.runs.length, 1);
        assert.notEqual(p.runs[0]?.status, "running");
      }),
    );
  });
});
