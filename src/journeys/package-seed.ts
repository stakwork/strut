/**
 * A PACKAGE SETS ITSELF UP FOR A JOURNEY (`provides.journey` in its
 * `strut.yaml`): what a journey's throwaway copy (./copy.ts) needs of a
 * package beyond its files — its own data, made for the copy's people.
 *
 * A journey plays on a copy of the server it was asked on. When an app it
 * opens reaches a package (calls its steps, runs its workflows, or is one
 * of its apps), the copy installs that package as the server has it. Its
 * data is the package's own business, so strut asks the package to make
 * it, through the steps it names:
 *
 *   provides:
 *     journey:
 *       read: journey-read   # steps/journey-read.ts, optional
 *       seed: journey-seed   # steps/journey-seed.ts
 *
 * - `read` runs on the SERVER, as strut's own call, before the copy is made:
 *   `{ ask, task_types? }` → `{ data?, workflows? }`. `ask` is what the
 *   journey's `seed.packages.<package>` says (absent: `{}`); `task_types`,
 *   handed only to the package that answers the `human` step there, the
 *   journey's `seed.task_types` (the kinds of work it asks for, by name).
 *   `data` is anything: the package's setup as the server has it now, handed
 *   back to `seed` as it is. `workflows` are the server's workflows that
 *   setup runs (a kind of work's start): the copy publishes them at the
 *   versions the server runs.
 * - `seed` runs on the COPY, as strut's own call, once the package and the
 *   apps are in: `{ ask, task_types?, data?, people }`. `people` are the
 *   journey's personas, `{ <name>: { actor, invited } }`: an invited one is
 *   given what the journey sets up, the others are not. What "given" means
 *   is the package's to say. It answers `{ start? }`: workflows strut starts
 *   once each on the copy, as its admin, and waits for until each waits for
 *   someone or ends, before the journey opens (a run its setup needs going,
 *   which a package's step may not start as nobody).
 *
 * A journey that names a package under `seed.packages` whose package names
 * no `seed` is refused, as is one that names a package nothing reaches.
 */
import { z } from "zod";

/** The steps a `provides.journey` entry names. */
export const JOURNEY_STEPS = ["read", "seed"] as const;

/** A `provides.journey` entry as an install records it: full step types. */
export interface ProvidesJourney {
  read?: string;
  seed: string;
}

/** What a `read` step answers. */
export const journeyRead = z.object({ data: z.unknown().optional(), workflows: z.array(z.string().min(1)).optional() });
export type JourneyRead = z.infer<typeof journeyRead>;

/** What a `seed` step answers. */
export const journeySeeded = z.object({ start: z.array(z.string().min(1)).optional() }).passthrough();
