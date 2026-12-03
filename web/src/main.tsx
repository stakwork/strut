import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import * as api from "./api";
import { App } from "./app";
import { reportReady, reportSignedOut } from "./embed";
import { renamedAppUrl } from "../../src/apps/renamed.js";

/** A host signed this tab in with a ticket (./api `ticketSignIn`) that was
 *  refused, or whose session has since ended: only the host can sign the
 *  person in again. Never the Settings key prompt — they have no key. A
 *  host that takes `strut:signed-out` (below) replaces this page before
 *  it is read. */
function SignInExpired() {
  useEffect(reportReady, []);
  return (
    <div class="app-solo">
      <div class="empty">This sign-in link has expired. Reload the page from the app you opened it in to sign in again.</div>
    </div>
  );
}

function Root({ refused, session }: { refused: boolean; session: api.SessionInfo | null }) {
  const [expired, setExpired] = useState(refused);
  useEffect(() => {
    api.onHostSignInEnd(() => {
      setExpired(true);
      // A session that was live when the page loaded has run out, and the
      // host can buy another. One that never was (the browser kept no
      // cookie) would be refused again: asking would loop.
      if (session) reportSignedOut();
    });
    return () => api.onHostSignInEnd(null);
  }, [session]);
  return expired ? <SignInExpired /> : <App session={session} />;
}

// A link made before its app was renamed (src/apps/renamed.ts) opens the
// app by its new name: every reader of the address below sees that one.
const renamed = renamedAppUrl(location.href);
if (renamed) history.replaceState(history.state, "", renamed);

// A host's ticket is traded before anything renders, so it is the page's
// first request and every later one is signed in as its person. Then the
// session says which page this is: a member's is their apps, never the
// shell (./page `pickPage`).
void Promise.all([api.ticketSignIn, api.pageSession]).then(([result, session]) => {
  render(<Root refused={result === "refused"} session={session} />, document.getElementById("app")!);
});
