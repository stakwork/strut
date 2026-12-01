// Customers: corporations/organizations funding task types, depositing funds
// into the system, requesting new skills, and optionally enabled for self-serve
// task type creation and task management.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2, Plus, Search, Trash2, Wallet } from "lucide-react";
import { useStrutClient } from "@strut/kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { fmtSats, fmtWhen, type Place } from "../lib/view";
import type {
  CustomerDepositKind,
  CustomerDetail,
  CustomerRecord,
  CustomerRequestStatus,
  CustomerStatus,
  CustomerView,
  TaskType,
} from "../lib/types";
import { Back, Empty, ErrorLine, Field, Label, Loading, Note, Section, Stat, useAct } from "./bits";

const STATUS_LABEL: Record<CustomerStatus, string> = { active: "Active", paused: "Paused", archived: "Archived" };
const REQUEST_STATUS_LABEL: Record<CustomerRequestStatus, string> = {
  open: "Open",
  in_progress: "In progress",
  fulfilled: "Fulfilled",
  closed: "Closed",
};

interface Props {
  go: (p: Place) => void;
  place: Place;
  customers?: CustomerView[];
  types?: TaskType[];
  hasGroups: boolean;
  error: unknown;
}

export function Customers(props: Props) {
  if (props.error) return <ErrorLine error={props.error} />;
  if (!props.customers) return <Loading>Reading customers…</Loading>;
  if (props.place.customer) {
    return <CustomerPage id={props.place.customer} go={props.go} types={props.types} hasGroups={props.hasGroups} />;
  }
  return <CustomerList {...props} customers={props.customers} />;
}

function CustomerList(props: Props & { customers: CustomerView[] }) {
  const [creating, setCreating] = useState(false);
  const [statusFilter, setStatusFilter] = useState<CustomerStatus | "">("");
  const [find, setFind] = useState("");
  const q = find.trim().toLowerCase();

  const filtered = props.customers.filter((c) => {
    if (statusFilter && c.status !== statusFilter) return false;
    if (!q) return true;
    return [c.name, c.id, c.contactName ?? "", c.contactEmail ?? "", c.note ?? ""].some((s) => s.toLowerCase().includes(q));
  });

  const totalDeposited = props.customers.reduce((n, c) => n + c.summary.depositedMsat, 0);
  const totalAvailable = props.customers.reduce((n, c) => n + c.summary.availableMsat, 0);
  const openRequests = props.customers.reduce((n, c) => n + c.summary.openRequestsCount, 0);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start gap-x-6 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-80 flex-col gap-1">
          <h2 className="text-base font-semibold">Customers</h2>
          <Note>Companies funding tasks, depositing funds into the system, and requesting new skills or task types.</Note>
        </div>
        <Button size="sm" onClick={() => setCreating((v) => !v)} data-testid="new-customer">
          <Plus /> {creating ? "Close" : "New customer"}
        </Button>
      </div>

      {creating && (
        <CustomerForm
          onSaved={(c) => {
            setCreating(false);
            props.go({ tab: "customers", customer: c.id });
          }}
          onCancel={() => setCreating(false)}
        />
      )}

      {props.customers.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border p-3.5">
            <Stat value={props.customers.length} label="Customers" note={`${props.customers.filter((c) => c.status === "active").length} active`} />
          </div>
          <div className="rounded-lg border p-3.5">
            <Label>Total deposited</Label>
            <div className="mt-1 text-xl font-semibold tabular-nums">{fmtSats(totalDeposited)}</div>
          </div>
          <div className="rounded-lg border p-3.5">
            <Label>Available balance</Label>
            <div className={cn("mt-1 text-xl font-semibold tabular-nums", totalAvailable < 0 && "text-destructive")}>{fmtSats(totalAvailable)}</div>
          </div>
          <div className="rounded-lg border p-3.5">
            <Stat value={openRequests} label="Open skill requests" note="across all customers" />
          </div>
        </div>
      )}

      <Section
        title="Directory"
        aside={
          <>
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={find}
                onChange={(e) => setFind(e.target.value)}
                placeholder="Search customers…"
                aria-label="Search customers"
                className="h-8 w-48 pl-8 text-sm"
              />
            </div>
            <NativeSelect aria-label="Status" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as CustomerStatus | "")}>
              <NativeSelectOption value="">All statuses</NativeSelectOption>
              <NativeSelectOption value="active">Active</NativeSelectOption>
              <NativeSelectOption value="paused">Paused</NativeSelectOption>
              <NativeSelectOption value="archived">Archived</NativeSelectOption>
            </NativeSelect>
          </>
        }
      >
        {filtered.length === 0 ? (
          <Empty>{props.customers.length === 0 ? "No customers yet. Add a company to track deposits, task types, and skill requests." : "No customer matches the current filter."}</Empty>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Company</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Available</TableHead>
                  <TableHead className="text-right">Deposited</TableHead>
                  <TableHead className="text-right">Task types</TableHead>
                  <TableHead className="text-right">Open requests</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((c) => (
                  <TableRow key={c.id} className="cursor-pointer" onClick={() => props.go({ tab: "customers", customer: c.id })}>
                    <TableCell>
                      <div className="flex flex-col gap-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">{c.name}</span>
                          {c.selfServe && <Badge variant="outline">Self-serve</Badge>}
                        </div>
                        {(c.contactName || c.contactEmail) && (
                          <span className="text-xs text-muted-foreground">{[c.contactName, c.contactEmail].filter(Boolean).join(" · ")}</span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      <StatusBadge status={c.status} />
                    </TableCell>
                    <TableCell className={cn("text-right font-medium tabular-nums", c.summary.availableMsat < 0 && "text-destructive")}>
                      {fmtSats(c.summary.availableMsat)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-muted-foreground">{fmtSats(c.summary.depositedMsat)}</TableCell>
                    <TableCell className="text-right tabular-nums">{c.summary.taskTypesCount}</TableCell>
                    <TableCell className="text-right tabular-nums">{c.summary.openRequestsCount}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Section>
    </div>
  );
}

function CustomerPage(props: { id: string; go: (p: Place) => void; types?: TaskType[] | undefined; hasGroups: boolean }) {
  const client = useStrutClient();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["staff", "customer", props.id],
    queryFn: () => client.run<CustomerDetail>("staff/customer", { id: props.id }),
  });
  const [editing, setEditing] = useState(false);
  const [addingDeposit, setAddingDeposit] = useState(false);
  const [addingRequest, setAddingRequest] = useState(false);
  const { busy, error, act } = useAct();

  if (q.error) {
    return (
      <div className="flex flex-col gap-4">
        <Back onClick={() => props.go({ tab: "customers" })}>Customers</Back>
        <ErrorLine error={q.error} />
      </div>
    );
  }
  if (!q.data) return <Loading>Reading customer…</Loading>;

  const { customer: c, summary, deposits, requests, taskTypes } = q.data;
  const canDelete = taskTypes.length === 0 && deposits.length === 0;

  const removeCustomer = async () => {
    const out = await act("delete", () => client.run("staff/delete-customer", { id: c.id }));
    if (out) {
      await qc.invalidateQueries({ queryKey: ["staff", "customers"] });
      props.go({ tab: "customers" });
    }
  };

  const updateRequestStatus = async (req: CustomerDetail["requests"][number], status: CustomerRequestStatus) => {
    const out = await act(`req:${req.id}`, () =>
      client.run("staff/save-customer-request", {
        customerId: c.id,
        id: req.id,
        title: req.title,
        status,
      }),
    );
    if (out) {
      await qc.invalidateQueries({ queryKey: ["staff", "customer", c.id] });
      await qc.invalidateQueries({ queryKey: ["staff", "customers"] });
    }
  };

  const deleteRequest = async (reqId: string) => {
    const out = await act(`delreq:${reqId}`, () => client.run("staff/delete-customer-request", { customerId: c.id, id: reqId }));
    if (out) {
      await qc.invalidateQueries({ queryKey: ["staff", "customer", c.id] });
      await qc.invalidateQueries({ queryKey: ["staff", "customers"] });
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <Back onClick={() => props.go({ tab: "customers" })}>Customers</Back>
        <span className="text-muted-foreground">/</span>
        <Building2 className="size-4 text-muted-foreground" />
        <h2 className="text-lg font-semibold">{c.name}</h2>
        <StatusBadge status={c.status} />
        {c.selfServe && <Badge variant="outline">Self-serve</Badge>}
        <div className="ml-auto flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => setEditing((v) => !v)}>
            {editing ? "Close editor" : "Edit"}
          </Button>
          {canDelete && (
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void removeCustomer()}>
              <Trash2 className="size-4" /> Delete
            </Button>
          )}
        </div>
      </div>

      {error ? <ErrorLine error={error} /> : null}

      {editing ? (
        <CustomerForm
          customer={c}
          onSaved={() => {
            setEditing(false);
            void qc.invalidateQueries({ queryKey: ["staff", "customer", c.id] });
            void qc.invalidateQueries({ queryKey: ["staff", "customers"] });
          }}
          onCancel={() => setEditing(false)}
        />
      ) : (
        (c.contactName || c.contactEmail || c.billingAddress || c.note) && (
          <dl className="m-0 grid gap-4 rounded-lg border p-4 sm:grid-cols-2 lg:grid-cols-3">
            {(c.contactName || c.contactEmail) && (
              <div>
                <dt><Label>Primary contact</Label></dt>
                <dd className="m-0 mt-0.5 text-sm">{[c.contactName, c.contactEmail].filter(Boolean).join(" · ")}</dd>
              </div>
            )}
            {c.billingAddress && (
              <div>
                <dt><Label>Billing / wallet reference</Label></dt>
                <dd className="m-0 mt-0.5 break-all font-mono text-xs">{c.billingAddress}</dd>
              </div>
            )}
            {c.note && (
              <div className="sm:col-span-2 lg:col-span-3">
                <dt><Label>Notes</Label></dt>
                <dd className="m-0 mt-0.5 whitespace-pre-wrap text-sm text-muted-foreground">{c.note}</dd>
              </div>
            )}
          </dl>
        )
      )}

      {/* Funding summary */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-lg border p-3.5">
          <Label>Available balance</Label>
          <div className={cn("mt-1 text-xl font-semibold tabular-nums", summary.availableMsat < 0 && "text-destructive")}>
            {fmtSats(summary.availableMsat)}
          </div>
          <Note>Deposited minus spent & in progress</Note>
        </div>
        <div className="rounded-lg border p-3.5">
          <Label>Total deposited</Label>
          <div className="mt-1 text-xl font-semibold tabular-nums">{fmtSats(summary.depositedMsat)}</div>
          <Note>{deposits.length} ledger {deposits.length === 1 ? "entry" : "entries"}</Note>
        </div>
        <div className="rounded-lg border p-3.5">
          <Label>Spent on tasks</Label>
          <div className="mt-1 text-xl font-semibold tabular-nums">{fmtSats(summary.spentMsat)}</div>
          <Note>Across {taskTypes.length} task {taskTypes.length === 1 ? "type" : "types"}</Note>
        </div>
        <div className="rounded-lg border p-3.5">
          <Label>Reserved in progress</Label>
          <div className="mt-1 text-xl font-semibold tabular-nums">{fmtSats(summary.workingMsat)}</div>
          <Note>Currently active worker leases</Note>
        </div>
      </div>

      {/* Deposits */}
      <Section
        title="Deposits & funds"
        aside={
          <Button size="sm" variant="outline" onClick={() => setAddingDeposit((v) => !v)} data-testid="add-deposit">
            <Wallet className="size-4" /> {addingDeposit ? "Close" : "Record deposit"}
          </Button>
        }
      >
        {addingDeposit && (
          <DepositForm
            customerId={c.id}
            onSaved={() => {
              setAddingDeposit(false);
              void qc.invalidateQueries({ queryKey: ["staff", "customer", c.id] });
              void qc.invalidateQueries({ queryKey: ["staff", "customers"] });
            }}
            onCancel={() => setAddingDeposit(false)}
          />
        )}
        {deposits.length === 0 ? (
          <Empty>No deposits recorded yet.</Empty>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Kind</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead>Reference</TableHead>
                  <TableHead>Note</TableHead>
                  <TableHead>Recorded</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {deposits.map((d) => (
                  <TableRow key={d.id}>
                    <TableCell>
                      <Badge variant={d.kind === "deposit" ? "outline" : "secondary"}>{d.kind}</Badge>
                    </TableCell>
                    <TableCell className={cn("text-right font-medium tabular-nums", d.amountMsat < 0 ? "text-destructive" : "text-emerald-700 dark:text-emerald-400")}>
                      {d.amountMsat > 0 ? "+" : ""}
                      {fmtSats(d.amountMsat)}
                    </TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">{d.reference ?? "—"}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">{d.note ?? "—"}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {fmtWhen(d.createdAt)}
                      {d.createdBy ? ` · ${d.createdBy}` : ""}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Section>

      {/* Task types owned by this customer */}
      <Section
        title="Task types"
        aside={
          <Button size="sm" variant="outline" onClick={() => props.go({ tab: "types" })}>
            Manage task types
          </Button>
        }
      >
        {taskTypes.length === 0 ? (
          <Empty>No task types assigned to this customer yet. Assign a customer inside a task type's Settings.</Empty>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Task type</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Pay / answer</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {taskTypes.map((t) => (
                  <TableRow key={t.name}>
                    <TableCell className="font-medium">{t.name}</TableCell>
                    <TableCell>
                      <Badge variant={t.enabled ? "outline" : "secondary"}>{t.enabled ? "On" : "Off"}</Badge>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {t.paySats ? `${t.paySats.toLocaleString("en-US")} sats` : "Unpaid"}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="inline-flex items-center gap-1">
                        <Button size="xs" variant="ghost" onClick={() => props.go({ tab: props.hasGroups ? "groups" : "tasks", type: t.name })}>
                          Answers
                        </Button>
                        <Button size="xs" variant="outline" onClick={() => props.go({ tab: "types", type: t.name })}>
                          Settings
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Section>

      {/* Skill / task-type requests */}
      <Section
        title="Skill requests"
        aside={
          <Button size="sm" variant="outline" onClick={() => setAddingRequest((v) => !v)} data-testid="add-skill-request">
            <Plus className="size-4" /> {addingRequest ? "Close" : "New request"}
          </Button>
        }
      >
        {addingRequest && (
          <RequestForm
            customerId={c.id}
            types={props.types}
            onSaved={() => {
              setAddingRequest(false);
              void qc.invalidateQueries({ queryKey: ["staff", "customer", c.id] });
              void qc.invalidateQueries({ queryKey: ["staff", "customers"] });
            }}
            onCancel={() => setAddingRequest(false)}
          />
        )}
        {requests.length === 0 ? (
          <Empty>No skill or task type requests from this customer yet.</Empty>
        ) : (
          <ul className="flex flex-col gap-2">
            {requests.map((r) => (
              <li key={r.id} className="flex flex-wrap items-start gap-3 rounded-lg border p-3.5">
                <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{r.title}</span>
                    <Badge variant={r.status === "open" || r.status === "in_progress" ? "outline" : "secondary"}>
                      {REQUEST_STATUS_LABEL[r.status]}
                    </Badge>
                    {r.budgetSats !== undefined && (
                      <span className="text-xs text-muted-foreground tabular-nums">
                        Budget: {r.budgetSats.toLocaleString("en-US")} sats
                      </span>
                    )}
                  </div>
                  {r.description && <p className="text-sm text-muted-foreground">{r.description}</p>}
                  <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                    <span>Requested {fmtWhen(r.createdAt)}</span>
                    {r.taskType && (
                      <button
                        type="button"
                        className="font-medium text-foreground underline underline-offset-2"
                        onClick={() => props.go({ tab: "types", type: r.taskType! })}
                      >
                        Task type: {r.taskType}
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <NativeSelect
                    aria-label={`Status for ${r.title}`}
                    value={r.status}
                    disabled={busy !== null}
                    onChange={(e) => void updateRequestStatus(r, e.target.value as CustomerRequestStatus)}
                  >
                    {(Object.keys(REQUEST_STATUS_LABEL) as CustomerRequestStatus[]).map((st) => (
                      <NativeSelectOption key={st} value={st}>
                        {REQUEST_STATUS_LABEL[st]}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    title="Delete request"
                    aria-label="Delete request"
                    disabled={busy !== null}
                    onClick={() => void deleteRequest(r.id)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}

function StatusBadge(props: { status: CustomerStatus }) {
  if (props.status === "active") {
    return (
      <Badge variant="outline">
        <span aria-hidden className="size-1.5 rounded-full bg-emerald-500" /> {STATUS_LABEL.active}
      </Badge>
    );
  }
  return <Badge variant="secondary">{STATUS_LABEL[props.status]}</Badge>;
}

function CustomerForm(props: { customer?: CustomerRecord; onSaved: (c: CustomerRecord) => void; onCancel: () => void }) {
  const client = useStrutClient();
  const qc = useQueryClient();
  const c = props.customer;
  const [name, setName] = useState(c?.name ?? "");
  const [status, setStatus] = useState<CustomerStatus>(c?.status ?? "active");
  const [contactName, setContactName] = useState(c?.contactName ?? "");
  const [contactEmail, setContactEmail] = useState(c?.contactEmail ?? "");
  const [billingAddress, setBillingAddress] = useState(c?.billingAddress ?? "");
  const [selfServe, setSelfServe] = useState(c?.selfServe ?? false);
  const [note, setNote] = useState(c?.note ?? "");
  const { busy, error, act } = useAct();

  const submit = async () => {
    const out = await act("save", () =>
      client.run<{ customer: CustomerRecord }>("staff/save-customer", {
        ...(c ? { id: c.id } : {}),
        name: name.trim(),
        status,
        contactName: contactName.trim() || null,
        contactEmail: contactEmail.trim() || null,
        billingAddress: billingAddress.trim() || null,
        selfServe,
        note: note.trim() || null,
      }),
    );
    if (out) {
      await qc.invalidateQueries({ queryKey: ["staff", "customers"] });
      props.onSaved(out.customer);
    }
  };

  return (
    <div className="flex flex-col gap-4 rounded-lg border bg-muted/20 p-4">
      <h3 className="text-sm font-semibold">{c ? `Edit ${c.name}` : "New customer"}</h3>
      {error ? <ErrorLine error={error} /> : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Company name">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Corp" />
        </Field>
        <Field label="Status">
          <NativeSelect value={status} onChange={(e) => setStatus(e.target.value as CustomerStatus)}>
            <NativeSelectOption value="active">Active</NativeSelectOption>
            <NativeSelectOption value="paused">Paused</NativeSelectOption>
            <NativeSelectOption value="archived">Archived</NativeSelectOption>
          </NativeSelect>
        </Field>
        <Field label="Contact name">
          <Input value={contactName} onChange={(e) => setContactName(e.target.value)} placeholder="Jane Doe" />
        </Field>
        <Field label="Contact email">
          <Input value={contactEmail} onChange={(e) => setContactEmail(e.target.value)} placeholder="jane@acme.com" />
        </Field>
        <Field label="Billing / wallet reference" hint="Optional Lightning address, invoice account, or billing ID.">
          <Input value={billingAddress} onChange={(e) => setBillingAddress(e.target.value)} placeholder="billing@acme.com or invoice ref" />
        </Field>
        <Field label="Self-serve access" hint="Allow this customer to self-serve task types and manage tasks.">
          <div className="flex items-center gap-2 pt-1.5">
            <Switch checked={selfServe} onCheckedChange={setSelfServe} />
            <span className="text-sm">{selfServe ? "Enabled" : "Staff managed"}</span>
          </div>
        </Field>
      </div>
      <Field label="Notes">
        <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="Scope, SLA, billing terms…" />
      </Field>
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={!name.trim() || busy !== null} onClick={() => void submit()}>
          {c ? "Save changes" : "Create customer"}
        </Button>
        <Button size="sm" variant="ghost" onClick={props.onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function DepositForm(props: { customerId: string; onSaved: () => void; onCancel: () => void }) {
  const client = useStrutClient();
  const [kind, setKind] = useState<CustomerDepositKind>("deposit");
  const [sats, setSats] = useState("");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const { busy, error, act } = useAct();

  const amountSats = Number(sats);
  const valid = sats.trim() !== "" && Number.isFinite(amountSats) && amountSats !== 0;

  const submit = async () => {
    const out = await act("deposit", () =>
      client.run("staff/customer-deposit", {
        customerId: props.customerId,
        kind,
        amountSats,
        ...(reference.trim() ? { reference: reference.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      }),
    );
    if (out) props.onSaved();
  };

  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-muted/20 p-4">
      {error ? <ErrorLine error={error} /> : null}
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Kind">
          <NativeSelect value={kind} onChange={(e) => setKind(e.target.value as CustomerDepositKind)}>
            <NativeSelectOption value="deposit">Deposit</NativeSelectOption>
            <NativeSelectOption value="adjustment">Adjustment</NativeSelectOption>
            <NativeSelectOption value="refund">Refund</NativeSelectOption>
          </NativeSelect>
        </Field>
        <Field label="Amount (sats)">
          <Input type="number" value={sats} onChange={(e) => setSats(e.target.value)} placeholder="50000" />
        </Field>
        <Field label="Reference">
          <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Invoice / payment hash" />
        </Field>
      </div>
      <Field label="Note">
        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional note" />
      </Field>
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={!valid || busy !== null} onClick={() => void submit()}>
          Save entry
        </Button>
        <Button size="sm" variant="ghost" onClick={props.onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function RequestForm(props: { customerId: string; types?: TaskType[] | undefined; onSaved: () => void; onCancel: () => void }) {
  const client = useStrutClient();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [budgetSats, setBudgetSats] = useState("");
  const [taskType, setTaskType] = useState("");
  const { busy, error, act } = useAct();

  const submit = async () => {
    const budget = budgetSats.trim() ? Number(budgetSats) : undefined;
    const out = await act("request", () =>
      client.run("staff/save-customer-request", {
        customerId: props.customerId,
        title: title.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(budget !== undefined && Number.isFinite(budget) ? { budgetSats: budget } : {}),
        ...(taskType ? { taskType } : {}),
      }),
    );
    if (out) props.onSaved();
  };

  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-muted/20 p-4">
      {error ? <ErrorLine error={error} /> : null}
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Skill / task request">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Shelf price verification" />
        </Field>
        <Field label="Target budget (sats)">
          <Input type="number" value={budgetSats} onChange={(e) => setBudgetSats(e.target.value)} placeholder="Optional" />
        </Field>
        <Field label="Linked task type">
          <NativeSelect value={taskType} onChange={(e) => setTaskType(e.target.value)}>
            <NativeSelectOption value="">None yet</NativeSelectOption>
            {(props.types ?? []).map((t) => (
              <NativeSelectOption key={t.name} value={t.name}>
                {t.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      </div>
      <Field label="Details">
        <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} placeholder="What workers should do, expected output, volume…" />
      </Field>
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={!title.trim() || busy !== null} onClick={() => void submit()}>
          Add request
        </Button>
        <Button size="sm" variant="ghost" onClick={props.onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
