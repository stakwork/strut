// Shared attribute editor and Create Node panel for strut/knowledge.
// Never uses <form> (the app frame is sandboxed without allow-forms).
import { useEffect, useMemo, useState } from "react";
import { AlertCircle, Loader2, X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  attrLabel,
  buildCreateData,
  editableFields,
  initialDraft,
  type AttributeField,
  type TypeSchema,
} from "../lib/attributes";
import { useCreateNode } from "../lib/read";
import { Dot, type Picked } from "./bits";

export interface AttributeInputsProps {
  fields: readonly AttributeField[];
  draft: Record<string, string>;
  onChange: (name: string, value: string) => void;
  disabled?: boolean;
}

const textareaCls =
  "w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-xs placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50";

const selectCls =
  "flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50";

export function AttributeInputs({ fields, draft, onChange, disabled }: AttributeInputsProps) {
  return (
    <div className="space-y-3" data-testid="attribute-inputs">
      {fields.map((f) => {
        const val = draft[f.name] ?? "";
        const id = `attr-${f.name}`;
        return (
          <div key={f.name} className="space-y-1">
            <label htmlFor={id} className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <span>{attrLabel(f.name)}</span>
              {f.required && <span className="text-destructive" title="Required">*</span>}
              <span className="ml-auto font-mono text-[11px] font-normal text-muted-foreground">{f.base}</span>
            </label>
            {f.base === "boolean" ? (
              <select
                id={id}
                value={val}
                disabled={disabled}
                onChange={(e) => onChange(f.name, e.target.value)}
                className={selectCls}
                data-testid={`field-${f.name}`}
              >
                {!f.required && <option value="">—</option>}
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            ) : f.multiline ? (
              <textarea
                id={id}
                value={val}
                disabled={disabled}
                rows={f.multiline === "long" ? 10 : 3}
                onChange={(e) => onChange(f.name, e.target.value)}
                placeholder={f.name === "docs" ? "Markdown…" : undefined}
                className={cn(textareaCls, f.multiline === "long" && "font-mono text-xs leading-relaxed")}
                data-testid={`field-${f.name}`}
              />
            ) : (
              <Input
                id={id}
                type={f.base === "int" || f.base === "float" ? "number" : "text"}
                step={f.base === "int" ? "1" : f.base === "float" ? "any" : undefined}
                value={val}
                disabled={disabled}
                onChange={(e) => onChange(f.name, e.target.value)}
                placeholder={f.base === "list" ? "Comma-separated values" : f.base === "datetime" ? "YYYY-MM-DDTHH:MM:SSZ" : undefined}
                data-testid={`field-${f.name}`}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export interface CreateNodePanelProps {
  schemas: readonly TypeSchema[];
  defaultType?: string;
  onCreated: (node: Picked) => void;
  onClose: () => void;
}

export function CreateNodePanel({ schemas, defaultType, onCreated, onClose }: CreateNodePanelProps) {
  const initial = useMemo(() => {
    if (defaultType && schemas.some((s) => s.type === defaultType)) return defaultType;
    return schemas[0]?.type ?? "Concept";
  }, [schemas, defaultType]);

  const [nodeType, setNodeType] = useState(initial);
  const schema = useMemo(() => schemas.find((s) => s.type === nodeType), [schemas, nodeType]);
  const fields = useMemo(() => editableFields(schema, {}, "create"), [schema]);
  const [draft, setDraft] = useState<Record<string, string>>(() => initialDraft(fields));
  const [error, setError] = useState<string | null>(null);
  const create = useCreateNode();

  useEffect(() => {
    setDraft(initialDraft(fields));
    setError(null);
  }, [nodeType, fields]);

  const submit = async () => {
    setError(null);
    const built = buildCreateData(fields, draft);
    if ("error" in built) {
      setError(built.error);
      return;
    }
    try {
      const res = await create.mutateAsync({ node_type: nodeType, node_data: built.node_data });
      const name =
        typeof built.node_data["name"] === "string" && built.node_data["name"].trim()
          ? built.node_data["name"].trim()
          : res.ref_id.slice(0, 8);
      onCreated({ ref_id: res.ref_id, node_type: nodeType, name });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <article className="flex h-full flex-col" data-testid="create-node-panel">
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <Dot type={nodeType} />
        <h2 className="text-sm font-semibold">New node</h2>
        <span className="flex-1" />
        <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-muted-foreground hover:text-foreground">
          <X className="size-4" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
          <div className="space-y-1">
            <label htmlFor="create-node-type" className="text-xs font-medium text-foreground">
              Type
            </label>
            <select
              id="create-node-type"
              value={nodeType}
              disabled={create.isPending}
              onChange={(e) => setNodeType(e.target.value)}
              className={selectCls}
              data-testid="create-node-type"
            >
              {schemas.map((s) => (
                <option key={s.type} value={s.type}>
                  {s.type}
                </option>
              ))}
            </select>
            {schema?.description && <p className="text-xs text-muted-foreground">{schema.description}</p>}
          </div>

          <AttributeInputs
            fields={fields}
            draft={draft}
            disabled={create.isPending}
            onChange={(name, value) => setDraft((prev) => ({ ...prev, [name]: value }))}
          />

          {error && (
            <p className="flex items-start gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive" data-testid="create-node-error">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>{error}</span>
            </p>
          )}
        </div>
      </div>
      <div className="flex items-center justify-end gap-2 border-t px-4 py-2.5">
        <button
          type="button"
          onClick={onClose}
          disabled={create.isPending}
          className="rounded-md border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={create.isPending}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          data-testid="create-node-submit"
        >
          {create.isPending && <Loader2 className="size-3.5 animate-spin" />}
          Create
        </button>
      </div>
    </article>
  );
}
