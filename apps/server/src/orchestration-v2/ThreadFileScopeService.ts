import { type ProjectId, type ThreadFileScopeMode, type ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous scope matching needs both win32 and posix syntax in the same service, independent of the host Path layer.
import * as NodePath from "node:path";

const MAX_CONTEXT_SIBLINGS = 8;
const MAX_SUMMARY_CHARS = 180;
const MAX_PATHS_PER_ENTRY = 64;
const MAX_LISTED_PATHS_IN_CONTEXT = 8;

export interface ActiveThreadRunInfo {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspacePath: string;
  readonly branch: string | null;
  readonly summary: string;
  readonly startedAtMs: number;
}

export interface ThreadFileScopeEntry {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspacePath: string;
  readonly branch: string | null;
  readonly summary: string;
  readonly writePaths: ReadonlyArray<string>;
  readonly readPaths: ReadonlyArray<string>;
  readonly status: "approved" | "pending";
  readonly updatedAtMs: number;
}

export interface ThreadFileScopeConflict {
  readonly kind: "write-write" | "write-read" | "read-write";
  readonly requestedPath: string;
  readonly conflictingPath: string;
  readonly holderThreadId: ThreadId;
  readonly holderTitle: string;
  readonly holderSummary: string;
  readonly sameCheckout: boolean;
}

export interface DeclareThreadFileScopeInput {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspacePath: string;
  readonly branch: string | null;
  readonly summary?: string | undefined;
  readonly writePaths?: ReadonlyArray<string> | undefined;
  readonly readPaths?: ReadonlyArray<string> | undefined;
  readonly replace?: boolean | undefined;
  readonly mode: ThreadFileScopeMode;
}

export interface DeclareThreadFileScopeResult {
  readonly status: "approved" | "pending" | "conflict" | "disabled";
  readonly scope: ThreadFileScopeEntry | null;
  readonly conflicts: ReadonlyArray<ThreadFileScopeConflict>;
  readonly advisoryOverlaps: ReadonlyArray<ThreadFileScopeConflict>;
}

export interface CheckToolAccessInput {
  readonly threadId: ThreadId;
  readonly workspacePath: string;
  readonly kind: "read" | "write";
  readonly targetPaths: ReadonlyArray<string>;
  readonly mode: ThreadFileScopeMode;
}

export type CheckToolAccessResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason:
        | "outside-promised-scope"
        | "scope-pending-approval"
        | "sibling-write-conflict";
      readonly message: string;
    };

export interface ParallelSiblingSummary {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly running: boolean;
  readonly sameCheckout: boolean;
  readonly branch: string | null;
  readonly summary: string;
  readonly writePaths: ReadonlyArray<string>;
  readonly readPaths: ReadonlyArray<string>;
  readonly scopeStatus: "approved" | "pending" | "undeclared";
}

function isWindowsStylePath(value: string): boolean {
  return /^[A-Za-z]:/.test(value) || value.startsWith("//");
}

// Use the checkout's path syntax even when the T3 server runs on another OS.
function normalizeWorkspacePath(raw: string): string {
  const slash = raw.trim().replaceAll("\\", "/");
  if (!slash) return "";
  const style = isWindowsStylePath(slash) ? NodePath.win32 : NodePath.posix;
  const normalized = style.normalize(slash).replaceAll("\\", "/");
  return normalized === "/" || /^[A-Za-z]:\/$/.test(normalized)
    ? normalized
    : normalized.replace(/\/$/, "");
}

function outsideWorkspace(path: string): boolean {
  return (
    path.startsWith("/") || isWindowsStylePath(path) || path === ".." || path.startsWith("../")
  );
}

function normalizeScopePath(raw: string, workspacePath: string): string {
  const value = raw.trim().replaceAll("\\", "/");
  if (!value) return "";
  // Normalize before testing the boundary. Keep explicit outside paths absolute
  // so a checkout-wide promise cannot also cover its parent or another drive.
  const workspace = normalizeWorkspacePath(workspacePath);
  const absolute = value.startsWith("/") || isWindowsStylePath(value);
  if (!workspace || !NodePath.win32.isAbsolute(workspace)) return normalizeWorkspacePath(value);
  const prefix = workspace.endsWith("/") ? workspace : workspace + "/";
  const candidate = normalizeWorkspacePath(absolute ? value : prefix + value);
  const compare = (path: string) => (isWindowsStylePath(workspace) ? path.toLowerCase() : path);
  if (compare(candidate) === compare(workspace)) return ".";
  return compare(candidate).startsWith(compare(prefix))
    ? candidate.slice(prefix.length)
    : candidate;
}

function globToRegExp(pattern: string, caseInsensitive: boolean): RegExp {
  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i]!;
    if (char === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        regex += "(?:.*/)?";
        i += 3;
      } else {
        regex += ".*";
        i += 2;
      }
      continue;
    }
    if (char === "*") {
      regex += "[^/]*";
      i += 1;
      continue;
    }
    if (char === "?") {
      regex += "[^/]";
      i += 1;
      continue;
    }
    regex += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    i += 1;
  }
  regex += "$";
  return new RegExp(regex, caseInsensitive ? "i" : "");
}

function hasGlobMeta(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?");
}

function staticPrefix(pattern: string): string {
  const wildcardIndex = pattern.search(/[*?]/);
  if (wildcardIndex === -1) return pattern;
  const slashIndex = pattern.lastIndexOf("/", wildcardIndex);
  return slashIndex === -1 ? "" : pattern.slice(0, slashIndex);
}

function scopePatternMatchesPath(
  pattern: string,
  targetPath: string,
  caseInsensitive = false,
): boolean {
  if (pattern === "" || targetPath === "") return false;
  if (outsideWorkspace(pattern) !== outsideWorkspace(targetPath)) return false;
  if (pattern === "." || pattern === "*" || pattern === "**" || pattern === "**/*") {
    return true;
  }
  const left = caseInsensitive ? pattern.toLowerCase() : pattern;
  const right = caseInsensitive ? targetPath.toLowerCase() : targetPath;

  if (!hasGlobMeta(left)) {
    return right === left || right.startsWith(`${left}/`);
  }
  if (globToRegExp(left, caseInsensitive).test(right)) {
    return true;
  }
  if (left.endsWith("/**")) {
    const base = left.slice(0, -3);
    if (right === base || right.startsWith(`${base}/`)) return true;
  }
  return false;
}

function scopePatternsOverlap(leftRaw: string, rightRaw: string, caseInsensitive = false): boolean {
  if (leftRaw === "" || rightRaw === "") return false;
  if (outsideWorkspace(leftRaw) !== outsideWorkspace(rightRaw)) return false;
  if (
    scopePatternMatchesPath(leftRaw, rightRaw, caseInsensitive) ||
    scopePatternMatchesPath(rightRaw, leftRaw, caseInsensitive)
  ) {
    return true;
  }
  const left = caseInsensitive ? leftRaw.toLowerCase() : leftRaw;
  const right = caseInsensitive ? rightRaw.toLowerCase() : rightRaw;
  if (!hasGlobMeta(left) && !hasGlobMeta(right)) {
    return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
  }
  const leftPrefix = staticPrefix(left);
  const rightPrefix = staticPrefix(right);
  if (leftPrefix === "" || rightPrefix === "") return true;
  return (
    leftPrefix === rightPrefix ||
    leftPrefix.startsWith(`${rightPrefix}/`) ||
    rightPrefix.startsWith(`${leftPrefix}/`)
  );
}

function summarizeText(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_SUMMARY_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…`;
}

function dedupeNormalizedPaths(
  paths: ReadonlyArray<string> | undefined,
  workspacePath: string,
): ReadonlyArray<string> {
  if (paths === undefined) return [];
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const raw of paths) {
    const normalized = normalizeScopePath(raw, workspacePath);
    if (normalized === "" || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= MAX_PATHS_PER_ENTRY) break;
  }
  return out;
}

function formatScopePaths(paths: ReadonlyArray<string>): string {
  if (paths.length === 0) return "none";
  const shown = paths.slice(0, MAX_LISTED_PATHS_IN_CONTEXT);
  const remainder = paths.length - shown.length;
  return remainder > 0 ? `${shown.join(", ")} (+${remainder} more)` : shown.join(", ");
}

export function buildParallelThreadContext(input: {
  readonly siblings: ReadonlyArray<ParallelSiblingSummary>;
  readonly scopeMode: ThreadFileScopeMode;
}): string {
  const { siblings, scopeMode } = input;
  if (siblings.length === 0 && scopeMode === "off") return "";

  const lines: Array<string> = ["<t3_parallel_threads>"];
  if (siblings.length > 0) {
    lines.push("Active parallel threads in this project:");
    for (const sibling of siblings.slice(0, MAX_CONTEXT_SIBLINGS)) {
      const checkout = sibling.sameCheckout ? "SAME checkout" : "separate worktree";
      const branch = sibling.branch ? `, branch: ${sibling.branch}` : "";
      const state = sibling.running ? "running" : "active";
      const summaryPart = sibling.summary ? `: ${sibling.summary}` : "";
      lines.push(
        `- "${sibling.title}" (threadId: ${sibling.threadId}, ${state}, ${checkout}${branch})${summaryPart}`,
      );
      if (sibling.writePaths.length > 0) {
        lines.push(`  Promised writes (&mut, exclusive): ${formatScopePaths(sibling.writePaths)}`);
      }
      if (sibling.readPaths.length > 0) {
        lines.push(`  Promised reads (&, shared): ${formatScopePaths(sibling.readPaths)}`);
      }
    }
    if (siblings.length > MAX_CONTEXT_SIBLINGS) {
      lines.push(`- (+${siblings.length - MAX_CONTEXT_SIBLINGS} more active threads)`);
    }
  } else {
    lines.push("No other threads are currently active in this project.");
  }

  if (scopeMode !== "off") {
    const approvalNote =
      scopeMode === "auto-approve"
        ? "Non-conflicting promises are auto-approved immediately; overlapping writes on the same checkout or file touches outside your declared scope are blocked like Rust's borrow checker."
        : "Scope promises require approval before accessing declared files; overlapping writes on the same checkout or out-of-scope touches are blocked.";
    lines.push(
      `File scope promises: before reading or editing project files, call \`t3_thread_scope\` (\`action: "declare"\`) with your short \`summary\`, \`writePaths\` (exclusive), and \`readPaths\` (shared). ${approvalNote}`,
    );
  }
  lines.push("</t3_parallel_threads>");
  return lines.join("\n");
}

export class ThreadFileScopeService extends Context.Service<
  ThreadFileScopeService,
  {
    readonly registerActiveRun: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly title: string;
      readonly workspacePath: string;
      readonly branch: string | null;
      readonly promptText: string;
    }) => Effect.Effect<void>;
    readonly releaseActiveRun: (threadId: ThreadId) => Effect.Effect<void>;
    readonly declareScope: (
      input: DeclareThreadFileScopeInput,
    ) => Effect.Effect<DeclareThreadFileScopeResult>;
    readonly approvePendingScope: (
      threadId: ThreadId,
    ) => Effect.Effect<ThreadFileScopeEntry | null>;
    readonly releaseScope: (threadId: ThreadId) => Effect.Effect<void>;
    readonly getScope: (threadId: ThreadId) => Effect.Effect<ThreadFileScopeEntry | null>;
    readonly listSiblings: (input: {
      readonly projectId: ProjectId;
      readonly excludeThreadId: ThreadId;
      readonly workspacePath: string;
    }) => Effect.Effect<ReadonlyArray<ParallelSiblingSummary>>;
    readonly checkToolAccess: (input: CheckToolAccessInput) => Effect.Effect<CheckToolAccessResult>;
  }
>()("t3/orchestration-v2/ThreadFileScopeService") {}

const make = Effect.sync(() => {
  const activeRuns = new Map<ThreadId, ActiveThreadRunInfo>();
  const scopes = new Map<ThreadId, ThreadFileScopeEntry>();

  const sameWorkspace = (a: string, b: string): boolean => {
    const left = normalizeWorkspacePath(a);
    const right = normalizeWorkspacePath(b);
    if (left === "" || right === "") return false;
    return isWindowsStylePath(left) || isWindowsStylePath(right)
      ? left.toLowerCase() === right.toLowerCase()
      : left === right;
  };

  const registerActiveRun = Effect.fn("ThreadFileScopeService.registerActiveRun")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly title: string;
      readonly workspacePath: string;
      readonly branch: string | null;
      readonly promptText: string;
    }) {
      const startedAtMs = yield* Clock.currentTimeMillis;
      const workspacePath = normalizeWorkspacePath(input.workspacePath);
      activeRuns.set(input.threadId, {
        threadId: input.threadId,
        projectId: input.projectId,
        title: input.title,
        workspacePath,
        branch: input.branch,
        summary: summarizeText(input.promptText),
        startedAtMs,
      });
    },
  );

  const releaseActiveRun = (threadId: ThreadId): Effect.Effect<void> =>
    Effect.sync(() => {
      activeRuns.delete(threadId);
      scopes.delete(threadId);
    });

  const releaseScope = (threadId: ThreadId): Effect.Effect<void> =>
    Effect.sync(() => {
      scopes.delete(threadId);
    });

  const getScope = (threadId: ThreadId): Effect.Effect<ThreadFileScopeEntry | null> =>
    Effect.sync(() => scopes.get(threadId) ?? null);

  const approvePendingScope = Effect.fn("ThreadFileScopeService.approvePendingScope")(function* (
    threadId: ThreadId,
  ) {
    const existing = scopes.get(threadId);
    if (existing === undefined) return null;
    const updatedAtMs = yield* Clock.currentTimeMillis;
    const approved: ThreadFileScopeEntry = {
      ...existing,
      status: "approved",
      updatedAtMs,
    };
    scopes.set(threadId, approved);
    return approved;
  });

  const declareScope = Effect.fn("ThreadFileScopeService.declareScope")(function* (
    input: DeclareThreadFileScopeInput,
  ) {
    if (input.mode === "off") {
      return {
        status: "disabled",
        scope: null,
        conflicts: [],
        advisoryOverlaps: [],
      } satisfies DeclareThreadFileScopeResult;
    }

    const updatedAtMs = yield* Clock.currentTimeMillis;
    const workspacePath = normalizeWorkspacePath(input.workspacePath);
    const caseInsensitive = isWindowsStylePath(workspacePath);
    const previous = scopes.get(input.threadId);
    const existing =
      previous && sameWorkspace(previous.workspacePath, workspacePath) ? previous : undefined;
    const incomingWrite = dedupeNormalizedPaths(input.writePaths, workspacePath);
    const incomingRead = dedupeNormalizedPaths(input.readPaths, workspacePath);

    const nextWrite =
      input.replace === true || existing === undefined
        ? incomingWrite
        : dedupeNormalizedPaths([...existing.writePaths, ...incomingWrite], workspacePath);
    const nextRead =
      input.replace === true || existing === undefined
        ? incomingRead
        : dedupeNormalizedPaths([...existing.readPaths, ...incomingRead], workspacePath);

    const conflicts: Array<ThreadFileScopeConflict> = [];
    const advisoryOverlaps: Array<ThreadFileScopeConflict> = [];

    for (const [holderId, holder] of scopes) {
      if (holderId === input.threadId) continue;
      if (holder.projectId !== input.projectId) continue;
      if (holder.status !== "approved") continue;

      const sameCheckout = sameWorkspace(workspacePath, holder.workspacePath);
      const targetList = sameCheckout ? conflicts : advisoryOverlaps;

      for (const reqWrite of nextWrite) {
        for (const heldWrite of holder.writePaths) {
          if (scopePatternsOverlap(reqWrite, heldWrite, caseInsensitive)) {
            targetList.push({
              kind: "write-write",
              requestedPath: reqWrite,
              conflictingPath: heldWrite,
              holderThreadId: holder.threadId,
              holderTitle: holder.title,
              holderSummary: holder.summary,
              sameCheckout,
            });
          }
        }
        if (sameCheckout) {
          for (const heldRead of holder.readPaths) {
            if (scopePatternsOverlap(reqWrite, heldRead, caseInsensitive)) {
              conflicts.push({
                kind: "write-read",
                requestedPath: reqWrite,
                conflictingPath: heldRead,
                holderThreadId: holder.threadId,
                holderTitle: holder.title,
                holderSummary: holder.summary,
                sameCheckout,
              });
            }
          }
        }
      }

      if (sameCheckout) {
        for (const reqRead of nextRead) {
          for (const heldWrite of holder.writePaths) {
            if (scopePatternsOverlap(reqRead, heldWrite, caseInsensitive)) {
              conflicts.push({
                kind: "read-write",
                requestedPath: reqRead,
                conflictingPath: heldWrite,
                holderThreadId: holder.threadId,
                holderTitle: holder.title,
                holderSummary: holder.summary,
                sameCheckout,
              });
            }
          }
        }
      }
    }

    if (conflicts.length > 0) {
      return {
        status: "conflict",
        scope: existing ?? null,
        conflicts,
        advisoryOverlaps,
      } satisfies DeclareThreadFileScopeResult;
    }

    const activeRun = activeRuns.get(input.threadId);
    const summary = summarizeText(
      input.summary ?? existing?.summary ?? activeRun?.summary ?? input.title,
    );
    const status = input.mode === "require-approval" ? "pending" : "approved";
    const entry: ThreadFileScopeEntry = {
      threadId: input.threadId,
      projectId: input.projectId,
      title: input.title,
      workspacePath,
      branch: input.branch,
      summary,
      writePaths: nextWrite,
      readPaths: nextRead,
      status,
      updatedAtMs,
    };
    scopes.set(input.threadId, entry);

    return {
      status,
      scope: entry,
      conflicts: [],
      advisoryOverlaps,
    } satisfies DeclareThreadFileScopeResult;
  });

  const listSiblings = (input: {
    readonly projectId: ProjectId;
    readonly excludeThreadId: ThreadId;
    readonly workspacePath: string;
  }): Effect.Effect<ReadonlyArray<ParallelSiblingSummary>> =>
    Effect.sync(() => {
      const normalizedWorkspace = normalizeWorkspacePath(input.workspacePath);
      const ids = new Set<ThreadId>();
      for (const [id, run] of activeRuns) {
        if (id !== input.excludeThreadId && run.projectId === input.projectId) {
          ids.add(id);
        }
      }
      for (const [id, scope] of scopes) {
        if (id !== input.excludeThreadId && scope.projectId === input.projectId) {
          ids.add(id);
        }
      }

      const results: Array<ParallelSiblingSummary & { readonly sortKey: number }> = [];
      for (const id of ids) {
        const run = activeRuns.get(id);
        const scope = scopes.get(id);
        const workspacePath = scope?.workspacePath ?? run?.workspacePath ?? "";
        results.push({
          threadId: id,
          title: scope?.title ?? run?.title ?? id,
          running: run !== undefined,
          sameCheckout: sameWorkspace(normalizedWorkspace, workspacePath),
          branch: scope?.branch ?? run?.branch ?? null,
          summary: scope?.summary || run?.summary || "",
          writePaths: scope?.writePaths ?? [],
          readPaths: scope?.readPaths ?? [],
          scopeStatus: scope?.status ?? "undeclared",
          sortKey: scope?.updatedAtMs ?? run?.startedAtMs ?? 0,
        });
      }

      return results
        .toSorted((left, right) => {
          if (left.running !== right.running) return left.running ? -1 : 1;
          if (left.sameCheckout !== right.sameCheckout) return left.sameCheckout ? -1 : 1;
          return right.sortKey - left.sortKey;
        })
        .map(({ sortKey: _sortKey, ...summary }) => summary);
    });

  const checkToolAccess = (input: CheckToolAccessInput): Effect.Effect<CheckToolAccessResult> =>
    Effect.sync(() => {
      if (input.mode === "off" || input.targetPaths.length === 0) {
        return { allowed: true } satisfies CheckToolAccessResult;
      }

      const workspacePath = normalizeWorkspacePath(input.workspacePath);
      const caseInsensitive = isWindowsStylePath(workspacePath);
      const normalizedTargets = input.targetPaths
        .map((target) => normalizeScopePath(target, workspacePath))
        .filter((target) => target !== "");
      if (normalizedTargets.length === 0) {
        return { allowed: true } satisfies CheckToolAccessResult;
      }

      // 1. Protect sibling exclusive (&mut) borrows on the same checkout even if this thread
      // has not declared its own scope yet.
      for (const [holderId, holder] of scopes) {
        if (holderId === input.threadId) continue;
        if (holder.status !== "approved") continue;
        if (!sameWorkspace(workspacePath, holder.workspacePath)) continue;

        for (const target of normalizedTargets) {
          for (const heldWrite of holder.writePaths) {
            if (scopePatternMatchesPath(heldWrite, target, caseInsensitive)) {
              return {
                allowed: false,
                reason: "sibling-write-conflict",
                message: `File "${target}" is exclusively promised for writing (&mut) by parallel thread "${holder.title}" (${holder.threadId}${holder.summary ? `: ${holder.summary}` : ""}). Wait for that thread to finish or coordinate via t3_thread_scope.`,
              } satisfies CheckToolAccessResult;
            }
          }
          if (input.kind === "write") {
            for (const heldRead of holder.readPaths) {
              if (scopePatternMatchesPath(heldRead, target, caseInsensitive)) {
                return {
                  allowed: false,
                  reason: "sibling-write-conflict",
                  message: `Cannot write "${target}" because parallel thread "${holder.title}" (${holder.threadId}) holds an active shared read promise (&) on "${heldRead}". Coordinate via t3_thread_scope first.`,
                } satisfies CheckToolAccessResult;
              }
            }
          }
        }
      }

      // 2. Enforce this thread's own declared file scope promises ("never touches outside promised").
      const ownScope = scopes.get(input.threadId);
      if (ownScope === undefined) {
        return { allowed: true } satisfies CheckToolAccessResult;
      }
      if (ownScope.status === "pending") {
        return {
          allowed: false,
          reason: "scope-pending-approval",
          message:
            "Your declared file scope promise is pending approval because Settings -> Threads -> Thread file scope promises is set to Require approval.",
        } satisfies CheckToolAccessResult;
      }

      const hasDeclaredAnyPath = ownScope.writePaths.length > 0 || ownScope.readPaths.length > 0;
      if (!hasDeclaredAnyPath) {
        return { allowed: true } satisfies CheckToolAccessResult;
      }

      if (!sameWorkspace(ownScope.workspacePath, workspacePath)) {
        return {
          allowed: false,
          reason: "outside-promised-scope",
          message: "The checkout changed. Declare a new file scope for this checkout.",
        } satisfies CheckToolAccessResult;
      }

      for (const target of normalizedTargets) {
        if (input.kind === "write") {
          const covered = ownScope.writePaths.some((pattern) =>
            scopePatternMatchesPath(pattern, target, caseInsensitive),
          );
          if (!covered) {
            return {
              allowed: false,
              reason: "outside-promised-scope",
              message: `File "${target}" is outside your promised write scope (${formatScopePaths(ownScope.writePaths)}). Call t3_thread_scope with action="declare" to add it before editing.`,
            } satisfies CheckToolAccessResult;
          }
        } else {
          const covered =
            ownScope.readPaths.some((pattern) =>
              scopePatternMatchesPath(pattern, target, caseInsensitive),
            ) ||
            ownScope.writePaths.some((pattern) =>
              scopePatternMatchesPath(pattern, target, caseInsensitive),
            );
          if (!covered) {
            return {
              allowed: false,
              reason: "outside-promised-scope",
              message: `File "${target}" is outside your promised read scope (${formatScopePaths(ownScope.readPaths)}). Call t3_thread_scope with action="declare" to add it before reading.`,
            } satisfies CheckToolAccessResult;
          }
        }
      }

      return { allowed: true } satisfies CheckToolAccessResult;
    });

  return ThreadFileScopeService.of({
    registerActiveRun,
    releaseActiveRun,
    declareScope,
    approvePendingScope,
    releaseScope,
    getScope,
    listSiblings,
    checkToolAccess,
  });
});

export const layer = Layer.effect(ThreadFileScopeService, make);
