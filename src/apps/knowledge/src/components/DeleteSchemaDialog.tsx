// Admin-only node-type (Schema) delete controls and explicit confirmation
// dialog. Fetches live deletion impact via `knowledge/schema-impact` and
// executes soft-delete or permanent purge via `knowledge/delete-schema`.
import { useCallback, useEffect, useState } from "react";
import { AlertCircle, AlertTriangle, Loader2, RefreshCw, Trash2 } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useDeleteSchema, useSchemaImpact } from "../lib/read";
import {
  canConfirmSchemaDelete,
  DELETE_MODE_COPY,
  formatSchemaDeleteError,
  schemaDeleteGuard,
  type DeleteSchemaMode,
  type DeleteSchemaResult,
  type SchemaDeleteGuard,
} from "../lib/schema-delete";

export interface DeleteSchemaRequest {
  type: string;
  mode: DeleteSchemaMode;
}

export function SchemaDeleteControls({
  type,
  guard,
  onRequest,
  compact = false,
  className,
}: {
  type: string;
  guard: SchemaDeleteGuard;
  onRequest: (type: string, mode: DeleteSchemaMode) => void;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn("space-y-1.5", className)}
      data-testid={compact ? "type-header-delete-controls" : "ontology-schema-delete-controls"}
      data-schema-type={type}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => onRequest(type, "soft")}
          disabled={!guard.canSoftDelete}
          title={guard.softDeleteReason ?? `Soft delete ${type}`}
          className={cn(
            "inline-flex items-center gap-1 rounded border font-medium transition-colors",
            compact ? "px-2 py-0.5 text-[11px]" : "px-2.5 py-1 text-xs",
            guard.canSoftDelete
              ? "border-border text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
              : "cursor-not-allowed border-border/60 text-muted-foreground/50",
          )}
          data-testid="soft-delete-schema"
        >
          <Trash2 className="size-3" />
          Soft delete
        </button>
        <button
          type="button"
          onClick={() => onRequest(type, "permanent")}
          disabled={!guard.canPermanentDelete}
          title={guard.permanentDeleteReason ?? `Permanently delete ${type}`}
          className={cn(
            "inline-flex items-center gap-1 rounded border font-medium transition-colors",
            compact ? "px-2 py-0.5 text-[11px]" : "px-2.5 py-1 text-xs",
            guard.canPermanentDelete
              ? "border-destructive/40 bg-destructive/5 text-destructive hover:bg-destructive/15"
              : "cursor-not-allowed border-border/60 text-muted-foreground/50",
          )}
          data-testid="permanent-delete-schema"
        >
          <AlertTriangle className="size-3" />
          Permanently delete
        </button>
      </div>
      {guard.disabledReason && (
        <p className="text-[11px] leading-snug text-muted-foreground" data-testid="schema-delete-disabled-reason">
          {guard.disabledReason}
        </p>
      )}
    </div>
  );
}

export function DeleteNodeTypeDialog({
  request,
  onOpenChange,
  onDeleted,
}: {
  request: DeleteSchemaRequest | null;
  onOpenChange: (open: boolean) => void;
  onDeleted?: (result: DeleteSchemaResult) => void;
}) {
  const [mode, setMode] = useState<DeleteSchemaMode>(request?.mode ?? "soft");
  const [typedName, setTypedName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const impact = useSchemaImpact(request?.type ?? null, !!request);
  const del = useDeleteSchema();

  useEffect(() => {
    if (request) setMode(request.mode);
    setTypedName("");
    setError(null);
  }, [request?.type, request?.mode]);

  if (!request) return null;

  const isPermanent = mode === "permanent";
  const copy = DELETE_MODE_COPY[mode];
  const guard = schemaDeleteGuard({ type: request.type, impact: impact.data });
  const blockedReason = isPermanent ? guard.permanentDeleteReason : guard.softDeleteReason;
  const impactReady = !impact.isPending && !impact.isError && !!impact.data;
  const trimmedName = typedName.trim();
  const hasMismatch = trimmedName.length > 0 && trimmedName !== request.type;
  const canSubmit =
    impactReady &&
    !del.isPending &&
    canConfirmSchemaDelete(mode, guard, typedName, request.type);

  const selectMode = (next: DeleteSchemaMode) => {
    if (del.isPending || next === mode) return;
    setMode(next);
    setError(null);
  };

  const handleConfirm = async () => {
    if (!canSubmit) return;
    setError(null);
    try {
      const res = await del.mutateAsync({
        type: request.type,
        mode,
        ...(isPermanent ? { confirm_permanent: true } : {}),
      });
      onOpenChange(false);
      onDeleted?.(res);
    } catch (e) {
      setError(formatSchemaDeleteError(e));
    }
  };

  return (
    <Dialog open={!!request} onOpenChange={(open) => !del.isPending && onOpenChange(open)}>
      <DialogContent data-testid="delete-schema-dialog" data-mode={mode} data-schema-type={request.type}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 font-mono text-base">
            {isPermanent ? (
              <AlertTriangle className="size-4 shrink-0 text-destructive" />
            ) : (
              <Trash2 className="size-4 shrink-0 text-amber-600 dark:text-amber-500" />
            )}
            <span>
              {copy.action} {request.type}
            </span>
          </DialogTitle>
          <DialogDescription>{copy.summary}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-xs">
          {/* Contrast Soft Delete (recoverable tombstone) vs Permanent Delete (irreversible purge) */}
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Deletion mode" data-testid="delete-mode-contrast">
            {(["soft", "permanent"] as const).map((m) => {
              const info = DELETE_MODE_COPY[m];
              const selected = mode === m;
              const modeBlocked = m === "soft" ? !guard.canSoftDelete : !guard.canPermanentDelete;
              const disabled = del.isPending || (impactReady && modeBlocked);
              return (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={disabled}
                  onClick={() => selectMode(m)}
                  data-testid={`delete-mode-${m}`}
                  className={cn(
                    "flex flex-col items-start gap-1 rounded-md border p-2.5 text-left transition-colors",
                    selected && m === "permanent"
                      ? "border-destructive bg-destructive/10 text-foreground"
                      : selected && m === "soft"
                        ? "border-amber-500/70 bg-amber-500/10 text-foreground"
                        : "border-border bg-background text-muted-foreground hover:bg-muted/40",
                    disabled && "cursor-not-allowed opacity-50",
                  )}
                >
                  <span className="flex w-full items-center justify-between gap-1">
                    <span className="font-medium text-foreground">{info.label}</span>
                    <span
                      className={cn(
                        "rounded px-1.5 py-0.5 text-[10px] font-medium",
                        m === "permanent"
                          ? "bg-destructive/15 text-destructive"
                          : "bg-amber-500/15 text-amber-700 dark:text-amber-400",
                      )}
                    >
                      {info.badge}
                    </span>
                  </span>
                  <span className="text-[11px] leading-snug text-muted-foreground">{info.summary}</span>
                </button>
              );
            })}
          </div>

          {/* Live impact summary */}
          <div className="rounded-md border bg-muted/30 p-3" data-testid="delete-schema-impact">
            {impact.isPending ? (
              <p className="flex items-center gap-2 text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                Checking live deletion impact…
              </p>
            ) : impact.isError ? (
              <div className="flex items-start justify-between gap-2 text-destructive">
                <p className="flex items-start gap-1.5">
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                  <span>{formatSchemaDeleteError(impact.error)}</span>
                </p>
                <button
                  type="button"
                  onClick={() => void impact.refetch()}
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-destructive/40 px-2 py-0.5 text-[11px] font-medium text-destructive hover:bg-destructive/10"
                  data-testid="retry-schema-impact"
                >
                  <RefreshCw className="size-3" />
                  Retry
                </button>
              </div>
            ) : impact.data ? (
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5">
                <dt className="text-muted-foreground">Live nodes</dt>
                <dd className="text-right font-mono tabular-nums text-foreground" data-testid="impact-node-count">
                  {impact.data.node_count.toLocaleString()}
                </dd>
                {(isPermanent || impact.data.deleted_node_count > 0) && (
                  <>
                    <dt className="text-muted-foreground">Already soft-deleted</dt>
                    <dd className="text-right font-mono tabular-nums text-foreground" data-testid="impact-deleted-node-count">
                      {impact.data.deleted_node_count.toLocaleString()}
                    </dd>
                  </>
                )}
                <dt className="text-muted-foreground">Incident edges</dt>
                <dd className="text-right font-mono tabular-nums text-foreground" data-testid="impact-edge-count">
                  {impact.data.edge_count.toLocaleString()}
                </dd>
                <dt className="text-muted-foreground">Active child types</dt>
                <dd
                  className={cn(
                    "text-right font-mono",
                    impact.data.child_schemas.length > 0 ? "text-destructive" : "text-muted-foreground",
                  )}
                  data-testid="impact-child-schemas"
                >
                  {impact.data.child_schemas.length > 0 ? impact.data.child_schemas.join(", ") : "None"}
                </dd>
              </dl>
            ) : null}
          </div>

          {blockedReason && (
            <p
              className="flex items-start gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive"
              data-testid="delete-schema-blocked"
            >
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>{blockedReason}</span>
            </p>
          )}

          {!blockedReason && !impact.isError && (
            <div className="space-y-1.5">
              <label htmlFor="confirm-type-name-input" className="block text-xs text-muted-foreground">
                Type <span className="font-mono font-semibold text-foreground">{request.type}</span> to confirm{" "}
                {isPermanent ? "permanent deletion" : "soft deletion"}
              </label>
              <Input
                id="confirm-type-name-input"
                value={typedName}
                onChange={(e) => setTypedName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && canSubmit) {
                    e.preventDefault();
                    void handleConfirm();
                  }
                }}
                placeholder={request.type}
                autoComplete="off"
                disabled={impact.isPending || del.isPending}
                aria-invalid={hasMismatch}
                className="font-mono text-xs"
                data-testid="confirm-type-name-input"
              />
              {hasMismatch && (
                <p className="text-[11px] text-destructive" data-testid="confirm-type-name-mismatch">
                  Must match <span className="font-mono font-medium">{request.type}</span> exactly (case-sensitive).
                </p>
              )}
            </div>
          )}

          {error && (
            <p
              className="flex items-start gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive"
              data-testid="delete-schema-error"
            >
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>{error}</span>
            </p>
          )}
        </div>

        <DialogFooter>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            disabled={del.isPending}
            className="rounded-md border bg-background px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
            data-testid="cancel-delete-schema"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleConfirm()}
            disabled={!canSubmit}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50",
              isPermanent
                ? "bg-destructive text-destructive-foreground hover:bg-destructive/90"
                : "bg-amber-600 text-white hover:bg-amber-600/90 dark:bg-amber-600 dark:hover:bg-amber-500",
            )}
            data-testid="confirm-delete-schema"
          >
            {del.isPending && <Loader2 className="size-3.5 animate-spin" />}
            {copy.action}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export const DeleteSchemaDialog = DeleteNodeTypeDialog;

/** Shared hook for opening the admin node-type deletion confirmation dialog. */
export function useDeleteSchemaDialog(onDeleted?: (result: DeleteSchemaResult) => void) {
  const [request, setRequest] = useState<DeleteSchemaRequest | null>(null);
  const requestDelete = useCallback((type: string, mode: DeleteSchemaMode) => {
    setRequest({ type, mode });
  }, []);
  const dialog = (
    <DeleteNodeTypeDialog
      request={request}
      onOpenChange={(open) => {
        if (!open) setRequest(null);
      }}
      onDeleted={onDeleted}
    />
  );
  return { requestDelete, dialog };
}
