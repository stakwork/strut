// A change the assistant proposed (Hive's `StrutProposalCard`): what step
// it would run and with what — the card, computed at proposal time
// (src/proposal-card.ts) — and the person's decision on it
// (`proposal/decide`). Read live (`proposal/get`), since a decision made
// elsewhere moves it too. Reused directly in both conversation threads and
// For you triage.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Lightbulb, Loader2, Pencil, RotateCcw, ShieldCheck, X } from "lucide-react";
import { useStrutClient } from "@strut/kit";
import { ConceptNodeIcon } from "strut/views";
import { Markdown } from "./Markdown";
import { useJamieSlots } from "./embed-slots";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { Tone } from "../lib/jobs";
import type { CardField, EditableField, Proposal, ProposalBrief, ProposalStatus } from "../lib/types";
import { ADMIN_MUST_APPROVE, acceptLook, applyDraftToEditable, conceptProposalTarget, inlineDocsField, isUnifiedDiffText, mergeInlineEdits, proposalErrorDisplay, stepLabel, waitingFor } from "../lib/proposals";
import { useOpenInJamie, useReadOnly } from "../viewer";
import { ConceptTreePreview } from "./ConceptTreePreview";
import { DiffPreview } from "./DiffPreview";
import { CopyButton, Notice, OpenInJamie, Pill, errorText } from "./bits";

export { stepLabel };

/** About two lines of the card's summary: a longer one is cut there until Details opens. */
const SUMMARY_CLAMP = 140;

const STATUS: Record<ProposalStatus, { label: string; tone: Tone }> = {
  pending: { label: "Waiting on you", tone: "attention" },
  accepted: { label: "Applying", tone: "running" },
  applied: { label: "Applied", tone: "ok" },
  rejected: { label: "Rejected", tone: "muted" },
  failed: { label: "Failed", tone: "failed" },
};

const WAITING_ON_ADMIN: { label: string; tone: Tone } = { label: "Waiting on an admin", tone: "attention" };
const WAITING: { label: string; tone: Tone } = { label: "Waiting", tone: "attention" };

function CodeValue({ value }: { value: string }) {
  if (!isUnifiedDiffText(value)) return <code className="whitespace-pre-wrap font-mono text-[11px]">{value}</code>;
  return (
    <div className="max-h-56 overflow-auto rounded-md border border-border/70 bg-muted/25 py-1.5 font-mono text-[11px] leading-relaxed">
      {value.split("\n").map((line, i) => (
        <div
          key={i}
          className={cn(
            "whitespace-pre-wrap break-words px-2.5 py-px",
            line.startsWith("+") && !line.startsWith("+++")
              ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
              : line.startsWith("-") && !line.startsWith("---")
                ? "bg-rose-500/12 text-rose-700 dark:text-rose-300"
                : line.startsWith("@@")
                  ? "text-sky-700 dark:text-sky-300"
                  : "text-muted-foreground",
          )}
        >
          {line || " "}
        </div>
      ))}
    </div>
  );
}

/** A card's fields, label beside value; a danger's label in amber. */
function Fields({ fields }: { fields: CardField[] }) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1.5 text-xs">
      {fields.map((f, i) => (
        <div key={i} className="contents">
          <dt className={cn("text-muted-foreground", f.danger && "text-amber-700 dark:text-amber-300")}>{f.label}</dt>
          <dd className="min-w-0 whitespace-pre-wrap break-words">
            {f.kind === "markdown" ? <Markdown text={f.value} className="text-xs" /> : f.kind === "code" || f.kind === "diff" ? <CodeValue value={f.value} /> : f.value}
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

/** Extract full Concept markdown text keyed by diff field label, for the Full Concept toggle. */
function fullTextsFor(step: string, input: unknown, editable?: EditableField[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  if (step === "knowledge/write-pages" && input && typeof input === "object" && !Array.isArray(input)) {
    const pages = (input as Record<string, unknown>)["pages"];
    if (Array.isArray(pages)) {
      for (const p of pages) {
        if (p && typeof p === "object" && typeof (p as Record<string, unknown>)["name"] === "string" && typeof (p as Record<string, unknown>)["text"] === "string") {
          out[(p as Record<string, unknown>)["name"] as string] = (p as Record<string, unknown>)["text"] as string;
        }
      }
    }
  }
  const docs = editable?.find((f) => f.key === "docs")?.value;
  if (docs) out["Change text"] = docs;
  return Object.keys(out).length ? out : undefined;
}

export function ProposalCard({
  brief,
  isAdmin,
  defaultOpen = false,
  onDecided,
}: {
  brief: ProposalBrief;
  isAdmin?: boolean;
  defaultOpen?: boolean;
  onDecided?: (action: "accept" | "reject", out: Proposal) => void;
}) {
  const client = useStrutClient();
  const qc = useQueryClient();
  const readOnly = useReadOnly();
  const openInJamie = useOpenInJamie();
  const { onProposalExpand } = useJamieSlots();
  const key = ["assistant", "proposal", brief.id] as const;
  const live = useQuery({
    queryKey: key,
    queryFn: () => client.run<Proposal>("proposal/get", { id: brief.id }),
    staleTime: 10_000,
    refetchInterval: (q) => (q.state.data?.status === "accepted" ? 2_000 : false),
  });
  const [deciding, setDeciding] = useState<"accept" | "reject" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [showErrorDetail, setShowErrorDetail] = useState(false);
  const [editing, setEditing] = useState(false);
  const [inlineDocsDraft, setInlineDocsDraft] = useState<string | null>(null);
  const [open, setOpen] = useState(defaultOpen);
  const p = live.data;
  const status: ProposalStatus = p?.status ?? brief.status;
  const card = p?.card ?? brief.card;
  const replaced = !!(p?.replacedBy ?? brief.replacedBy);
  const step = p?.step ?? brief.step;
  const title = card?.title ?? p?.title ?? brief.title;
  const summary = card?.summary ?? brief.summary;
  const rationale = p?.rationale ?? brief.rationale;
  const dangers = card?.fields.filter((f) => f.danger) ?? [];
  const diffs = card?.fields.filter((f) => !f.danger && f.kind === "diff") ?? [];
  const others = p?.viewer?.decides === false;
  const undecided = !readOnly && !others && (status === "pending" || status === "failed");
  const canDecide = undecided && !openInJamie;
  const accept = acceptLook(p?.approver ?? brief.approver, p?.viewer ?? (isAdmin ? { admin: true } : undefined));
  const editable = card?.editable;
  const canEdit = canDecide && accept === "accept" && !!editable?.length;
  const conceptTarget = conceptProposalTarget(step, p?.input, { resultOutput: p?.result?.output, edits: p?.decision?.edits });
  const inlineDocs = canEdit ? inlineDocsField(conceptTarget, editable) : undefined;
  const docsValue = inlineDocsDraft ?? inlineDocs?.value ?? "";
  const details: CardField[] = [
    ...(card?.fields.filter((f) => !f.danger && f.kind !== "diff" && !(inlineDocs && f.label === inlineDocs.label)) ?? []),
    ...(rationale ? [{ label: "Why", value: rationale }] : []),
  ];
  const hasDetails = details.length > 0 || (summary?.length ?? 0) > SUMMARY_CLAMP;
  const edited = status === "applied" && !!(p?.decision?.edits || p?.decision?.input);
  const errorDisplay = proposalErrorDisplay(p?.result?.error ?? note ?? undefined);
  const look =
    status === "pending" && (readOnly || (others && accept !== "admin"))
      ? WAITING
      : status === "pending" && accept === "admin"
        ? WAITING_ON_ADMIN
        : status === "failed"
          ? { label: "Failed", tone: (errorDisplay?.uncaught ? "failed" : "attention") as Tone }
          : (STATUS[status] ?? STATUS.pending);

  const decide = async (action: "accept" | "reject", edits?: Record<string, string>) => {
    setDeciding(action);
    setNote(null);
    setShowErrorDetail(false);
    try {
      const out = await client.run<Proposal>("proposal/decide", { id: brief.id, action, ...(edits ? { edits } : {}) });
      qc.setQueryData(key, out);
      void qc.invalidateQueries({ queryKey: ["assistant", "proposals"] });
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      if (out.status === "applied") {
        setEditing(false);
        setInlineDocsDraft(null);
        if (step.startsWith("knowledge/") || step === "graph/create-triplet") {
          void qc.invalidateQueries({ queryKey: ["strut", "concept-tree"] });
        }
      } else if (action === "accept" && out.status === "failed") {
        if (!out.result?.error) setNote("Failed to apply proposal.");
        return;
      }
      onDecided?.(action, out);
    } catch (err) {
      setNote(errorText(err));
      void qc.invalidateQueries({ queryKey: key });
    } finally {
      setDeciding(null);
    }
  };

  if (replaced) return null;
  const showEdit = editing && canEdit;
  const reason = p?.decision?.reason && status === "rejected" ? p.decision.reason : undefined;
  const outcome = status === "applied" ? p?.result?.outcome : undefined;
  const adminOnly = canDecide && accept === "admin";
  return (
    <div
      className={cn("rounded-lg border bg-card text-card-foreground transition-opacity", (status === "applied" || status === "rejected") && "opacity-70", showEdit && "border-primary/60")}
      data-testid="proposal-card"
      data-status={status}
    >
      <div className="flex items-start gap-2 px-3 py-2.5">
        {step.startsWith("knowledge/") ? (
          <ConceptNodeIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
        ) : (
          <Lightbulb className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-muted-foreground">
            <span className="font-medium">{stepLabel(step)}</span>
            <span className="ml-auto flex items-center gap-1 normal-case tracking-normal">
              {edited && <Pill tone="running">Edited</Pill>}
              <Pill tone={look.tone} spin={status === "accepted"}>{look.label}</Pill>
            </span>
          </div>
          <div className={cn("break-words text-sm font-medium", status === "rejected" && "line-through decoration-1")}>{title}</div>
          {showEdit ? (
            <EditFieldsForm
              fields={applyDraftToEditable(editable!, "docs", inlineDocsDraft)}
              busy={deciding !== null}
              error={note}
              onCancel={() => {
                setEditing(false);
                setNote(null);
              }}
              onSave={(edits) => void decide("accept", edits)}
            />
          ) : (
            <>
              {summary && (
                <p className={cn("whitespace-pre-wrap break-words text-xs text-muted-foreground", !open && "line-clamp-2")} data-testid="proposal-summary">
                  {summary}
                </p>
              )}
              {conceptTarget && <ConceptTreePreview target={conceptTarget} status={status} />}
              {inlineDocs && (
                <label className="mt-2 block space-y-1" data-testid="proposal-inline-docs">
                  <span className="text-[11px] font-medium text-muted-foreground">{inlineDocs.label}</span>
                  <Textarea
                    value={docsValue}
                    onChange={(e) => setInlineDocsDraft(e.target.value)}
                    disabled={deciding !== null}
                    rows={7}
                    className="min-h-28 text-xs leading-relaxed"
                    data-testid="proposal-inline-docs-input"
                  />
                </label>
              )}
              {dangers.length ? <Fields fields={dangers} /> : null}
              {diffs.length > 0 && <DiffPreview fields={diffs} fullTexts={fullTextsFor(p?.step ?? brief.step, p?.input, editable)} />}
              {reason && <p className="text-xs text-muted-foreground">Reason: {reason}</p>}
              {errorDisplay && (
                <div
                  role="status"
                  data-testid="proposal-error"
                  className={cn(
                    "rounded-md px-3 py-2 text-xs",
                    errorDisplay.uncaught
                      ? "bg-rose-500/10 text-rose-700 dark:text-rose-300"
                      : "bg-amber-500/10 text-amber-800 dark:text-amber-200",
                  )}
                >
                  <p data-testid="proposal-error-summary">{errorDisplay.summary}</p>
                  {errorDisplay.detail && (
                    <>
                      <button
                        type="button"
                        onClick={() => setShowErrorDetail((v) => !v)}
                        aria-expanded={showErrorDetail}
                        data-testid="proposal-error-details-toggle"
                        className="mt-1.5 inline-flex cursor-pointer items-center gap-0.5 rounded text-[11px] opacity-80 hover:opacity-100"
                      >
                        <ChevronRight className={cn("size-3 transition-transform", showErrorDetail && "rotate-90")} />
                        <span>Technical details</span>
                      </button>
                      {showErrorDetail && (
                        <div className="relative mt-1.5 rounded bg-background/60 p-2 pr-8 text-muted-foreground">
                          <pre
                            className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px]"
                            data-testid="proposal-error-raw"
                          >
                            {errorDisplay.detail}
                          </pre>
                          <CopyButton text={errorDisplay.detail} label="Copy details" className="absolute right-1 top-1 size-6 [&_svg]:size-3.5" />
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
              {outcome && <Markdown text={outcome} className="text-xs" />}
              {open && details.length ? (
                <div className="border-t pt-1.5" data-testid="proposal-details">
                  <Fields fields={details} />
                </div>
              ) : null}
              {others && !readOnly && status === "pending" && (
                <p className="flex items-center gap-1 pt-1 text-xs text-muted-foreground" data-testid="proposal-not-yours">
                  <ShieldCheck className="size-3.5" />
                  {accept === "admin" ? ADMIN_MUST_APPROVE : waitingFor(p?.by?.actor)}
                </p>
              )}
              {(hasDetails || undecided) && (
                <div className="flex flex-wrap items-center gap-1 pt-0.5">
                  {hasDetails && (
                    <button
                      type="button"
                      className="-ml-0.5 flex items-center gap-0.5 rounded text-xs text-muted-foreground hover:text-foreground"
                      aria-expanded={open}
                      onClick={() => {
                        setOpen(!open);
                        onProposalExpand?.(brief, !open);
                      }}
                      data-testid="proposal-details-toggle"
                    >
                      <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
                      Details
                    </button>
                  )}
                  {adminOnly && (
                    <span className="ml-2 flex items-center gap-1 text-xs text-muted-foreground" data-testid="proposal-admin-only">
                      <ShieldCheck className="size-3.5" />
                      {ADMIN_MUST_APPROVE}
                    </span>
                  )}
                  {undecided && openInJamie && (
                    <span className="ml-auto">
                      <OpenInJamie onOpen={openInJamie} />
                    </span>
                  )}
                  {canDecide && (
                    <span className="ml-auto flex items-center gap-1">
                      {canEdit && (
                        <Button size="sm" variant="ghost" className="h-7 text-muted-foreground hover:text-foreground" disabled={deciding !== null} onClick={() => { setNote(null); setEditing(true); }} data-testid="proposal-edit-btn">
                          <Pencil />
                          Edit
                        </Button>
                      )}
                      {accept === "accept" && (
                        <Button size="sm" variant="ghost" className="h-7 text-emerald-700 dark:text-emerald-300" disabled={deciding !== null} onClick={() => void decide("accept", mergeInlineEdits(editable, "docs", inlineDocsDraft))} data-testid="proposal-accept-btn">
                          {deciding === "accept" ? <Loader2 className="animate-spin" /> : status === "failed" ? <RotateCcw /> : <Check />}
                          {status === "failed" ? "Accept again" : (card?.actions?.accept ?? "Approve")}
                        </Button>
                      )}
                      {status === "pending" && (
                        <Button size="sm" variant="ghost" className="h-7 text-muted-foreground hover:text-foreground" disabled={deciding !== null} onClick={() => void decide("reject")} data-testid="proposal-reject-btn">
                          {deciding === "reject" ? <Loader2 className="animate-spin" /> : <X />}
                          {card?.actions?.reject ?? "Reject"}
                        </Button>
                      )}
                    </span>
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
