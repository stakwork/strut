-- Customers as a Workers app keeps them: the columns strut's task store had
-- (2026-12-01 until strut stopped shipping its Workers app), and a task
-- type's customer in a table of its own. A boot copies strut's rows in once
-- (src/apps/workers-app.ts `takeCustomers`).
CREATE TABLE customers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  contact_name TEXT,
  contact_email TEXT,
  billing_address TEXT,
  self_serve INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,
  changed_by TEXT
) STRICT;
CREATE TABLE customer_deposits (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  amount_msat INTEGER NOT NULL CHECK (amount_msat != 0),
  kind TEXT NOT NULL CHECK (kind IN ('deposit', 'adjustment', 'refund')),
  reference TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT
) STRICT;
CREATE TABLE customer_requests (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'in_progress', 'fulfilled', 'closed')),
  task_type TEXT,
  budget_sats INTEGER,
  created_at INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,
  changed_by TEXT
) STRICT;
CREATE TABLE customer_types (
  type TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  changed_at INTEGER,
  changed_by TEXT
) STRICT;
