// Stakwork (`strut/workers`, plans/human-steps.md §9, specs/API.md §14.15):
// the task store's staff routes as an admin app. Sidebar navigation organized
// by Overview, Workers, Customers, Task Types (with each type's Answers,
// Settings, and Tests), Payments, and a separate Support chat tab.
// Every place is deep-linkable (`?input=tab=…`, `type=`, `customer=`, `worker=`,
// `task=`, `group=`, `test=`, `run=`, `payout=`, `tab=support&worker=`).
import { useEffect, useMemo, useState, type ComponentType } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Building2,
  Layers,
  LayoutDashboard,
  Menu,
  MessageSquare,
  RefreshCw,
  UserPlus,
  Users,
  Wallet,
  X,
} from "lucide-react";
import { useAppLink, useChannel, useHost, useNames, useSql, useStrutClient, useToolInput } from "@strut/kit";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { NAV, NAV_LABELS, inputOf, navOf, placeOf, shownOf, testsAnswerOf, toReviewOf, type NavTab, type Place } from "./lib/view";
import type { CustomerView, TaskStats, TaskType, Test, TypeShare, Worker } from "./lib/types";
import { Count, ErrorLine } from "./components/bits";
import { Overview } from "./components/Overview";
import { Answers } from "./components/Answers";
import { InvitePanel } from "./components/Share";
import { Types } from "./components/Types";
import { Workers } from "./components/Workers";
import { Customers } from "./components/Customers";
import { Tests } from "./components/Tests";
import { Payouts } from "./components/Payouts";
import { Support } from "./components/Support";
import { COUNTS_SQL, SUPPORT_CHANNEL, SUPPORT_REFETCH_MS } from "./lib/support";

const NAV_ICONS: Record<NavTab, ComponentType<{ className?: string }>> = {
  queue: LayoutDashboard,
  workers: Users,
  customers: Building2,
  types: Layers,
  payouts: Wallet,
  support: MessageSquare,
};

export default function App() {
  const client = useStrutClient();
  const qc = useQueryClient();
  const host = useHost();
  const link = useAppLink();
  const input = useToolInput<Record<string, string>>();
  const [place, setPlace] = useState<Place>(() => placeOf(input));
  const [menuOpen, setMenuOpen] = useState(false);

  // A link opened from outside (the run overview's task, a host's address bar).
  useEffect(() => setPlace(placeOf(input)), [JSON.stringify(input ?? {})]);

  const go = (p: Place) => {
    setPlace(p);
    setMenuOpen(false);
    // Each move goes back to the host, so its address bar follows (§9.1).
    if (host.connected) void host.openLink(link(inputOf(p))).catch(() => {});
  };

  const types = useQuery({ queryKey: ["staff", "types"], queryFn: () => client.run<{ types: TaskType[]; tasks?: TypeShare }>("staff/types", {}) });
  const workers = useQuery({ queryKey: ["staff", "workers"], queryFn: () => client.run<{ workers: Worker[] }>("staff/workers", {}) });
  const customers = useQuery({ queryKey: ["staff", "customers"], queryFn: () => client.run<{ customers: CustomerView[] }>("staff/customers", {}), retry: false });
  // Their names (plans/people-and-hosts.md §1), asked once for the list;
  // each worker carries theirs for `whoOf`, after the staff's own note.
  const names = useNames(workers.data?.workers.map((w) => w.actor)).data;
  const listed = useMemo(() => workers.data?.workers.map((w) => (names?.[w.actor] ? { ...w, name: names[w.actor] } : w)), [workers.data, names]);
  // Whether the test routes answer here (item 4): the Tests tab's own read.
  const tests = useQuery({ queryKey: ["staff", "tests", "all"], queryFn: () => client.run<{ tests: Test[] }>("staff/tests", {}) });
  // Whether any workflow named a group (`task/reply`'s `group`).
  const groups = useQuery({ queryKey: ["staff", "groups", "any"], queryFn: () => client.run<{ groups: unknown[] }>("staff/groups", { limit: 1 }), retry: false });
  // Whether the payout routes answer here (item 5b): the Payments tab's own read.
  const payouts = useQuery({ queryKey: ["staff", "payouts", "any"], queryFn: () => client.run("staff/payouts", { limit: 1 }) });
  // Support (plans/people-and-hosts.md §5): its tables are this app's own SQLite.
  const wallet = useQuery({
    queryKey: ["staff", "wallet"],
    queryFn: () => client.run<{ wallet?: { provider?: string | null; messages?: boolean } }>("earnings/read", { wallet: true, days: 1 }),
    retry: false,
    staleTime: Infinity,
  });
  const counts = useSql<{ conversations: number; unread: number }>(COUNTS_SQL, undefined, { refetchInterval: SUPPORT_REFETCH_MS });
  const supportAnswer = wallet.data?.wallet?.messages === true || (counts.data?.rows[0]?.conversations ?? 0) > 0 ? "yes" : "no";
  const shown = useMemo(
    () =>
      shownOf({
        types: types.data?.types,
        workers: listed,
        testsAnswer: testsAnswerOf(tests),
        payoutsAnswer: testsAnswerOf(payouts),
        supportAnswer,
        customersAnswer: testsAnswerOf(customers),
      }),
    [types.data, listed, tests.data, tests.error, payouts.data, payouts.error, supportAnswer, customers.data, customers.error],
  );
  // Joined whatever tab is open: a worker signing up with an invite says
  // `invites` here, and the Share block and Workers tab read them again.
  useChannel(SUPPORT_CHANNEL, {
    onMessage: (m) => {
      void qc.invalidateQueries({ queryKey: ["strut", "sqlite"] });
      if (m.key === "invites") void qc.invalidateQueries({ queryKey: ["staff", "invites"] });
    },
  });
  // The queue's counts, for the tabs: the Overview reads them again every
  // 10 s while it shows, and every write reads them again.
  const stats = useQuery({ queryKey: ["staff", "stats"], queryFn: () => client.run<TaskStats>("staff/stats", {}), retry: false });
  const hasGroups = (groups.data?.groups.length ?? 0) > 0 || place.tab === "groups";
  const shownNav = NAV.filter(
    (t) =>
      (t !== "payouts" || shown.payouts) &&
      (t !== "support" || shown.support) &&
      (t !== "customers" || shown.customers),
  );
  const primaryNav = shownNav.filter((t) => t !== "support");
  const hasSupport = shownNav.includes("support");
  const unread = counts.data?.rows[0]?.unread ?? 0;
  // A place the server does not answer for opens the Overview.
  const here: Place =
    (place.tab === "tests" && !shown.tests) ||
    (place.tab === "payouts" && !shown.payouts) ||
    (place.tab === "support" && !shown.support) ||
    (place.tab === "customers" && !shown.customers)
      ? { tab: "queue" }
      : place;
  const nav = navOf(here.tab);
  const fresh = listed?.filter((w) => w.status === "new").length ?? 0;
  const toReview = shown.review ? (toReviewOf(stats.data) ?? 0) : 0;
  const open = (t: NavTab) => go({ tab: t });
  // Invite a worker, from any tab.
  const [invite, setInvite] = useState<{ open: boolean; pick?: string } | null>(null);
  // Strut's own admin pages act as the person viewing them: with the bare
  // key and no name, every step refuses.
  const refused = [types.error, workers.error].find((e) => e && /is an admin's/.test(e instanceof Error ? e.message : String(e)));
  const share = types.data?.tasks ? { tasks: types.data.tasks } : {};
  const refreshing = types.isFetching || workers.isFetching || customers.isFetching;

  const renderNavItem = (t: NavTab) => {
    const Icon = NAV_ICONS[t];
    const active = t === nav;
    return (
      <button
        key={t}
        type="button"
        role="tab"
        aria-selected={active}
        onClick={() => open(t)}
        className={cn(
          "flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm font-medium transition-colors",
          active ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
        )}
      >
        <Icon className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{NAV_LABELS[t]}</span>
        {t === "types" && toReview > 0 && <Count n={toReview} label={`${toReview} to review`} />}
        {t === "workers" && fresh > 0 && <Count n={fresh} warn label={`${fresh} waiting to be reviewed`} />}
        {t === "support" && unread > 0 && <Count n={unread} warn label={`${unread} unread`} />}
      </button>
    );
  };

  const actions = (
    <div className="flex items-center gap-2">
      {!refused && types.data && (
        <Button variant="outline" size="sm" aria-expanded={!!invite?.open} onClick={() => setInvite((i) => ({ open: !i?.open }))} data-testid="invite-a-worker">
          <UserPlus /> Invite a worker
        </Button>
      )}
      <Button variant="ghost" size="icon-sm" title="Read again" aria-label="Read again" onClick={() => void qc.invalidateQueries({ queryKey: ["staff"] })}>
        <RefreshCw className={cn(refreshing && "animate-spin")} />
      </Button>
    </div>
  );

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground md:flex-row">
      {/* Mobile top header */}
      <header className="flex items-center gap-2 border-b px-4 py-3 md:hidden">
        <Button variant="ghost" size="icon-sm" aria-label={menuOpen ? "Close menu" : "Open menu"} aria-expanded={menuOpen} onClick={() => setMenuOpen((o) => !o)}>
          {menuOpen ? <X className="size-5" /> : <Menu className="size-5" />}
        </Button>
        <h1 className="text-base font-semibold tracking-tight">Stakwork</h1>
        <div className="ml-auto">{actions}</div>
      </header>

      {/* Sidebar navigation */}
      <aside
        className={cn(
          "border-b bg-muted/20 md:flex md:w-56 md:shrink-0 md:flex-col md:border-r md:border-b-0",
          menuOpen ? "flex flex-col" : "hidden",
        )}
      >
        <div className="hidden items-center gap-2.5 border-b px-4 py-3.5 md:flex">
          <Users className="size-5 text-primary" />
          <h1 className="text-base font-semibold tracking-tight">Stakwork</h1>
        </div>
        <nav className="flex flex-1 flex-col gap-1 p-3" role="tablist" aria-label="Stakwork navigation">
          {primaryNav.map(renderNavItem)}
          {hasSupport && (
            <div className="mt-3 border-t pt-3">
              {renderNavItem("support")}
            </div>
          )}
        </nav>
      </aside>

      {/* Main workspace */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="hidden items-center justify-between gap-3 border-b px-6 py-3 md:flex">
          <div className="text-sm font-semibold text-foreground">{NAV_LABELS[nav]}</div>
          {actions}
        </header>

        <main className="mx-auto flex w-full max-w-6xl min-w-0 flex-1 flex-col gap-5 p-4 sm:p-6">
          {refused ? (
            <ErrorLine
              error={`This page acts as the admin viewing it, and has no name to act as. Open it signed in as an admin of this server (an admin's session, or the deployment key with x-strut-actor). ${refused instanceof Error ? refused.message : String(refused)}`}
            />
          ) : (
            <>
              {invite && types.data && (
                <div hidden={!invite.open}>
                  <InvitePanel
                    key={invite.pick ?? ""}
                    types={types.data.types}
                    {...share}
                    {...(invite.pick ? { pick: invite.pick } : {})}
                    onClose={() => setInvite((i) => ({ ...i, open: false }))}
                  />
                </div>
              )}
              {here.tab === "queue" && <Overview go={go} shown={shown} hasGroups={hasGroups} types={types.data?.types} workers={listed} />}
              {here.tab === "workers" && <Workers go={go} place={here} shown={shown} types={types.data?.types} {...share} workers={listed} error={workers.error} />}
              {here.tab === "customers" && (
                <Customers go={go} place={here} customers={customers.data?.customers} types={types.data?.types} hasGroups={hasGroups} error={customers.error} />
              )}
              {here.tab === "types" && (
                <Types
                  go={go}
                  place={here}
                  shown={shown}
                  hasGroups={hasGroups}
                  types={types.data?.types}
                  customers={customers.data?.customers}
                  {...share}
                  workers={listed}
                  error={types.error}
                  invite={(pick) => setInvite({ open: true, pick })}
                />
              )}
              {(here.tab === "tasks" || here.tab === "groups") && (
                <Answers go={go} place={here} shown={shown} hasGroups={hasGroups} types={types.data?.types} workers={listed} stats={stats.data} />
              )}
              {here.tab === "tests" && <Tests go={go} place={here} types={types.data?.types} shown={shown} hasGroups={hasGroups} stats={stats.data} />}
              {here.tab === "payouts" && <Payouts go={go} place={here} workers={listed} />}
              {here.tab === "support" && <Support go={go} place={here} shown={shown} workers={listed} />}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
