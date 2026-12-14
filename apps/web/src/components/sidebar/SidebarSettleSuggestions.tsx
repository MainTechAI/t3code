import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT, plural, part } from "gt-react";
import { ListChecksIcon } from "lucide-react";
import { memo, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { settleAndAdvance } from "../../settleAndAdvance";
import { useThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import {
  type EnvironmentSettleSuggestion,
  settleSuggestionsAtom,
} from "../../state/settleSuggestions";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

const ASKED_KEY = "t3code:settle-suggestions-asked-to-automate";

/**
 * Offers to settle the threads a model found finished. One icon in the footer utility row, so the
 * offer never shifts the thread list; nothing settles until the user agrees.
 */
export const SidebarSettleSuggestions = memo(function SidebarSettleSuggestions() {
  const gt = useGT();
  const all = useAtomValue(settleSuggestionsAtom);
  const environments = [...new Set([...all.values()].map((entry) => entry.environmentId))].map(
    (environmentId) => ({ environmentId }),
  );
  const operable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useLocalStorage(ASKED_KEY, false, Schema.Boolean);
  // The machines whose threads were just settled, while the popover asks about settling there
  // without asking from now on.
  const [automateOn, setAutomateOn] = useState<ReadonlyArray<EnvironmentId> | null>(null);
  const suggestions = [...all.values()].filter((entry) => operable.has(entry.environmentId));
  if (suggestions.length === 0 && automateOn === null) return null;

  const count = suggestions.length;
  const title =
    automateOn === null
      ? gt`${plural(
          { count },
          {
            one: part`${{ count }} thread looks finished`,
            other: part`${{ count }} threads look finished`,
          },
        )}`
      : gt`Settle finished threads automatically?`;
  const writableSuggested = [...new Set(suggestions.map((entry) => entry.environmentId))].filter(
    (environmentId) => writable.has(environmentId),
  );
  const patchSettings = (
    environmentIds: ReadonlyArray<EnvironmentId>,
    patch:
      | { readonly sidebarAutoSettleWhenDone: true }
      | { readonly sidebarSettleSuggestions: false },
  ) => {
    for (const environmentId of environmentIds) {
      void updateSettings({ environmentId, input: { patch } });
    }
  };
  const settleAll = () => {
    const coSettlingKeys = new Set(
      suggestions.map((entry) =>
        scopedThreadKey(scopeThreadRef(entry.environmentId, entry.threadId)),
      ),
    );
    for (const entry of suggestions) {
      settleAndAdvance(scopeThreadRef(entry.environmentId, entry.threadId), { coSettlingKeys });
    }
    if (asked || writableSuggested.length === 0) setOpen(false);
    else setAutomateOn(writableSuggested);
  };
  const answer = (automate: boolean) => {
    if (automate && automateOn !== null) {
      patchSettings(automateOn, { sidebarAutoSettleWhenDone: true });
    }
    setAsked(true);
    setAutomateOn(null);
    setOpen(false);
  };

  return (
    <SidebarMenuItem className="shrink-0">
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          // Closing the question is an answer, so it is not asked again on every settle.
          if (!next && automateOn !== null) answer(false);
        }}
      >
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton
                  size="icon"
                  type="button"
                  aria-label={title}
                  data-settle-suggestions={count}
                />
              }
            />
          }
          label={title}
        >
          <span className="inline-flex text-success-foreground">
            <ListChecksIcon className="size-4" />
          </span>
        </SharedTooltipTrigger>
        <PopoverPopup side="top" align="end" padding="compact" width="md">
          <PopoverTitle>
            <span className="wrap-anywhere">{title}</span>
          </PopoverTitle>
          {automateOn === null ? (
            <>
              <p className="mt-1 text-2xs text-muted-foreground">
                <T>
                  The text generation model read them and found nothing left to do. Nothing settles
                  until you agree.
                </T>
              </p>
              <ul className="mt-2 flex max-h-64 flex-col gap-2 overflow-y-auto pe-1">
                {suggestions.map((entry) => (
                  <SuggestionRow key={`${entry.environmentId}:${entry.threadId}`} entry={entry} />
                ))}
              </ul>
              <div className="mt-3 flex items-center gap-3 border-t border-border/60 pt-2">
                <Button size="compact" onClick={settleAll}>
                  <T>Settle all</T>
                </Button>
                {writableSuggested.length > 0 ? (
                  <InlineButton
                    tone="muted"
                    className="ms-auto"
                    onClick={() => {
                      patchSettings(writableSuggested, { sidebarSettleSuggestions: false });
                      setOpen(false);
                    }}
                  >
                    <T>Stop suggesting</T>
                  </InlineButton>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <p className="mt-1 text-2xs text-muted-foreground">
                <T>
                  From now on, threads like these settle on their own once you have seen the result.
                  You can turn this off in Settings.
                </T>
              </p>
              <div className="mt-3 flex items-center gap-2">
                <Button size="compact" onClick={() => answer(true)}>
                  <T>Always settle</T>
                </Button>
                <Button size="compact" variant="ghost" onClick={() => answer(false)}>
                  <T>Not now</T>
                </Button>
              </div>
            </>
          )}
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});

function SuggestionRow(props: { readonly entry: EnvironmentSettleSuggestion }) {
  const { entry } = props;
  const navigate = useNavigate();
  const threadRef = scopeThreadRef(entry.environmentId, entry.threadId);
  const thread = useThreadShell(threadRef);
  const dismiss = useAtomCommand(serverEnvironment.dismissSettleSuggestion);
  if (thread === null) return null;
  return (
    <li className="min-w-0 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate *:max-w-full">
          <InlineButton
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(threadRef),
              })
            }
          >
            <span className="truncate">{thread.title}</span>
          </InlineButton>
        </span>
        <InlineButton
          tone="muted"
          onClick={() =>
            void dismiss({
              environmentId: entry.environmentId,
              input: { threadId: entry.threadId },
            })
          }
        >
          <T>Not finished</T>
        </InlineButton>
      </div>
      {entry.reason === "" ? null : (
        <p className="mt-0.5 text-2xs wrap-break-word text-muted-foreground">{entry.reason}</p>
      )}
    </li>
  );
}

/** Marks a thread a model found finished; the footer offer settles it. */
export function SidebarThreadSettleSuggestionIcon(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: EnvironmentSettleSuggestion["threadId"];
}) {
  const gt = useGT();
  const suggested = useAtomValue(settleSuggestionsAtom, (suggestions) =>
    suggestions.has(scopedThreadKey(scopeThreadRef(props.environmentId, props.threadId))),
  );
  if (!suggested) return null;
  return (
    <ListChecksIcon
      role="img"
      aria-label={gt`Looks finished`}
      data-testid={`sidebar-settle-suggestion-${props.threadId}`}
      className="size-3 shrink-0 text-success-foreground"
    />
  );
}
