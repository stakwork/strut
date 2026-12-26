// Tinted link object block for web URLs in chat messages (mirroring Peel's
// LinkObjectBlock): favicon (with globe fallback), honest hostname, shortened
// page title or path, copy link button, open-in-sidebar button, and open-in-tab
// button.
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Check, Copy, Globe, PanelRight } from "lucide-react";
import { useHost, useStrutClient } from "@strut/kit";
import { displayHost, fallbackPath, shortenedTitle, sidebarLinkHref } from "../lib/link-metadata";
import { copyText } from "./bits";

interface LinkPreviewResult {
  url: string;
  host: string;
  title: string | null;
  description: string | null;
  favicon: string | null;
  frameable: boolean;
}

export function LinkObjectBlock({ url, customLabel }: { url: URL; customLabel?: string | null }) {
  const host = useHost();
  const client = useStrutClient();
  const href = url.href;
  const hostname = displayHost(url);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [href]);

  const { data } = useQuery({
    queryKey: ["jamie", "link-preview", href] as const,
    queryFn: async (): Promise<LinkPreviewResult | null> => {
      try {
        return await client.run<LinkPreviewResult>("http/link-preview", { url: href });
      } catch {
        return null;
      }
    },
    staleTime: Infinity,
    gcTime: 30 * 60 * 1000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const rawTitle = customLabel || data?.title || fallbackPath(url);
  const shownTitle = rawTitle ? shortenedTitle(rawTitle, 44) : null;
  const isFallbackPath = !customLabel && !data?.title && !!shownTitle;
  const favicon = data?.favicon && data.favicon.startsWith("data:image/") ? data.favicon : null;
  const tooltip = shownTitle ? `${hostname} — ${shownTitle}` : hostname;

  const openSidebar = () => {
    void host.openLink(sidebarLinkHref(href));
  };

  const openTab = () => {
    void host.openLink(href);
  };

  const copyLink = () => {
    void copyText(href).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <span className="jamie-link-block" data-link-block={href}>
      <button
        type="button"
        className="jamie-link-block-main"
        title={tooltip}
        aria-label={`Open ${hostname} in sidebar`}
        onClick={openSidebar}
      >
        {favicon ? (
          <img
            src={favicon}
            alt=""
            className="size-3.5 shrink-0 rounded-[3px] object-contain"
          />
        ) : (
          <Globe className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <span className="jamie-link-block-host">{hostname}</span>
        {shownTitle && (
          <>
            <span className="text-muted-foreground/60" aria-hidden>·</span>
            <span className={isFallbackPath ? "jamie-link-block-title is-fallback" : "jamie-link-block-title"}>
              {shownTitle}
            </span>
          </>
        )}
      </button>
      <span className="jamie-link-block-divider" aria-hidden />
      <span className="jamie-link-block-actions">
        <button
          type="button"
          className="jamie-link-block-btn"
          title={copied ? "Copied" : "Copy link"}
          aria-label={copied ? "Copied" : `Copy ${hostname} link`}
          onClick={copyLink}
        >
          {copied ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-3" />}
        </button>
        <button
          type="button"
          className="jamie-link-block-btn"
          title="Open in sidebar"
          aria-label={`Open ${hostname} in sidebar`}
          onClick={openSidebar}
        >
          <PanelRight className="size-3" />
        </button>
        <button
          type="button"
          className="jamie-link-block-btn"
          title="Open in browser tab"
          aria-label={`Open ${hostname} in browser tab`}
          onClick={openTab}
        >
          <ArrowUpRight className="size-3.5" />
        </button>
      </span>
    </span>
  );
}
