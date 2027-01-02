# Fake keys: a program gets a stand-in, the Mothership holds the real key

Status (2027-01-01): proposed, nothing built. Code read at strut `394d117b`,
mothership `9db2d93` and stadeum `e5fe255`. The idea was tried on a laptop
with made-up keys and made-up sites ("What was tried").

Companions: `docs/security.md` ("Secrets"), `docs/models.md` (the
Mothership), stadeum `docs/stack-spec.md` ("Networks", "The box's keys",
"The connect seam").

## The ask

The owner, 2027-01-01:

- *"what do you think about the mothership storing the encrypted secrets
  instead of strut? The UX feels bad right now (stadeum has no way to
  directly change secrets)"*
- *"it would only be worth it if mothership could also be the enforcement
  layer: only letting certain users access certain secrets, and also logging
  EVERY TIME a secret was used"*
- On steps and packages having to change: *"see if there is a clever way to
  make this work as env itself somehow? so they wouldn't have to change?"*

**Ruled the same day:** it is enough that a key cannot be stolen and every
use is logged. Runs are not walled off from each other, so the limits by
person hold for normal use, not after a break-in ("What this does not
solve").

## The picture

- An admin opens **Secrets** in Stadeum, adds the GitHub key, and says it
  works on `github.com` and `api.github.com`, for everyone or for the people
  they pick.
- Ada starts a job. Its shell has `$GITHUB_TOKEN` as it does today, but the
  value is a fake made for that run. `git push` works. Nothing in the job
  changed.
- The admin opens the key and sees each use: Ada, this run, `api.github.com`,
  14:02.
- Somebody gets the job to send `$GITHUB_TOKEN` to their own site. They get
  the fake, which works nowhere else and dies with the run.

## What is there today

- **One way in.** Every step reads a key with `ctx.services.secrets.get`
  (`src/capabilities.ts`): the person's own value, then the shared one, then
  the environment. `secretsEnv` (the `exec` and `agent` steps) and
  `secrets.git(url)` read through it too. `bindPrincipal` (`src/runner.ts`)
  binds it to the run's person.
- **Strut holds the real values**, in `secrets.json` and
  `actor-secrets.json`. On a box an agent's shell runs as root in strut's
  container and can read the key to both files (`src/env.ts`, "Known
  limit").
- **Any member's run can use any shared secret**, and nothing records a read.
- **Model keys already work the way this plan proposes.** They live in the
  gateway alone, and a call goes through it as a person. Strut never holds
  one.
- **Stadeum can already list and set strut's secrets**
  (`ui/src/lib/strut/client.ts`), but only for a key an installed package
  lacks. It has no page for the rest.

## How it works

A small program, **`keys`**, holds the real values. Strut asks it for a fake,
hands the fake to the program, and the program's web requests go out through
`keys`, which swaps the real key in.

```
a run ── secrets.get("GITHUB_TOKEN") ──► keys: "a fake for Ada, run 42"
  │
  └─ git, curl, a step ── https, fake in the login header ──► keys ── real key ──► github.com
                                                                │
                                                                └─ one line in the log
```

### The program

- **Its own container, from the Mothership's image.** `keys/` in the
  mothership repo: Go's standard library alone and a module of its own, as
  `wrapper/` is. It is not part of the gateway's process, which has a public
  address. Caddy has no route to it.
- **On strut's network (`default`),** since strut calls it.
- **It keeps** on a volume of its own, in the nightly backup: the keys
  (encrypted under `KEYS_SECRET_KEY` from `.env`), the live fakes (hashed, so
  a restart breaks no run), its certificate authority's private half, and the
  log.

### A key

`{ name, person?, value, sites, people?, header? }`

- **`sites`**: the exact hosts it works on. A key with none is refused.
- **`people`**: who may use it. Absent, everyone.
- **`person`**: whose own key it is (a connected account). Absent, shared.
- **`header`**: only when the site wants the key somewhere other than the
  usual login headers.

**Only Stadeum sets any of this.** Strut's key to the service gets fakes and
names, never a value, and cannot add a key or change its sites or people.
Docker's version of this had a serious flaw here (CVE-2026-136998): approvals
were kept by a service's name, not by the address the key went to.

### A fake

- It begins as the real one does (`ghp_`, `xoxb-`), since some programs
  check, then random characters.
- It is for one person, one run and one key. A second read in the same run
  gets the same fake.
- It ends with the run, or after 24 hours; a later read gets a new one. A
  read outside a run (a page's call, an install) gets one for an hour.
- It always means the key's current value, so a replaced key or a renewed
  Google token reaches a shell that is already open.

### A request

1. Programs find the service through `HTTPS_PROXY`, the standard setting.
2. `keys` opens a connection only to a site some key names. For those it
   presents a certificate from its own authority, which strut's container
   trusts. Every other site is passed along unread.
3. It checks that the name asked for, the certificate's name and the `Host`
   header agree, then looks for a fake in the login headers:
   `Authorization` (Bearer, token, and the password in Basic, which is how
   git sends it), `X-Api-Key`, `Api-Key`, `X-Auth-Token`, `Private-Token`,
   `X-Goog-Api-Key`, and the key's own `header`.
4. It checks the fake is live, the site is one of the key's, and the person
   is still allowed. If not: a 403 that says which, and a line in the log.
5. It swaps the real key in and sends the request.
6. It blanks the real key out of the answer, should the site repeat it.

**Never in the address, the body or another header.** Otherwise a program
could post the fake to a public page on an allowed site, and `keys` would
fill in the real one.

**It refuses private addresses**, checked on the address it connects to. It
must not become a way to reach what strut cannot.

**A program that ignores the proxy setting** sends the fake straight to the
site, which refuses it. It fails; nothing leaks.

### The log

One line for each request that carried a fake, refused ones too: time, key,
person, run, site, method, path (without what follows `?`) and the site's
status. Never a header or a body. Kept 90 days.

### In strut

- **`src/fake-keys.ts`**, used when `STRUT_KEYS_URL` is set. A Mac, a laptop
  and a swarm have none, and nothing changes there.
- **The order of a read:** a package's own value (`secretFor`), the person's
  own key in the service, the person's own in strut, the shared one in the
  service, strut's shared one, the environment. A 403 from the service fails
  the read, and so does no answer: neither falls back to another value.
  Strut's own settings (`STEP_READABLE_STRUT`, such as the default model) are
  never asked of it.
- **`forPrincipal` takes the run too**, as it takes a job's budget for `llm`,
  and a run with no person is bound as well. That run gets only keys open to
  everyone.
- **Asking whether a key exists makes no fake.** An install's `missing`, a
  subscription's wait, `secret/add` (which fills only a blank) and
  `each: GOOGLE_TOKEN` (`holders`) read the service's names.
- **The settings:** `HTTPS_PROXY`, `NO_PROXY` (this machine and the stack's
  own names), `NODE_USE_ENV_PROXY=1` and `NODE_EXTRA_CA_CERTS`. `minimalEnv`
  (`src/shell.ts`) passes them on to every program strut starts, with
  `REQUESTS_CA_BUNDLE` for Python. The image adds the certificate to the
  system's list at start, which git, curl and Python read.

### In Stadeum

A **Secrets** page, for admins:

- **Protected:** name, sites, who, last used. Add, replace, delete, and each
  key's uses, with a link to the run.
- **Kept in strut:** every other name but strut's settings. Replace, delete,
  and **Protect**, which asks for the sites and the value (strut never gives
  a value back), then deletes strut's copy. It suggests making a new key at
  the site, since the old one has been where an agent's shell could read it.
- Sites are filled in for the names strut's own steps read, for the admin to
  confirm: `GITHUB_TOKEN`, `SLACK_BOT_TOKEN` (`slack.com`), `X_TOKEN`
  (`api.x.com`), `EXA_API_KEY` (`api.exa.ai`).

## What this does not solve

- **Borrowing (accepted).** All runs share strut's container. A program that
  breaks out of its run can use another run's fake while it is live, and the
  log then names that run's person. Whoever takes over strut can ask for a
  fake as anyone. Neither can copy a real key, and every use is still logged.
- **Misuse on the right site.** A GitHub key can still post private code on
  GitHub. See "Later".
- **The service is the thing to protect.** It holds every key and reads the
  traffic to those sites. Hence its own container, no public address, no
  outside code, and no bodies in the log.
- **When it is down, strut's secure web requests fail too**, since they all
  go through it.
- **Keys that are not sent as a login** stay in strut, unprotected: a Google
  service account (`GOOGLE_SERVICE_ACCOUNT_JSON`, which signs for itself), a
  LiveKit secret, a saved browser login, an SSH key (which already never
  reaches the shell, `src/ssh-agent.ts`).

## What was tried

2027-01-01, with a small proxy, made-up keys and local servers posing as
GitHub. No real key, no box.

| What | Result |
| --- | --- |
| `github/fetch-pr` (GitHub's own library), `git/remote-head`, `http/verify`, on a Mac with no change to the steps | Work |
| `curl`, `git`, Python's built-in client, in strut's image | Work |
| Node in strut's image | Works with `NODE_USE_ENV_PROXY` and `NODE_EXTRA_CA_CERTS`; without them it goes around the proxy |
| `gh` | Refused the certificate on the Mac, which keeps its own list. Not in strut's image, so not tried there |
| The fake sent to another site; a false `Host`; a redirect elsewhere | Refused and logged |
| The fake in a body and in another header | Left as the fake |
| The site repeats the key | Blanked |
| Another program uses Ada's fake | **Works, logged as Ada** (borrowing, above) |

**Not tried:** a real site, a box, a push or a big clone, a long streamed
answer, Python's `requests`, the coding agents' own programs.

## Work items

Each is a pull request against its repo's `main`, in this order. Items 1 and
2 change nothing on a box until item 3.

1. **mothership: `keys`.** The program, its tests (each row of the table
   above, plus private addresses, a restart mid-run and a streamed answer
   with the key split across two pieces), and the image.
2. **strut: fakes.** `src/fake-keys.ts`, the run in `forPrincipal`, the
   settings in `minimalEnv`, the certificate at start, and a test that runs
   strut's own steps against a stand-in service. `docs/security.md` and
   `docs/environment.md`.
3. **stadeum: the service and the page.** The container; its volume, mounted
   in ops for the backup; its three keys (`KEYS_SECRET_KEY`, Stadeum's and
   strut's, which `init-env.sh` gives an existing box as it did
   `STRUT_MOTHERSHIP_PROVIDERS_TOKEN`); the Secrets page;
   `docs/stack-spec.md`, rule 4 in `AGENTS.md`, and `install-test.sh`'s
   lists of who strut can reach and who holds each key.
4. **The dev box, with a real GitHub key:** a private clone, a push, a pull
   request, a job's shell, and the log read back. Then the "Not tried" list.
   Other boxes after that.
5. **People's connected accounts.** Stadeum's connect writes the person's
   GitHub or Google token to `keys` instead of strut, and `keys` does the
   hourly renewal (`/api/connect/:provider/refresh`), so strut no longer
   holds `CONNECT_TOKEN`. A token already in strut works until its person
   connects again.
6. **The Exa key the box's host gives** goes to `keys` instead of strut's
   environment.

## Open questions

Each has a default, which is what gets built unless told otherwise.

1. **Who sees the log?** Default: admins.
2. **Move the keys strut holds now, or paste them again?** Default: paste,
   one at a time, with a new key where the site makes that easy.
3. **Ask everyone to reconnect GitHub after item 5?** Default: no. It happens
   when they next connect.

## Later

- **What a key may do on its site:** "read only", or "these repositories". A
  method is not enough for GitHub: a git fetch is a `POST`, as a push is, and
  GraphQL is one address for everything. So it is a list of methods and
  paths.
- **Google service accounts:** `keys` holds the file and trades it for a
  short-lived token itself.
- **A key that goes in the address or the body** (Telegram's, some Slack
  libraries): a setting on that key, since it opens the hole above.
- **A package names its key's sites**, shown to the admin to confirm, never
  taken on its word.
