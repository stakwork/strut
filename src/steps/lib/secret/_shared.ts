import { isFirstParty, type StepContext } from "../../../core.js";
import { pageCall } from "../../../run-step.js";
import { packageSecretName, type SecretBlanks } from "../../../secret-store.js";

/** The secret store's door and the name to use, for a page's own call of a
 *  `secret/*` step: a FIRST-PARTY page names a plain secret; a PACKAGE's app
 *  shown to an ADMIN (`ctx.app.package`, `ctx.app.admin`: both set by the app
 *  door alone) names one under its own package's prefix
 *  (`packageSecretName`). Anything else is refused. */
export function secretCall(type: string, ctx: StepContext, name: string): { blanks: SecretBlanks; name: string; pkg?: string } {
  const pkg = ctx.app?.package;
  const own = !isFirstParty(ctx.app) && !!pkg && ctx.app?.admin === true;
  if ((!isFirstParty(ctx.app) && !own) || !ctx.actor || !pageCall(ctx)) {
    throw new Error(
      `${type} is a person's: it runs only as strut's own app's call, or a package's own app shown to an admin, for its viewer (plans/member-rights.md). An agent never sees or stores a value — it names the secret in its reply's ask.secret.`,
    );
  }
  const blanks = (ctx.services as { secretBlanks?: SecretBlanks } | undefined)?.secretBlanks;
  if (!blanks) throw new Error(`${type} needs strut's own secret store (ctx.services.secretBlanks); this server's secrets are its host's.`);
  return own ? { blanks, name: packageSecretName(pkg, name.trim()), pkg } : { blanks, name: name.trim() };
}
