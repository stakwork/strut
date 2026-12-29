/** What the decider was asked in one call. */
export interface Asked { state: any; questions: Record<string, any> }

export interface Decider {
  /** By candidate name (an app's is its `name`); anything else is not relevant. */
  relevant: Record<string, number>;
  /** The name to expand next, hop by hop; none left: stop. */
  next?: string[];
  /** How long a call takes, and the error it answers: of every call, or by the candidates in it. */
  delayMs?: number | ((names: string[]) => number);
  status?: number | ((names: string[]) => number | undefined);
}

/** Google's Decisions API, played: a server whose secrets have a
 *  `GOOGLE_API_KEY` picks with it, and no request leaves the test. */
export function decisions(d: Decider): { asked: Asked[]; restore: () => void } {
  const asked: Asked[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const text = body.input.find((p: any) => p.type === "text").text;
    const state = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    asked.push({ state, questions: body.questions });
    const want = d.next?.[asked.length - 1];
    const names: string[] = (state.candidates ?? []).map((c: any) => c.name);
    const delayMs = typeof d.delayMs === "function" ? d.delayMs(names) : d.delayMs;
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const status = typeof d.status === "function" ? d.status(names) : d.status;
    if (status) return new Response("{}", { status });
    const answers = Object.fromEntries(
      Object.entries(body.questions as Record<string, any>).map(([k, q]) => {
        if (q.type === "noul") {
          const name = /\((\w+) "(.*)"\) relevant/.exec(q.instructions)?.[2];
          return [k, { type: "noul", noul: name ? (d.relevant[name] ?? 0.1) : 0 }];
        }
        const keys = Object.keys(q.criteria);
        const pick = keys.find((o) => want && q.criteria[o].includes(`: ${want}`)) ?? "none";
        return [k, { type: "choice", choice: pick, probabilities: Object.fromEntries(keys.map((o) => [o, o === pick ? 1 : 0])) }];
      }),
    );
    return new Response(JSON.stringify({ answers, usage: { total_input_tokens: 1000, total_output_tokens: 0 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { asked, restore: () => void (globalThis.fetch = real) };
}
