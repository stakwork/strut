// A reply's markdown, drawn in the bubble (Hive's `MarkdownRenderer`): no
// box of its own — a deliverable's file is DocumentView's — and every link
// opened through the host (`ui/open-link`): the page has no navigation.
import { isValidElement, useMemo, type ReactElement, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { useHost } from "@strut/kit";
import { cn } from "@/lib/utils";
import { appLinkUrl, peelLinkOr } from "../lib/embed";
import { isRawUrlLabel, webUrlOf } from "../lib/link-metadata";
import { useJamieSlots } from "./embed-slots";
import { CopyButton } from "./bits";
import { LinkObjectBlock } from "./LinkObjectBlock";

function plainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plainText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return plainText(node.props?.children);
  return "";
}

const PROSE =
  "leading-relaxed break-words [&_a]:underline [&_a]:underline-offset-2 [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground " +
  "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:text-[0.9em] [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre_code]:bg-transparent [&_pre_code]:p-0 " +
  "[&_h1]:mt-3 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:mt-3 [&_h2]:font-semibold [&_h3]:mt-2 [&_h3]:font-medium " +
  "[&_ol]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:my-1 [&_ul]:list-disc [&_ul]:pl-5 [&_li]:my-0.5 [&_p]:my-1.5 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 " +
  "[&_table]:my-2 [&_table]:w-full [&_table]:text-xs [&_td]:border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_hr]:my-3";

function extractFencedCode(children: unknown): { language: string; code: string } | null {
  const child = Array.isArray(children) ? children[0] : children;
  if (!isValidElement(child)) return null;
  const props = (child as ReactElement<{ className?: string; children?: ReactNode }>).props;
  const cls = typeof props?.className === "string" ? props.className : "";
  const match = /language-([^\s]+)/.exec(cls);
  const code = plainText(props?.children);
  return { language: match?.[1] ?? "", code: code.replace(/\n$/, "") };
}

const linkUrl = (url: string) => peelLinkOr(url, defaultUrlTransform);

export function Markdown({ text, className }: { text: string; className?: string }) {
  const host = useHost();
  const { renderCodeBlock, renderLink } = useJamieSlots();
  const components = useMemo(
    (): Components => ({
      a: ({ node: _n, children, href: raw, ...rest }) => {
        // An app reads its own kind of link (`canvas://…`); drawn here, one
        // that is no web, mail or Peel address goes nowhere, as ever.
        const href = raw === undefined ? undefined : linkUrl(raw);
        const defaultOpen = () => {
          if (href) void host.openLink(href);
        };
        if (renderLink && raw) {
          const custom = renderLink({ href: raw, children, defaultOpen });
          if (custom !== null && custom !== undefined) return <>{custom}</>;
        }
        const webUrl = webUrlOf(href);
        if (webUrl) {
          const text = plainText(children).trim();
          const customLabel = text && !isRawUrlLabel(text, webUrl.href) && !isRawUrlLabel(text, raw ?? "") ? text : null;
          return <LinkObjectBlock url={webUrl} customLabel={customLabel} />;
        }
        return (
          <a
            {...rest}
            href={href}
            rel="noopener noreferrer"
            onClick={(e) => {
              e.preventDefault();
              defaultOpen();
            }}
          >
            {children}
          </a>
        );
      },
      pre: ({ node: _n, children, className: preClassName, ...rest }) => {
        const fenced = extractFencedCode(children);
        if (renderCodeBlock && fenced) {
          const custom = renderCodeBlock(fenced);
          if (custom !== null && custom !== undefined) return <>{custom}</>;
        }
        const code = (fenced ? fenced.code : plainText(children)).replace(/\n$/, "");
        const hasCode = code.trim().length > 0;
        return (
          <div className="relative my-2" data-testid="code-block">
            <pre {...rest} className={cn("p-2", hasCode && "pr-9", preClassName)}>
              {children}
            </pre>
            {hasCode && (
              <CopyButton
                text={code}
                label="Copy code"
                className="absolute right-1.5 top-1.5 bg-muted/80 hover:bg-background/70"
              />
            )}
          </div>
        );
      },
    }),
    [host, renderCodeBlock, renderLink],
  );
  return (
    <div className={cn(PROSE, "text-sm", className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={renderLink ? appLinkUrl : linkUrl}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
