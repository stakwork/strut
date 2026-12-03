// Packages for sale: each of this server's public packages, with the price
// in sats a buyer pays into this server's wallet (src/payments/sales.ts).
// Empty is not for sale. Buying unlocks nothing: install stays open to
// everyone. Each row saves on its own (`selling/set-price`).
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useStrutClient } from "@strut/kit";
import { fmtSats } from "@strut/kit/folds";
import { Button } from "@/components/ui/button";
import type { PricesView, SoldPackage } from "../lib/types";
import { NumberBox } from "./NumberBox";

export function PackagesForSale(props: { sold?: SoldPackage[] }) {
  const client = useStrutClient();
  const prices = useQuery({ queryKey: ["selling", "prices"], queryFn: () => client.run<PricesView>("selling/prices", {}) });
  const sold = new Map((props.sold ?? []).map((p) => [p.package, p]));
  const packages = prices.data?.packages ?? [];
  if (prices.error) return <p className="text-sm text-destructive">{prices.error instanceof Error ? prices.error.message : String(prices.error)}</p>;
  if (!prices.data) return null;
  return (
    <>
      <header className="mt-4 flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase sm:text-sm">Packages for sale</h2>
      </header>
      <p className="text-sm text-muted-foreground">
        Anyone can buy your public packages for the price you set, paid into your wallet. Installing stays open to everyone. Leave the price empty to not sell one.
      </p>
      <div className="divide-y rounded-xl border bg-card">
        {packages.length === 0 && <p className="px-5 py-4 text-sm text-muted-foreground">No package is public yet: publish one and make it public to sell it.</p>}
        {packages.map((p) => (
          <PackageRow key={`${p.package}:${p.sats ?? ""}`} name={p.package} sats={p.sats} sold={sold.get(p.package)} />
        ))}
      </div>
    </>
  );
}

function PackageRow(props: { name: string; sats?: number; sold?: SoldPackage }) {
  const client = useStrutClient();
  const qc = useQueryClient();
  const [value, setValue] = useState<number | undefined>(props.sats);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const problem = value !== undefined && (!Number.isInteger(value) || value <= 0) ? "Whole sats, above 0" : undefined;
  const dirty = value !== props.sats;
  const save = async () => {
    setSaving(true);
    setError(undefined);
    try {
      const r = await client.run<PricesView>("selling/set-price", { package: props.name, sats: value ?? null });
      qc.setQueryData(["selling", "prices"], r);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-4">
      <div className="min-w-48 flex-1">
        <div className="font-mono text-sm">{props.name}</div>
        <div className="text-xs text-muted-foreground">
          {props.sats !== undefined ? `Buy for ${props.sats.toLocaleString("en-US")} sats` : "Not for sale"}
          {props.sold ? ` · sold ${props.sold.count} (${fmtSats(props.sold.msat)})` : ""}
        </div>
        {(problem ?? error) && <div className="text-xs text-destructive">{problem ?? error}</div>}
      </div>
      <NumberBox label={`Price of ${props.name}`} className="w-40" placeholder="Not for sale" suffix="sats" value={value} onValue={setValue} />
      <Button size="sm" variant={dirty ? "default" : "ghost"} disabled={!dirty || !!problem || saving} onClick={() => void save()}>
        {saving ? "Saving…" : "Save"}
      </Button>
    </div>
  );
}
