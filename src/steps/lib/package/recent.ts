import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { repoAddress } from "../../../packages/origin.js";
import { recentOutput } from "../context/recent.js";

/**
 * The `Recent Packages` page of Recent Work (plans/recent-work.md §5): the
 * packages on this server, each with the door it came in by, whether it is
 * edited here and the repository it is opened from — so a message naming a
 * package, or its repository, is matched to it before anything is checked
 * out (the `Packages` page says what to do then). The ones opened as a repo
 * or edited here first, then the rest, by name.
 */
export default defineStep({
  type: "package/recent",
  description:
    "The packages on this server you most likely mean: { items: [{ name (publisher/name), what (where it comes from — repo <address>, opened here; installed from <source>; kept up to date by a subscription —, what is edited here, its version) }] }, " +
    "the ones opened as a repo or edited here first, then by name. A change to any of them is made here (the `Packages` page).",
  effect: "read",
  input: z.object({}),
  output: recentOutput,
  async run(_cfg, ctx: StepContext<StrutCapabilities>) {
    const list = ctx.services?.packages?.list;
    if (!list) return { items: [] };
    const rows = (await list()).map((p) => {
      const from =
        p.repo ? `repo ${repoAddress(p.repo)}, opened here` : p.door === "distro" ? "kept up to date by a subscription" : p.source ? `installed from ${p.source}` : "installed";
      const edited = p.edited.length ? `${p.edited.length} edited here (${p.edited.slice(0, 3).map((i) => i.name.slice(p.package.length + 1)).join(", ")}${p.edited.length > 3 ? ", …" : ""})` : "";
      return { p, first: !!p.repo || p.edited.length > 0, item: { name: p.package, what: [from, edited, p.version ? `v${p.version}` : ""].filter(Boolean).join("; ") } };
    });
    rows.sort((x, y) => Number(y.first) - Number(x.first) || x.p.package.localeCompare(y.p.package));
    return { items: rows.map((r) => r.item) };
  },
});
