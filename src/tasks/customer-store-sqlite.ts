/**
 * The customer side on the task store's SQLite file (`customer-store.ts`'s
 * semantics; its memory twin passes the same suite): `customers`,
 * `customer_deposits`, and `customer_requests`.
 */
import type { StatementSync } from "node:sqlite";
import { opt, type Row, type TaskDb } from "./db.js";
import type {
  CustomerDeposit,
  CustomerDepositKind,
  CustomerRecord,
  CustomerRequest,
  CustomerRequestStatus,
  CustomerStatus,
  CustomerStore,
} from "./customer-store.js";

const SCHEMA = `
create table if not exists customers (
  id text primary key,
  name text not null,
  status text not null check (status in ('active', 'paused', 'archived')),
  contact_name text,
  contact_email text,
  billing_address text,
  self_serve integer not null default 0,
  note text,
  created_at integer not null,
  changed_at integer not null,
  changed_by text
) strict;
create index if not exists customers_status on customers(status);

create table if not exists customer_deposits (
  id text primary key,
  customer_id text not null,
  amount_msat integer not null,
  kind text not null check (kind in ('deposit', 'adjustment', 'refund')),
  reference text,
  note text,
  created_at integer not null,
  created_by text
) strict;
create index if not exists customer_deposits_customer on customer_deposits(customer_id, created_at desc);

create table if not exists customer_requests (
  id text primary key,
  customer_id text not null,
  title text not null,
  description text,
  status text not null check (status in ('open', 'in_progress', 'fulfilled', 'closed')),
  task_type text,
  budget_sats integer,
  created_at integer not null,
  changed_at integer not null,
  changed_by text
) strict;
create index if not exists customer_requests_customer on customer_requests(customer_id, created_at desc);
create index if not exists customer_requests_status on customer_requests(status);
`;

/** The customer side's tables, inside the file's one migration transaction
 *  (`TaskDb.migrate`). Safe to run again. */
export function customerSchema(db: TaskDb): void {
  db.exec(SCHEMA);
}

function toCustomer(r: Row): CustomerRecord {
  const contactName = opt<string>(r.contact_name);
  const contactEmail = opt<string>(r.contact_email);
  const billingAddress = opt<string>(r.billing_address);
  const note = opt<string>(r.note);
  const changedBy = opt<string>(r.changed_by);
  return {
    id: r.id as string,
    name: r.name as string,
    status: r.status as CustomerStatus,
    ...(contactName !== undefined ? { contactName } : {}),
    ...(contactEmail !== undefined ? { contactEmail } : {}),
    ...(billingAddress !== undefined ? { billingAddress } : {}),
    selfServe: Boolean(r.self_serve),
    ...(note !== undefined ? { note } : {}),
    createdAt: Number(r.created_at),
    changedAt: Number(r.changed_at),
    ...(changedBy !== undefined ? { changedBy } : {}),
  };
}

function toDeposit(r: Row): CustomerDeposit {
  const reference = opt<string>(r.reference);
  const note = opt<string>(r.note);
  const createdBy = opt<string>(r.created_by);
  return {
    id: r.id as string,
    customerId: r.customer_id as string,
    amountMsat: Number(r.amount_msat),
    kind: r.kind as CustomerDepositKind,
    ...(reference !== undefined ? { reference } : {}),
    ...(note !== undefined ? { note } : {}),
    createdAt: Number(r.created_at),
    ...(createdBy !== undefined ? { createdBy } : {}),
  };
}

function toRequest(r: Row): CustomerRequest {
  const description = opt<string>(r.description);
  const taskType = opt<string>(r.task_type);
  const budgetSats = opt<number>(r.budget_sats);
  const changedBy = opt<string>(r.changed_by);
  return {
    id: r.id as string,
    customerId: r.customer_id as string,
    title: r.title as string,
    ...(description !== undefined ? { description } : {}),
    status: r.status as CustomerRequestStatus,
    ...(taskType !== undefined ? { taskType } : {}),
    ...(budgetSats !== undefined ? { budgetSats: Number(budgetSats) } : {}),
    createdAt: Number(r.created_at),
    changedAt: Number(r.changed_at),
    ...(changedBy !== undefined ? { changedBy } : {}),
  };
}

export class SqliteCustomerStore implements CustomerStore {
  private readonly s: Record<string, StatementSync>;

  constructor(private readonly db: TaskDb) {
    const p = (sql: string) => db.prepare(sql);
    this.s = {
      getCustomer: p("select * from customers where id = ?"),
      listCustomers: p("select * from customers order by created_at desc, name asc"),
      listCustomersByStatus: p("select * from customers where status = ? order by created_at desc, name asc"),
      putCustomer: p(
        `insert into customers (id, name, status, contact_name, contact_email, billing_address, self_serve, note, created_at, changed_at, changed_by)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict (id) do update set
           name = excluded.name,
           status = excluded.status,
           contact_name = excluded.contact_name,
           contact_email = excluded.contact_email,
           billing_address = excluded.billing_address,
           self_serve = excluded.self_serve,
           note = excluded.note,
           changed_at = excluded.changed_at,
           changed_by = excluded.changed_by`,
      ),
      deleteCustomer: p("delete from customers where id = ?"),
      deleteCustomerDeposits: p("delete from customer_deposits where customer_id = ?"),
      deleteCustomerRequests: p("delete from customer_requests where customer_id = ?"),

      addDeposit: p(
        `insert into customer_deposits (id, customer_id, amount_msat, kind, reference, note, created_at, created_by)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      listDeposits: p("select * from customer_deposits where customer_id = ? order by created_at desc, rowid desc limit ?"),
      depositedTotals: p("select customer_id, sum(amount_msat) total from customer_deposits group by customer_id"),
      depositedTotal: p("select coalesce(sum(amount_msat), 0) total from customer_deposits where customer_id = ?"),

      getRequest: p("select * from customer_requests where id = ?"),
      listRequestsAll: p("select * from customer_requests order by created_at desc, rowid desc"),
      listRequestsByCustomer: p("select * from customer_requests where customer_id = ? order by created_at desc, rowid desc"),
      listRequestsByStatus: p("select * from customer_requests where status = ? order by created_at desc, rowid desc"),
      listRequestsByBoth: p("select * from customer_requests where customer_id = ? and status = ? order by created_at desc, rowid desc"),
      putRequest: p(
        `insert into customer_requests (id, customer_id, title, description, status, task_type, budget_sats, created_at, changed_at, changed_by)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict (id) do update set
           title = excluded.title,
           description = excluded.description,
           status = excluded.status,
           task_type = excluded.task_type,
           budget_sats = excluded.budget_sats,
           changed_at = excluded.changed_at,
           changed_by = excluded.changed_by`,
      ),
      deleteRequest: p("delete from customer_requests where id = ?"),
      openRequestCounts: p("select customer_id, count(*) n from customer_requests where status in ('open', 'in_progress') group by customer_id"),
    };
  }

  async getCustomer(id: string): Promise<CustomerRecord | null> {
    const r = this.s.getCustomer.get(id) as Row | undefined;
    return r ? toCustomer(r) : null;
  }

  async listCustomers(status?: CustomerStatus): Promise<CustomerRecord[]> {
    const rows = (status ? this.s.listCustomersByStatus.all(status) : this.s.listCustomers.all()) as Row[];
    return rows.map(toCustomer);
  }

  async putCustomer(c: CustomerRecord): Promise<void> {
    this.db.tx(() => {
      this.s.putCustomer.run(
        c.id,
        c.name,
        c.status,
        c.contactName ?? null,
        c.contactEmail ?? null,
        c.billingAddress ?? null,
        c.selfServe ? 1 : 0,
        c.note ?? null,
        c.createdAt,
        c.changedAt,
        c.changedBy ?? null,
      );
    });
  }

  async deleteCustomer(id: string): Promise<boolean> {
    return this.db.tx(() => {
      const info = this.s.deleteCustomer.run(id);
      if (info.changes > 0) {
        this.s.deleteCustomerDeposits.run(id);
        this.s.deleteCustomerRequests.run(id);
        return true;
      }
      return false;
    });
  }

  async addDeposit(d: CustomerDeposit): Promise<void> {
    this.db.tx(() => {
      this.s.addDeposit.run(
        d.id,
        d.customerId,
        Math.round(d.amountMsat),
        d.kind,
        d.reference ?? null,
        d.note ?? null,
        d.createdAt,
        d.createdBy ?? null,
      );
    }, true);
  }

  async listDeposits(customerId: string, limit = 100): Promise<CustomerDeposit[]> {
    const rows = this.s.listDeposits.all(customerId, limit) as Row[];
    return rows.map(toDeposit);
  }

  async depositedTotals(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const r of this.s.depositedTotals.all() as Row[]) {
      out.set(r.customer_id as string, Number(r.total));
    }
    return out;
  }

  async depositedTotal(customerId: string): Promise<number> {
    const r = this.s.depositedTotal.get(customerId) as Row | undefined;
    return Number(r?.total ?? 0);
  }

  async getRequest(id: string): Promise<CustomerRequest | null> {
    const r = this.s.getRequest.get(id) as Row | undefined;
    return r ? toRequest(r) : null;
  }

  async listRequests(customerId?: string, status?: CustomerRequestStatus): Promise<CustomerRequest[]> {
    const rows = (
      customerId && status
        ? this.s.listRequestsByBoth.all(customerId, status)
        : customerId
          ? this.s.listRequestsByCustomer.all(customerId)
          : status
            ? this.s.listRequestsByStatus.all(status)
            : this.s.listRequestsAll.all()
    ) as Row[];
    return rows.map(toRequest);
  }

  async putRequest(r: CustomerRequest): Promise<void> {
    this.db.tx(() => {
      this.s.putRequest.run(
        r.id,
        r.customerId,
        r.title,
        r.description ?? null,
        r.status,
        r.taskType ?? null,
        r.budgetSats ?? null,
        r.createdAt,
        r.changedAt,
        r.changedBy ?? null,
      );
    });
  }

  async deleteRequest(id: string): Promise<boolean> {
    return this.db.tx(() => this.s.deleteRequest.run(id).changes > 0);
  }

  async openRequestCounts(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const r of this.s.openRequestCounts.all() as Row[]) {
      out.set(r.customer_id as string, Number(r.n));
    }
    return out;
  }
}
