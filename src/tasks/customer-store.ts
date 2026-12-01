/**
 * The CUSTOMER side of the task store: corporations/organizations that fund
 * task types, deposit funds into the system, request new skills/task types,
 * and may self-serve task types and task management.
 *
 * Three tables in `<dataDir>/tasks/tasks.db` (`customer-store-sqlite.ts`) or
 * memory (here): `customers`, `customer_deposits` (append-only funding ledger),
 * and `customer_requests` (skill / task-type requests).
 */

export const CUSTOMER_STATUSES = ["active", "paused", "archived"] as const;
export type CustomerStatus = (typeof CUSTOMER_STATUSES)[number];

export const CUSTOMER_DEPOSIT_KINDS = ["deposit", "adjustment", "refund"] as const;
export type CustomerDepositKind = (typeof CUSTOMER_DEPOSIT_KINDS)[number];

export const CUSTOMER_REQUEST_STATUSES = ["open", "in_progress", "fulfilled", "closed"] as const;
export type CustomerRequestStatus = (typeof CUSTOMER_REQUEST_STATUSES)[number];

/** A customer (typically a corporation) funding tasks and requesting skills. */
export interface CustomerRecord {
  id: string;
  name: string;
  status: CustomerStatus;
  contactName?: string;
  contactEmail?: string;
  billingAddress?: string;
  /** Whether this customer is enabled for self-serve task types & task management. */
  selfServe: boolean;
  note?: string;
  createdAt: number;
  changedAt: number;
  changedBy?: string;
}

/** One entry in a customer's funding ledger (stored in msat to match task pay). */
export interface CustomerDeposit {
  id: string;
  customerId: string;
  /** Signed millisatoshis: positive for deposits, negative for refunds/debits. */
  amountMsat: number;
  kind: CustomerDepositKind;
  reference?: string;
  note?: string;
  createdAt: number;
  createdBy?: string;
}

/** A customer's request for a new skill / task type. */
export interface CustomerRequest {
  id: string;
  customerId: string;
  title: string;
  description?: string;
  status: CustomerRequestStatus;
  /** Linked task type name once created/fulfilled. */
  taskType?: string;
  /** Optional target budget in sats. */
  budgetSats?: number;
  createdAt: number;
  changedAt: number;
  changedBy?: string;
}

export interface CustomerStore {
  getCustomer(id: string): Promise<CustomerRecord | null>;
  listCustomers(status?: CustomerStatus): Promise<CustomerRecord[]>;
  putCustomer(customer: CustomerRecord): Promise<void>;
  deleteCustomer(id: string): Promise<boolean>;

  addDeposit(deposit: CustomerDeposit): Promise<void>;
  listDeposits(customerId: string, limit?: number): Promise<CustomerDeposit[]>;
  depositedTotals(): Promise<Map<string, number>>;
  depositedTotal(customerId: string): Promise<number>;

  getRequest(id: string): Promise<CustomerRequest | null>;
  listRequests(customerId?: string, status?: CustomerRequestStatus): Promise<CustomerRequest[]>;
  putRequest(request: CustomerRequest): Promise<void>;
  deleteRequest(id: string): Promise<boolean>;
  openRequestCounts(): Promise<Map<string, number>>;
}

export class MemoryCustomerStore implements CustomerStore {
  private readonly customers = new Map<string, CustomerRecord>();
  private readonly deposits = new Map<string, CustomerDeposit[]>();
  private readonly requests = new Map<string, CustomerRequest>();

  async getCustomer(id: string): Promise<CustomerRecord | null> {
    const c = this.customers.get(id);
    return c ? { ...c } : null;
  }

  async listCustomers(status?: CustomerStatus): Promise<CustomerRecord[]> {
    const all = [...this.customers.values()].filter((c) => !status || c.status === status);
    return all.sort((a, b) => b.createdAt - a.createdAt || a.name.localeCompare(b.name)).map((c) => ({ ...c }));
  }

  async putCustomer(customer: CustomerRecord): Promise<void> {
    this.customers.set(customer.id, { ...customer });
  }

  async deleteCustomer(id: string): Promise<boolean> {
    const existed = this.customers.delete(id);
    if (existed) {
      this.deposits.delete(id);
      for (const [reqId, req] of this.requests) {
        if (req.customerId === id) this.requests.delete(reqId);
      }
    }
    return existed;
  }

  async addDeposit(deposit: CustomerDeposit): Promise<void> {
    const list = this.deposits.get(deposit.customerId) ?? [];
    list.push({ ...deposit });
    this.deposits.set(deposit.customerId, list);
  }

  async listDeposits(customerId: string, limit = 100): Promise<CustomerDeposit[]> {
    const list = this.deposits.get(customerId) ?? [];
    return [...list].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map((d) => ({ ...d }));
  }

  async depositedTotals(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const [id, list] of this.deposits) {
      out.set(id, list.reduce((sum, d) => sum + d.amountMsat, 0));
    }
    return out;
  }

  async depositedTotal(customerId: string): Promise<number> {
    const list = this.deposits.get(customerId) ?? [];
    return list.reduce((sum, d) => sum + d.amountMsat, 0);
  }

  async getRequest(id: string): Promise<CustomerRequest | null> {
    const r = this.requests.get(id);
    return r ? { ...r } : null;
  }

  async listRequests(customerId?: string, status?: CustomerRequestStatus): Promise<CustomerRequest[]> {
    const all = [...this.requests.values()].filter(
      (r) => (!customerId || r.customerId === customerId) && (!status || r.status === status),
    );
    return all.sort((a, b) => b.createdAt - a.createdAt).map((r) => ({ ...r }));
  }

  async putRequest(request: CustomerRequest): Promise<void> {
    this.requests.set(request.id, { ...request });
  }

  async deleteRequest(id: string): Promise<boolean> {
    return this.requests.delete(id);
  }

  async openRequestCounts(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const r of this.requests.values()) {
      if (r.status === "open" || r.status === "in_progress") {
        out.set(r.customerId, (out.get(r.customerId) ?? 0) + 1);
      }
    }
    return out;
  }
}
