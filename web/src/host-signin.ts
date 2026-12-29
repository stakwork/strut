// ── Signing in through the host ────────────────────────────────────────────
// A strut opened directly (its own address, no session, no key) has nobody
// to sign in with a key: the people of a hosted box have none. Its host can
// say where they sign in (`STRUT_SIGN_IN_URL`, written into the page as
// `<meta name="strut-sign-in">`): the page goes there with the address it
// was opened at as `next`, and the host sends the person back to it with a
// sign-in ticket (./ticket). Pure, so the root test run covers it.

const SIGN_IN_META = "strut-sign-in";

/** `base` with the page's own path, query and hash as `next`. */
export function hostSignInUrl(base: string, href: string): string {
  const here = new URL(href);
  const to = new URL(base);
  to.searchParams.set("next", here.pathname + here.search + here.hash);
  return to.href;
}

/** Where this page signs in; null with no host named, or in a frame (whose
 *  host opens it signed in, and would be shown inside itself). */
export function hostSignIn(): string | null {
  try {
    if (window.top !== window) return null;
    const base = document.querySelector(`meta[name="${SIGN_IN_META}"]`)?.getAttribute("content");
    return base ? hostSignInUrl(base, location.href) : null;
  } catch {
    return null;
  }
}
