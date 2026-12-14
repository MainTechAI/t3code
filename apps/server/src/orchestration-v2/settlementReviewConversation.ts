import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { historicalMessage } from "@t3tools/provider-core/server/handoffBudget";
import { limitTitleMessage } from "@t3tools/provider-core/server/threadTitleContext";

const CONVERSATION_CHARS = 12_000;
const MESSAGE_CHARS = 3_000;

const LABELS: Readonly<Record<string, string>> = {
  user_message: "User",
  assistant_message: "Agent",
  proposed_plan: "Agent proposed a plan",
  error: "Error",
  run_interrupt_result: "Run interrupted",
};

/**
 * What a model reads to judge whether a thread is finished: the conversation without tool
 * activity, oldest first. The first request and the latest turns decide the verdict, so they are
 * kept and older turns fill the room that is left. Null when the agent has not replied.
 */
export function settlementReviewConversation(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): string | null {
  const turns = items.flatMap((item) => {
    const message = historicalMessage(item);
    const label = message === null ? undefined : LABELS[message.kind];
    const text = message?.text.trim() ?? "";
    return label === undefined || text === ""
      ? []
      : [{ kind: message!.kind, text: `${label}:\n${limitTitleMessage(text, MESSAGE_CHARS)}` }];
  });
  if (!turns.some((turn) => turn.kind === "assistant_message")) return null;
  const selected = new Set<number>();
  let remaining = CONVERSATION_CHARS;
  const tryAdd = (index: number) => {
    const turn = turns[index];
    if (turn === undefined || selected.has(index) || turn.text.length > remaining) return;
    selected.add(index);
    remaining -= turn.text.length;
  };
  tryAdd(turns.length - 1);
  tryAdd(turns.findLastIndex((turn) => turn.kind === "user_message"));
  tryAdd(turns.findIndex((turn) => turn.kind === "user_message"));
  for (let index = turns.length - 2; index >= 0 && selected.has(index + 1); index--) tryAdd(index);
  const sections: Array<string> = [];
  let omitted = 0;
  const flushOmitted = () => {
    if (omitted > 0)
      sections.push(`[${omitted} earlier ${omitted === 1 ? "turn" : "turns"} left out]`);
    omitted = 0;
  };
  for (const [index, turn] of turns.entries()) {
    if (!selected.has(index)) {
      omitted += 1;
      continue;
    }
    flushOmitted();
    sections.push(turn.text);
  }
  return sections.join("\n\n");
}
