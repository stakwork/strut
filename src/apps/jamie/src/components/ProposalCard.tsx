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
import { Markdown } from "./Markdown";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { Tone } from "../lib/jobs";
import type { CardField, EditableField, Proposal, ProposalBrief, ProposalStatus } from "../lib/types";
import { ADMIN_MUST_APPROVE, acceptLook, waitingFor } from "../lib/proposals";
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

/** A card's fields, label beside value; a danger's label in amber. */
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

/** Generic inline edit form for any proposal whose card declares `editable`. */
function EditFieldsForm({
  fields,
  busy,
  error,
  onCancel,
  onSave,
}: {
  fields: EditableField[];
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onSave: (edits: Record<string, string>) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(fields.map((f) => [f.key, f.value])));
  const [localError, setLocalError] = useState<string | null>(null);
  const submit = () => {
    const missing = fields.find((f) => f.required && !(values[f.key] ?? "").trim());
    if (missing) return setLocalError(`${missing.label} cannot be empty.`);
    setLocalError(null);
    onSave(values);
  };
  return (
    <div className="space-y-2 border-t pt-2" data-testid="proposal-edit-form" onKeyDown={(e) => e.key === "Escape" && !busy && onCancel()}>
      {fields.map((f) => (
        <label key={f.key} className="block space-y-1">
          <span className="text-[11px] font-medium text-muted-foreground">{f.label}</span>
          {f.kind === "multiline" ? (
            <Textarea
              value={values[f.key] ?? ""}
              onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
              disabled={busy}
              rows={7}
              className="min-h-28 text-xs leading-relaxed"
              data-testid={`proposal-edit-${f.key}`}
            />
          ) : (
            <Input
              value={values[f.key] ?? ""}
              onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
              disabled={busy}
              className="h-8 text-xs"
              data-testid={`proposal-edit-${f.key}`}
            />
          )}
        </label>
      ))}
      {(localError ?? error) && <Notice tone="error">{localError ?? error}</Notice>}
      <div className="flex items-center justify-end gap-1 pt-1">
        <Button size="sm" variant="ghost" className="h-7" disabled={busy} onClick={onCancel} data-testid="proposal-edit-cancel">
          Cancel
        </Button>
        <Button size="sm" className="h-7" disabled={busy} onClick={submit} data-testid="proposal-edit-save">
          {busy ? <Loader2 className="animate-spin" /> : <Check />}
          Save &amp; accept
        </Button>
      </div>
    </div>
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
  const [editing, setEditing] = useState(false);
  const p = live.data;
  const status: ProposalStatus = p?.status ?? brief.status;
  const card = p?.card ?? brief.card;
  // Replaced by a newer card while it waited (the turn's brief may predate it).
  const replaced = !!(p?.replacedBy ?? brief.replacedBy);
  // A setting most people need not read is folded under Details; a danger never is.
  const shown = card?.fields.filter((f) => !f.detail || f.danger) ?? [];
  const folded = card?.fields.filter((f) => f.detail && !f.danger) ?? [];
  // Someone else's card (a shared conversation): not this viewer's to decide.
  const others = p?.viewer?.decides === false;
  const canDecide = !readOnly && !others && (status === "pending" || status === "failed");
  const accept = acceptLook(p?.approver ?? brief.approver, p?.viewer);
  const editable = card?.editable;
  const canEdit = canDecide && accept === "accept" && !!editable?.length;
  const edited = status === "applied" && !!(p?.decision?.edits || p?.decision?.input);
  const look =
    status === "pending" && (readOnly || (others && accept !== "admin")) ? WAITING : status === "pending" && accept === "admin" ? WAITING_ON_ADMIN : (STATUS[status] ?? STATUS.pending);

  const decide = async (action: "accept" | "reject", edits?: Record<string, string>) => {
    setDeciding(action);
    setNote(null);
    try {
      const out = await client.run<Proposal>("proposal/decide", { id: brief.id, action, ...(edits ? { edits } : {}) });
      qc.setQueryData(key, out);
      if (out.status === "applied") setEditing(false);
      else if (edits && out.status === "failed") setNote(out.result?.error ?? "Failed to apply proposal.");
    } catch (err) {
      setNote(errorText(err));
      void qc.invalidateQueries({ queryKey: key });
    } finally {
      setDeciding(null);
    }
  };

  if (replaced) return null;
  const showEdit = editing && canEdit;
  return (
    <div
      className={cn("rounded-lg border bg-card text-card-foreground transition-opacity", (status === "applied" || status === "rejected") && "opacity-70", showEdit && "border-primary/60")}
      data-testid="proposal-card"
      data-status={status}
    >
      <div className="flex items-start gap-2 px-3 py-2.5">
        <Lightbulb className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-muted-foreground">
            <span className="font-medium">{stepLabel(p?.step ?? brief.step)}</span>
            <span className="ml-auto flex items-center gap-1 normal-case tracking-normal">
              {edited && <Pill tone="running">Edited</Pill>}
              <Pill tone={look.tone} spin={status === "accepted"}>{look.label}</Pill>
            </span>
          </div>
          <div className={cn("break-words text-sm font-medium", status === "rejected" && "line-through decoration-1")}>{card?.title ?? p?.title ?? brief.title}</div>
          {showEdit && (
            <EditFieldsForm
              fields={editable!}
              busy={deciding !== null}
              error={note}
              onCancel={() => {
                setEditing(false);
                setNote(null);
              }}
              onSave={(edits) => void decide("accept", edits)}
            />
          )}
          {!showEdit && (card?.summary ?? brief.summary) && <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{card?.summary ?? brief.summary}</p>}
          {!showEdit && shown.length ? <Fields fields={shown} /> : null}
          {!showEdit && folded.length ? (
            <details className="text-xs" data-testid="proposal-details">
              <summary className="cursor-pointer select-none text-muted-foreground hover:text-foreground">Details</summary>
              <div className="pt-1">
                <Fields fields={folded} />
              </div>
            </details>
          ) : null}
          {!showEdit && (p?.rationale ?? brief.rationale) && <p className="text-xs italic text-muted-foreground">{p?.rationale ?? brief.rationale}</p>}
          {!showEdit && p?.decision?.reason && status === "rejected" && <p className="text-xs text-muted-foreground">Reason: {p.decision.reason}</p>}
          {!showEdit && p?.result?.error && <p className="text-xs text-amber-700 dark:text-amber-300">{p.result.error}</p>}
          {!showEdit && status === "applied" && p?.result?.outcome && <Markdown text={p.result.outcome} className="text-xs" />}
          {!showEdit && note && <Notice tone="error">{note}</Notice>}
          {!showEdit && others && !readOnly && status === "pending" && (
            <p className="flex items-center gap-1 pt-1 text-xs text-muted-foreground" data-testid="proposal-not-yours">
              <ShieldCheck className="size-3.5" />
              {accept === "admin" ? ADMIN_MUST_APPROVE : waitingFor(p?.by?.actor)}
            </p>
          )}
          {!showEdit && canDecide && (
            <div className="flex items-center justify-end gap-1 pt-1">
              {accept === "admin" && (
                <span className="mr-auto flex items-center gap-1 text-xs text-muted-foreground" data-testid="proposal-admin-only">
                  <ShieldCheck className="size-3.5" />
                  {ADMIN_MUST_APPROVE}
                </span>
              )}
              {canEdit && (
                <Button size="sm" variant="ghost" className="h-7 text-muted-foreground hover:text-foreground" disabled={deciding !== null} onClick={() => { setNote(null); setEditing(true); }} data-testid="proposal-edit-btn">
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
        </div>
      </div>
    </div>
  );
}
