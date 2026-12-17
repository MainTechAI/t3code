import type { PullRequestCheck } from "@t3tools/contracts";

export function checksSummary(checks: ReadonlyArray<PullRequestCheck>) {
  let passed = 0;
  let skipped = 0;
  let neutral = 0;
  let pending = 0;
  let incomplete = false;
  const failed: Array<string> = [];
  for (const check of checks) {
    if (check.placeholder === true) incomplete = true;
    else if (check.status === "failure" || check.status === "cancelled") failed.push(check.name);
    else if (check.status === "pending" || check.status === "action-required") pending += 1;
    else if (check.status === "skipped") skipped += 1;
    else if (check.status === "neutral") neutral += 1;
    else if (check.status === "success") passed += 1;
  }
  return {
    passed,
    pending,
    failed,
    ...(skipped && { skipped }),
    ...(neutral && { neutral }),
    ...(incomplete ? { incomplete: true as const } : {}),
  };
}
