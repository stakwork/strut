// A change the assistant proposed (Hive's `StrutProposalCard`): what step
// it would run and with what — the card's fields, computed at proposal time
// (src/proposal-card.ts) — and the person's decision on it
// (`proposal/decide`): accept runs it, reject records why, and an applied
// one says what it did when its step has a line for it (`result.outcome`:
// a commit's pull request still to merge). Read live
// (`proposal/get`), since a decision made elsewhere moves it too. One only
// an admin accepts (installing a package) says so to anyone else, in place
// of an Accept the decision would refuse (lib/proposals.ts). Someone else's
// card in a shared conversation says whose it is (`viewer.decides` false). In
// a thread its viewer only reads (an admin reading someone else's), it
// decides nothing.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Lightbulb, Loader2, Pencil, RotateCcw, ShieldCheck, X } from "lucide-react";
import { useStrutClient } from "@strut/kit";
import { getNodes } from "strut/views";
import { Markdown } from "./Markdown";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { Tone } from "../lib/jobs";
import type { CardField, Proposal, ProposalBrief, ProposalStatus } from "../lib/types";
import {
  ADMIN_MUST_APPROVE,
  acceptLook,
  appliedConceptView,
  conceptDecisionInput,
  conceptDraftFromAdd,
  conceptDraftFromEdit,
  conceptEditTarget,
  waitingFor,
  type ConceptDraft,
} from "../lib/proposals";
import { useReadOnly } from "../viewer";
import { Notice, Pill, errorText } from "./bits";

const STATUS: Record<ProposalStatus, { label: string; tone: Tone }> = {
  pending: { label: "Waiting on you", tone: "attention" },
  accepted: { label: "Applying", tone: "running" },
  applied: { label: "Applied", tone: "ok" },
  rejected: { label: "Rejected", tone: "muted" },
  failed: { label: "Failed", tone: "failed" },
};

const WAITING_ON_ADMIN: { label: string; tone: Tone } = { label: "Waiting on an admin", tone: "attention" };
/** Pending, in a thread its viewer only reads: not theirs to decide. */
const WAITING: { label: string; tone: Tone } = { label: "Waiting", tone: "attention" };

/** `graph/create-node` → "Graph · create node". */
export const stepLabel = (step: string) => {
  const [ns, name] = step.includes("/") ? [step.slice(0, step.indexOf("/")), step.slice(step.indexOf("/") + 1)] : ["", step];
  const words = name.replace(/[-_]/g, " ");
  return ns ? `${ns[0]!.toUpperCase()}${ns.slice(1)} · ${words}` : words;
};

/** A card's fields, label beside value; a danger's label in red. */
function Fields({ fields }: { fields: CardField[] }) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-xs">
      {fields.map((f, i) => (
        <div key={i} className="contents">
          <dt className={cn("text-muted-foreground", f.danger && "text-rose-600")}>{f.label}</dt>
          <dd className="min-w-0 whitespace-pre-wrap break-words">
            {f.kind === "markdown" ? <Markdown text={f.value} className="text-xs" /> : f.kind === "code" ? <code className="whitespace-pre-wrap font-mono text-[11px]">{f.value}</code> : f.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function ProposalCard({ brief }: { brief: ProposalBrief }) {
  const client = useStrutClient();
  const qc = useQueryClient();
  const readOnly = useReadOnly();
  const key = ["assistant", "proposal", brief.id];
  const live = useQuery({ queryKey: key, queryFn: () => client.run<Proposal>("proposal/get", { id: brief.id }), staleTime: 10_000, refetchInterval: (q) => (q.state.data?.status === "accepted" ? 2_000 : false) });
  const [deciding, setDeciding] = useState<"accept" | "reject" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [mode, setMode] = useState<"view" | "loading" | "edit">("view");
  const [draft, setDraft] = useState<ConceptDraft | null>(null);
  const [base, setBase] = useState<ConceptDraft | null>(null);
  const p = live.data;
  const status: ProposalStatus = p?.status ?? brief.status;
  const card = p?.card ?? brief.card;
  // Replaced by a newer card while it waited (the turn's brief may predate it).
  const replaced = !!(p?.replacedBy ?? brief.replacedBy);
  // Someone else's card (a shared conversation): not this viewer's to decide.
  const others = p?.viewer?.decides === false;
  const canDecide = !readOnly && !others && (status === "pending" || status === "failed");
  const accept = acceptLook(p?.approver ?? brief.approver, p?.viewer);
  const editTarget = p ? conceptEditTarget(p) : undefined;
  const canEdit = canDecide && accept === "accept" && !!editTarget;
  const applied = p ? appliedConceptView(p) : { edited: false };
  const fieldsSource = applied.fields ?? card?.fields ?? [];
  // A setting most people need not read is folded under Details; a danger never is.
  const shown = fieldsSource.filter((f) => !f.detail || f.danger);
  const folded = fieldsSource.filter((f) => f.detail && !f.danger);
  const under = card?.fields.find((f) => f.label === "Under")?.value;
  const look =
    status === "pending" && (readOnly || (others && accept !== "admin")) ? WAITING : status === "pending" && accept === "admin" ? WAITING_ON_ADMIN : (STATUS[status] ?? STATUS.pending);

  const decide = async (action: "accept" | "reject") => {
    setDeciding(action);
    setNote(null);
    try {
      const out = await client.run<Proposal>("proposal/decide", { id: brief.id, action });
      qc.setQueryData(key, out);
    } catch (err) {
      setNote(errorText(err));
      void qc.invalidateQueries({ queryKey: key });
    } finally {
      setDeciding(null);
    }
  };

  const startEdit = async () => {
    if (!editTarget) return;
    setNote(null);
    if (editTarget.kind === "add") {
      setDraft(conceptDraftFromAdd(editTarget.targetData));
      setBase(null);
      setMode("edit");
      return;
    }
    setMode("loading");
    try {
      const nodes = await getNodes(client, [editTarget.refId]);
      const current = nodes.get(editTarget.refId);
      if (!current || "error" in current) {
        setNote(current && "error" in current ? current.error : "Could not load the current Concept.");
        setMode("view");
        return;
      }
      const next = conceptDraftFromEdit(current, editTarget);
      setDraft(next.draft);
      setBase(next.base);
      setMode("edit");
    } catch (err) {
      setNote(errorText(err));
      setMode("view");
    }
  };

  const cancelEdit = () => {
    if (deciding !== null) return;
    setMode("view");
    setDraft(null);
    setBase(null);
    setNote(null);
  };

  const saveAndAccept = async () => {
    if (!editTarget || !draft) return;
    const built = conceptDecisionInput(editTarget, draft, base ?? undefined);
    if ("error" in built) {
      setNote(built.error);
      return;
    }
    setDeciding("accept");
    setNote(null);
    try {
      const out = await client.run<Proposal>("proposal/decide", { id: brief.id, action: "accept", input: built.input });
      qc.setQueryData(key, out);
      if (out.status === "applied") {
        setMode("view");
        setDraft(null);
        setBase(null);
      } else if (out.status === "failed") {
        setNote(out.result?.error ?? "Failed to apply proposal.");
      }
    } catch (err) {
      setNote(errorText(err));
      void qc.invalidateQueries({ queryKey: key });
    } finally {
      setDeciding(null);
    }
  };

  if (replaced) return null;
  const editing = mode === "edit" && !!draft && canEdit;
  const title = applied.title ?? card?.title ?? p?.title ?? brief.title;

  return (
    <div
      className={cn(
        "rounded-lg border bg-card text-card-foreground transition-opacity",
        (status === "applied" || status === "rejected") && "opacity-70",
        editing && "border-primary/60",
      )}
      data-testid="proposal-card"
      data-status={status}
    >
      <div className="flex items-start gap-2 px-3 py-2.5">
        <Lightbulb className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-muted-foreground">
            <span className="font-medium">{stepLabel(p?.step ?? brief.step)}</span>
            <span className="ml-auto flex items-center gap-1 normal-case tracking-normal">
              {applied.edited && <Pill tone="running">Edited</Pill>}
              <Pill tone={look.tone} spin={status === "accepted"}>{look.label}</Pill>
            </span>
          </div>
          <div className={cn("break-words text-sm font-medium", status === "rejected" && "line-through decoration-1")}>{title}</div>
          {mode === "loading" ? (
            <p className="flex items-center gap-1.5 py-1 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              Loading current Concept…
            </p>
          ) : editing ? (
            <div
              className="space-y-2 border-t pt-2"
              data-testid="proposal-edit-form"
              onKeyDown={(e) => {
                if (e.key === "Escape") cancelEdit();
              }}
            >
              {under && (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span className="font-medium">Under</span>
                  <span className="text-foreground">{under}</span>
                </div>
              )}
              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">Name</span>
                <Input
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  disabled={deciding !== null}
                  className="h-8 text-xs"
                  data-testid="proposal-edit-name"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">Description</span>
                <Input
                  value={draft.description}
                  onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                  disabled={deciding !== null}
                  className="h-8 text-xs"
                  data-testid="proposal-edit-description"
                />
              </label>
              <label className="block space-y-1">
                <span className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                  <span>Text</span>
                  {editTarget?.kind === "edit" && <span className="font-normal">Full resulting text</span>}
                </span>
                <Textarea
                  value={draft.docs}
                  onChange={(e) => setDraft({ ...draft, docs: e.target.value })}
                  disabled={deciding !== null}
                  rows={7}
                  className="min-h-28 text-xs leading-relaxed"
                  data-testid="proposal-edit-docs"
                />
              </label>
              {note && <Notice tone="error">{note}</Notice>}
              <div className="flex items-center justify-end gap-1 pt-1">
                <Button size="sm" variant="ghost" className="h-7" disabled={deciding !== null} onClick={cancelEdit} data-testid="proposal-edit-cancel">
                  Cancel
                </Button>
                <Button size="sm" className="h-7" disabled={deciding !== null} onClick={() => void saveAndAccept()} data-testid="proposal-edit-save">
                  {deciding === "accept" ? <Loader2 className="animate-spin" /> : <Check />}
                  Save &amp; accept
                </Button>
              </div>
            </div>
          ) : (
            <>
              {(card?.summary ?? brief.summary) && <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{card?.summary ?? brief.summary}</p>}
              {shown.length ? <Fields fields={shown} /> : null}
              {folded.length ? (
                <details className="text-xs" data-testid="proposal-details">
                  <summary className="cursor-pointer select-none text-muted-foreground hover:text-foreground">Details</summary>
                  <div className="pt-1">
                    <Fields fields={folded} />
                  </div>
                </details>
              ) : null}
              {(p?.rationale ?? brief.rationale) && <p className="text-xs italic text-muted-foreground">{p?.rationale ?? brief.rationale}</p>}
              {p?.decision?.reason && status === "rejected" && <p className="text-xs text-muted-foreground">Reason: {p.decision.reason}</p>}
              {p?.result?.error && <p className="text-xs text-rose-700 dark:text-rose-300">{p.result.error}</p>}
              {status === "applied" && p?.result?.outcome && <Markdown text={p.result.outcome} className="text-xs" />}
              {note && <Notice tone="error">{note}</Notice>}
              {others && !readOnly && status === "pending" && (
                <p className="flex items-center gap-1 pt-1 text-xs text-muted-foreground" data-testid="proposal-not-yours">
                  <ShieldCheck className="size-3.5" />
                  {accept === "admin" ? ADMIN_MUST_APPROVE : waitingFor(p?.by?.actor)}
                </p>
              )}
              {canDecide && (
                <div className="flex items-center justify-end gap-1 pt-1">
                  {accept === "admin" && (
                    <span className="mr-auto flex items-center gap-1 text-xs text-muted-foreground" data-testid="proposal-admin-only">
                      <ShieldCheck className="size-3.5" />
                      {ADMIN_MUST_APPROVE}
                    </span>
                  )}
                  {canEdit && (
                    <Button size="sm" variant="ghost" className="h-7 text-muted-foreground hover:text-foreground" disabled={deciding !== null} onClick={() => void startEdit()} data-testid="proposal-edit-btn">
                      <Pencil />
                      Edit
                    </Button>
                  )}
                  {accept === "accept" && (
                    <Button size="sm" variant="ghost" className="h-7 text-emerald-700 dark:text-emerald-300" disabled={deciding !== null} onClick={() => void decide("accept")}>
                      {deciding === "accept" ? <Loader2 className="animate-spin" /> : status === "failed" ? <RotateCcw /> : <Check />}
                      {status === "failed" ? "Accept again" : (card?.actions.accept ?? "Approve")}
                    </Button>
                  )}
                  {status === "pending" && (
                    <Button size="sm" variant="ghost" className="h-7 text-rose-700 dark:text-rose-300" disabled={deciding !== null} onClick={() => void decide("reject")}>
                      {deciding === "reject" ? <Loader2 className="animate-spin" /> : <X />}
                      {card?.actions.reject ?? "Reject"}
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
