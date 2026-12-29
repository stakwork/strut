// Admin-only node-type (Schema) delete controls and explicit confirmation
// dialog. Fetches live deletion impact via `knowledge/schema-impact` and
// executes soft-delete or permanent purge via `knowledge/delete-schema`.
import { useCallback, useEffect, useState } from "react";
import { AlertCircle, AlertTriangle, Loader2, Trash2 } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useDeleteSchema, useSchemaImpact } from "../lib/read";
import {
  canConfirmSchemaDelete,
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

export function DeleteSchemaDialog({
  request,
  onOpenChange,
  onDeleted,
}: {
  request: DeleteSchemaRequest | null;
  onOpenChange: (open: boolean) => void;
  onDeleted?: (result: DeleteSchemaResult) => void;
}) {
  const [typedName, setTypedName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const impact = useSchemaImpact(request?.type ?? null, !!request);
  const del = useDeleteSchema();

  useEffect(() => {
    setTypedName("");
    setError(null);
  }, [request?.type, request?.mode]);

  if (!request) return null;

  const isPermanent = request.mode === "permanent";
  const guard = schemaDeleteGuard({ type: request.type, impact: impact.data });
  const blockedReason = isPermanent ? guard.permanentDeleteReason : guard.softDeleteReason;
  const canSubmit =
    !impact.isPending &&
    !del.isPending &&
    canConfirmSchemaDelete(request.mode, guard, typedName, request.type);

  const handleConfirm = async () => {
    setError(null);
    try {
      const res = await del.mutateAsync({
        type: request.type,
        mode: request.mode,
        ...(isPermanent ? { confirm_permanent: true } : {}),
      });
      onOpenChange(false);
      onDeleted?.(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Dialog open={!!request} onOpenChange={(open) => !del.isPending && onOpenChange(open)}>
      <DialogContent data-testid="delete-schema-dialog" data-mode={request.mode} data-schema-type={request.type}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 font-mono text-base">
            {isPermanent ? (
              <AlertTriangle className="size-4 shrink-0 text-destructive" />
            ) : (
              <Trash2 className="size-4 shrink-0 text-destructive" />
            )}
            <span>
              {isPermanent ? "Permanently delete" : "Soft delete"} {request.type}
            </span>
          </DialogTitle>
          <DialogDescription>
            {isPermanent
              ? `This permanently deletes the ${request.type} node type, all of its live and soft-deleted nodes, their incident edges, and their search vectors. This cannot be undone.`
              : `This tombstones the ${request.type} node type and soft-deletes all of its live nodes so they no longer appear in normal queries.`}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-xs">
          <div className="rounded-md border bg-muted/30 p-3" data-testid="delete-schema-impact">
            {impact.isPending ? (
              <p className="flex items-center gap-2 text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                Checking deletion impact…
              </p>
            ) : impact.isError ? (
              <p className="flex items-start gap-1.5 text-destructive">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                <span>{impact.error instanceof Error ? impact.error.message : String(impact.error)}</span>
              </p>
            ) : impact.data ? (
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5">
                <dt className="text-muted-foreground">Live nodes</dt>
                <dd className="text-right font-mono tabular-nums text-foreground">{impact.data.node_count.toLocaleString()}</dd>
                {(isPermanent || impact.data.deleted_node_count > 0) && (
                  <>
                    <dt className="text-muted-foreground">Already soft-deleted</dt>
                    <dd className="text-right font-mono tabular-nums text-foreground">{impact.data.deleted_node_count.toLocaleString()}</dd>
                  </>
                )}
                <dt className="text-muted-foreground">Incident edges</dt>
                <dd className="text-right font-mono tabular-nums text-foreground">{impact.data.edge_count.toLocaleString()}</dd>
                {impact.data.child_schemas.length > 0 && (
                  <>
                    <dt className="text-muted-foreground">Active child types</dt>
                    <dd className="text-right font-mono text-destructive">{impact.data.child_schemas.join(", ")}</dd>
                  </>
                )}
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

          {isPermanent && !blockedReason && (
            <div className="space-y-1.5">
              <label htmlFor="confirm-permanent-type-input" className="block text-xs text-muted-foreground">
                Type <span className="font-mono font-semibold text-foreground">{request.type}</span> to confirm permanent deletion
              </label>
              <Input
                id="confirm-permanent-type-input"
                value={typedName}
                onChange={(e) => setTypedName(e.target.value)}
                placeholder={request.type}
                autoComplete="off"
                disabled={del.isPending}
                className="font-mono text-xs"
                data-testid="confirm-permanent-type-input"
              />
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
            className="inline-flex items-center justify-center gap-1.5 rounded-md bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground hover:bg-destructive/90 disabled:cursor-not-allowed disabled:opacity-50"
            data-testid="confirm-delete-schema"
          >
            {del.isPending && <Loader2 className="size-3.5 animate-spin" />}
            {isPermanent ? "Permanently delete" : "Soft delete"}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Shared hook for opening the admin node-type deletion confirmation dialog. */
export function useDeleteSchemaDialog(onDeleted?: (result: DeleteSchemaResult) => void) {
  const [request, setRequest] = useState<DeleteSchemaRequest | null>(null);
  const requestDelete = useCallback((type: string, mode: DeleteSchemaMode) => {
    setRequest({ type, mode });
  }, []);
  const dialog = (
    <DeleteSchemaDialog
      request={request}
      onOpenChange={(open) => {
        if (!open) setRequest(null);
      }}
      onDeleted={onDeleted}
    />
  );
  return { requestDelete, dialog };
}
