// Tinted link object block for web URLs in chat messages (mirroring Peel's
// LinkObjectBlock): globe, honest hostname, the link's label or its shortened
// path, copy link button, open-in-sidebar button, and open-in-tab button.
// Drawn from the link alone: a model wrote the address, so nothing asks its
// site for a title or an icon before the person clicks.
import { useEffect, useState } from "react";
import { ArrowUpRight, Check, Copy, Globe, PanelRight } from "lucide-react";
import { useHost } from "@strut/kit";
import { displayHost, fallbackPath, shortenedTitle, sidebarLinkHref } from "../lib/link-metadata";
import { copyText } from "./bits";

export function LinkObjectBlock({ url, customLabel }: { url: URL; customLabel?: string | null }) {
  const host = useHost();
  const href = url.href;
  const hostname = displayHost(url);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [href]);

  const shownTitle = customLabel ? shortenedTitle(customLabel, 44) : fallbackPath(url);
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
        <Globe className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="jamie-link-block-host">{hostname}</span>
        {shownTitle && (
          <>
            <span className="text-muted-foreground/60" aria-hidden>·</span>
            <span className={customLabel ? "jamie-link-block-title" : "jamie-link-block-title is-fallback"}>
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
