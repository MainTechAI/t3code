import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadSettleSuggestion } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";

export interface EnvironmentSettleSuggestion extends ThreadSettleSuggestion {
  readonly environmentId: EnvironmentId;
}

/** Finished threads each connected machine offers to settle, by scoped thread key. */
export const settleSuggestionsAtom = Atom.make((get) => {
  const suggestions = new Map<string, EnvironmentSettleSuggestion>();
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    // A disconnected machine's last list is stale, and an older server has no list to ask for.
    if (
      presentation.connection.phase !== "connected" ||
      presentation.serverConfig?.environment.capabilities.threadSettleSuggestions !== true
    ) {
      continue;
    }
    const result = get(serverEnvironment.settleSuggestions({ environmentId, input: {} }));
    if (result._tag !== "Success") continue;
    for (const suggestion of result.value) {
      suggestions.set(scopedThreadKey(scopeThreadRef(environmentId, suggestion.threadId)), {
        environmentId,
        ...suggestion,
      });
    }
  }
  return suggestions;
}).pipe(Atom.withLabel("web-settle-suggestions"));
