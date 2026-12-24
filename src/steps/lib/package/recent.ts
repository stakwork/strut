import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { followedFrom, repoAddress } from "../../../packages/origin.js";
import { recentOutput } from "../context/recent.js";

/**
 * The `Recent Packages` page of Recent Work (plans/recent-work.md §5): the
 * packages on this server, each with the door it came in by, whether it is
 * edited here and the repository it is opened from — so a message naming a
 * package, or its repository, is matched to it before anything is checked
 * out (the `Packages` page says what to do then). The ones opened as a repo
 * or edited here first, then the rest, by name. Its first line is this
 * server's publisher name, which a new package is named under.
 */
export default defineStep({
  type: "package/recent",
  description:
    "This server's publisher name (the first item: a new package is named under it), then the packages on this server you most likely mean: { items: [{ name (publisher/name), what (where it comes from — repo <address>, opened here; installed from <source>; followed from <address> (<branch>), which a subscription keeps up to date; the team's, from <peer>, which package/commit sends back to; kept here, which package/commit releases here —, what is edited here, what a teammate's change set aside, its version) }] }, " +
    "the ones opened as a repo or edited here first, then by name. How a change to one is made is the `Packages` page's: a followed one's is a code change in that repository.",
  effect: "read",
  input: z.object({}),
  output: recentOutput,
  async run(_cfg, ctx: StepContext<StrutCapabilities>) {
    const list = ctx.services?.packages?.list;
    if (!list) return { items: [] };
    const rows = (await list()).map((p) => {
      const from = p.repo
        ? `repo ${repoAddress(p.repo)}, opened here`
        : p.team
          ? `the team's, from ${p.team}`
          : p.here
            ? "kept here"
          : p.door === "distro"
            ? p.follows ? `followed from ${followedFrom(p.follows)}` : "followed"
          : p.source ? `installed from ${p.source}` : "installed";
      const edited = p.edited.length ? `${p.edited.length} edited here (${p.edited.slice(0, 3).map((i) => i.name.slice(p.package.length + 1)).join(", ")}${p.edited.length > 3 ? ", …" : ""})` : "";
      const aside = p.setAside?.length ? `${p.setAside.length} set aside by the team's change (${p.setAside.slice(0, 3).map((i) => i.name.slice(p.package.length + 1) || i.name).join(", ")}${p.setAside.length > 3 ? ", …" : ""})` : "";
      return { p, first: !!p.repo || p.edited.length > 0 || !!aside, item: { name: p.package, what: [from, edited, aside, p.version ? `v${p.version}` : ""].filter(Boolean).join("; ") } };
    });
    rows.sort((x, y) => Number(y.first) - Number(x.first) || x.p.package.localeCompare(y.p.package));
    const name = await ctx.services?.packages?.publisherName?.().catch(() => undefined);
    const publisher = name
      ? { name: `${name}/…`, what: `this server's publisher name: a new package is named under it (${name}/<package>/<item>)` }
      : { name: "no publisher name", what: "this server has none yet: an admin names it (Publishing) before a package is released here" };
    return { total: rows.length, items: [...(ctx.services?.packages?.publisherName ? [publisher] : []), ...rows.map((r) => r.item)] };
  },
});
