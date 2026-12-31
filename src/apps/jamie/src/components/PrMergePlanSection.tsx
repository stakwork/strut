// Conversation-level PR Merge Plan card in Jamie chat: detects when a
// conversation has 2+ pull request artifacts targeting the same repository,
// fetches live wave-grouped overlap info via `git/pr-merge-plan`, and renders
// the compact `PrMergePlanCard` from `strut/views`.
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useHost, useStrutClient } from "@strut/kit";
import { PrMergePlanCard, type PrMergePlanError, type PrMergePlanGroup } from "strut/views";
import { multiPrCandidatesOf, prKey } from "../lib/pr";
import type { ConversationDeliverable } from "../lib/trace";
import { Notice, errorText } from "./bits";

interface PrMergePlanResponse {
  groups: PrMergePlanGroup[];
  errors: PrMergePlanError[];
  contextText?: string;
}

export function PrMergePlanSection({
  deliverables,
  onAskJamie,
  busy,
}: {
  deliverables: readonly ConversationDeliverable[];
  onAskJamie?: (prompt: string) => void;
  busy?: boolean;
}) {
  const client = useStrutClient();
  const host = useHost();
  const candidates = useMemo(() => multiPrCandidatesOf(deliverables), [deliverables]);
  const key = useMemo(() => candidates.map((c) => prKey(c)).join(","), [candidates]);

  const query = useQuery({
    queryKey: ["jamie", "pr-merge-plan", key],
    queryFn: () =>
      client.run<PrMergePlanResponse>("git/pr-merge-plan", {
        prs: candidates.map((c) => ({
          url: c.url,
          ...(c.job ? { job: c.job } : {}),
          ...(c.title ? { title: c.title } : {}),
        })),
      }),
    enabled: candidates.length >= 2,
    staleTime: 30_000,
    refetchInterval: (q) => (q.state.data && q.state.data.groups.length > 0 ? 60_000 : false),
  });

  if (candidates.length < 2) return null;

  if (query.isError) {
    const msg = errorText(query.error).replace(/^[a-z_]+:\s*/i, "");
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs" data-testid="pr-merge-plan-error">
        <Notice tone="warn">Could not build PR merge plan: {msg}</Notice>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void query.refetch()}
            disabled={query.isFetching}
            className="font-medium hover:underline disabled:opacity-50"
          >
            {query.isFetching ? "Refreshing…" : "Try again"}
          </button>
          {onAskJamie && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onAskJamie(`The PR Merge Plan failed with: ${msg}. Please check why and help fix it.`)}
              className="rounded-md border bg-background px-2 py-0.5 font-medium hover:bg-muted disabled:opacity-50"
            >
              Ask Jamie to fix
            </button>
          )}
        </div>
      </div>
    );
  }

  if (!query.data) return null;

  return (
    <PrMergePlanCard
      groups={query.data.groups}
      errors={query.data.errors}
      refreshing={query.isFetching}
      onRefresh={() => void query.refetch()}
      onOpenUrl={(url) => void host.openLink(url)}
      onAskJamie={onAskJamie}
      busy={busy}
    />
  );
}
