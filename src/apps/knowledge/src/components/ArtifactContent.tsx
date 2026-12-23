// Artifact Design Style renderers for Markdown and JSON content from graph nodes.
import { useState, type ReactNode } from "react";
import { useHost } from "@strut/kit";
import { DocumentView, humanizeKey, readableText, type DocumentKind } from "strut/views";
import { cn } from "@/lib/utils";
import { isHttpUrl, isPlainObject, looksLikeMarkdown, parseJsonValue, uniformTableColumns } from "../lib/content";

const MAX_JSON_DEPTH = 5;

export function ArtifactMarkdown({
  text,
  kind = "markdown",
  compact = false,
  className,
}: {
  text: string;
  kind?: DocumentKind;
  compact?: boolean;
  className?: string;
}) {
  return (
    <DocumentView
      text={text}
      kind={kind}
      className={cn(
        "artifact-prose",
        compact && "artifact-prose-compact",
        "[&>div]:max-h-none [&>div]:overflow-visible [&>div]:border-0 [&>div]:p-0",
        className,
      )}
    />
  );
}

export function ArtifactJson({
  data,
  compact = false,
  className,
  "data-testid": testId = "artifact-json",
}: {
  data: Record<string, unknown> | unknown[];
  compact?: boolean;
  className?: string;
  "data-testid"?: string;
}) {
  const [raw, setRaw] = useState(false);

  return (
    <div
      className={cn("artifact-json relative", compact ? "px-3.5 py-2.5" : "px-4 py-3.5", className)}
      data-testid={testId}
    >
      <div className="mb-2 flex items-center justify-end">
        <button
          type="button"
          onClick={() => setRaw((v) => !v)}
          className="rounded-full bg-[var(--ads-pill)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--ads-grey)] transition-colors hover:text-[var(--ads-ink)]"
          data-testid="json-mode-toggle"
        >
          {raw ? "Formatted" : "Raw JSON"}
        </button>
      </div>
      {raw ? (
        <pre className="overflow-x-auto font-mono text-[12.5px] leading-[1.6] text-[var(--ads-ink)]" data-testid="json-raw">
          {JSON.stringify(data, null, 2)}
        </pre>
      ) : (
        <JsonNode value={data} depth={0} />
      )}
    </div>
  );
}

function Scalar({ value }: { value: unknown }) {
  const host = useHost();
  if (value === null || value === undefined || value === "") {
    return <span className="text-[var(--ads-soft)]">—</span>;
  }
  if (typeof value === "boolean") {
    return (
      <span className="inline-flex items-center rounded-full bg-[var(--ads-pill)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--ads-ink)]">
        {value ? "true" : "false"}
      </span>
    );
  }
  if (typeof value === "number") {
    return <span className="tabular-nums text-[var(--ads-ink)]">{Number.isFinite(value) ? String(value) : "—"}</span>;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (isHttpUrl(trimmed)) {
      return (
        <a
          href={trimmed}
          rel="noopener noreferrer"
          onClick={(e) => {
            e.preventDefault();
            void host.openLink(trimmed);
          }}
          className="break-all text-[var(--ads-accent)] hover:underline"
        >
          {trimmed}
        </a>
      );
    }
    return <span className="whitespace-pre-wrap break-words text-[var(--ads-ink)]">{value}</span>;
  }
  return <span className="break-words text-[var(--ads-ink)]">{String(value)}</span>;
}

function JsonNode({ value, depth }: { value: unknown; depth: number }): ReactNode {
  // Recursively unwrap JSON-encoded strings inside objects/arrays.
  if (typeof value === "string") {
    const nested = parseJsonValue(value);
    if (nested.ok && depth < MAX_JSON_DEPTH) {
      return <JsonNode value={nested.data} depth={depth + 1} />;
    }
    if (looksLikeMarkdown(value)) {
      return <ArtifactMarkdown text={value} compact />;
    }
    return <Scalar value={value} />;
  }

  if (value === null || value === undefined || typeof value !== "object") {
    return <Scalar value={value} />;
  }

  if (depth >= MAX_JSON_DEPTH) {
    return (
      <pre className="overflow-x-auto font-mono text-[12px] leading-relaxed text-[var(--ads-ink)]">
        {JSON.stringify(value, null, 2)}
      </pre>
    );
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-[var(--ads-soft)]">Empty list</span>;

    const cols = uniformTableColumns(value);
    if (cols) {
      return (
        <div className="overflow-x-auto">
          <table className="artifact-json-table">
            <thead>
              <tr>
                {cols.map((col) => (
                  <th key={col}>{humanizeKey(col, true)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {value.map((row, idx) => (
                <tr key={idx}>
                  {cols.map((col) => (
                    <td key={col}>
                      <Scalar value={(row as Record<string, unknown>)[col]} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }

    const allSimple = value.every(
      (item) =>
        typeof item === "number" ||
        typeof item === "boolean" ||
        (typeof item === "string" && item.length <= 60 && !item.includes("\n") && !parseJsonValue(item).ok),
    );
    if (allSimple) {
      return (
        <div className="flex flex-wrap gap-1.5">
          {value.map((item, idx) => (
            <span
              key={idx}
              className="inline-flex max-w-full items-center break-words rounded-full bg-[var(--ads-pill)] px-2.5 py-0.5 text-[12.5px] text-[var(--ads-ink)]"
            >
              <Scalar value={item} />
            </span>
          ))}
        </div>
      );
    }

    return (
      <ul className="space-y-2.5">
        {value.map((item, idx) => (
          <li
            key={idx}
            className={cn(idx > 0 && "border-t border-[var(--ads-line)] pt-2.5")}
          >
            <JsonNode value={item} depth={depth + 1} />
          </li>
        ))}
      </ul>
    );
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return <span className="text-[var(--ads-soft)]">Empty object</span>;

    return (
      <dl className="space-y-2">
        {entries.map(([k, v]) => {
          const parsed = parseJsonValue(v);
          const isComplex = parsed.ok || (typeof v === "string" && looksLikeMarkdown(v));
          return (
            <div
              key={k}
              className={cn(
                isComplex
                  ? "flex flex-col gap-1"
                  : "grid grid-cols-[minmax(110px,auto)_1fr] items-baseline gap-x-4 gap-y-0.5",
              )}
            >
              <dt className="text-[12.5px] font-medium text-[var(--ads-grey)]">{humanizeKey(k, true)}</dt>
              <dd className={cn("min-w-0", isComplex && "border-l-2 border-[var(--ads-line)] pl-3")}>
                <JsonNode value={v} depth={depth + 1} />
              </dd>
            </div>
          );
        })}
      </dl>
    );
  }

  return <Scalar value={value} />;
}

/** Render a single graph node attribute value using Artifact Design Style for JSON or Markdown, or clean sans-serif text. */
export function AttributeValue({ raw, fallback }: { raw: unknown; fallback: string }) {
  const parsed = parseJsonValue(raw);
  if (parsed.ok) {
    return <ArtifactJson data={parsed.data} compact data-testid="attribute-json" />;
  }
  if (typeof raw === "string" && looksLikeMarkdown(raw)) {
    return <ArtifactMarkdown text={raw} compact />;
  }
  const formatted = readableText(fallback, { multiline: true });
  return (
    <span className="artifact-surface whitespace-pre-wrap break-words text-[13.5px] leading-relaxed text-[var(--ads-ink)]">
      {formatted || fallback}
    </span>
  );
}
