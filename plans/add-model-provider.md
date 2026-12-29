# Add a model provider: Jamie sets one up from a pasted key

Status (2026-12-29): work items 1 to 5 are built. Items 1 (the form's
fix) and 2 (the route) are stakwork/stadeum#247, open; items 3 (the door),
4 (the step) and 5 (the Secrets sentence) are `src/gateway-providers.ts`,
`src/steps/lib/llm/add-provider.ts` and `src/concepts/Secrets.md`,
stakwork/strut#1530. Item 6 (the live check) is not. Code read at
strut `main` `8b4d2cfd` and stadeum `main` `3e756d6`, plus what happened on
the dev box that day (below). §2 and §3 say what was built where it
differs from what was proposed; open questions 1, 3 and 4 were built at
their defaults.

Companions: `docs/models.md` (the Mothership, grants), `docs/security.md`
("A person fills a blank from Jamie"), `src/steps/lib/app/make-public.ts`
(the admin-approved step this one copies), stadeum `docs/models.md` and
`docs/stack-spec.md` ("The box's keys").

## The ask

The owner, after a day of getting one model onto a box by hand:

- *"Jamie should be able to set this up automatically in stadeum (adding a
  new provider)... how can jamie use a pasted key to actually add a new
  provider to stadeum/mothership models?"*
- *"A plan for a Stadeum route plus a strut step, with the key
  safeguards."*

## Why: 2026-12-29 on the dev box

Making Tinker's models usable on the dev box took four steps by hand:

1. Tinker's key was already in strut's secrets, and strut already knew the
   `tinker` provider (stakwork/strut#1525). Every call was still refused: on
   a box, strut's own model calls go only through the gateway, so they can
   be billed, and the gateway had no `tinker`.
2. An admin had to type the key again into the Models page's "Add a
   provider" form. The key in strut's secrets can't be read back, and the
   person who asked had no key of their own.
3. Calls were then refused as "tinker is not enabled". The admin's saved
   list of allowed models had no Tinker model on it, and each person's
   gateway key carries only providers with a model on that list. Saving a
   key for a known provider adds its models to the list
   (`allowProviderModels`); adding another provider does not. That gap is
   a fix of its own (work item 1, stakwork/stadeum#247).
4. Someone then had to type each model's long name into "Allow another
   model".

Jamie knew everything those steps needed except the key, and the key was
already on the server.

## The picture

- A person says "add Tinker so we can use Inkling 2 Small".
- Jamie finds the provider's OpenAI-compatible address and the models'
  names. If the key isn't stored yet, Jamie asks for it in a password box,
  never in the chat.
- Jamie shows an admin a card: **Add Tinker as a model provider.** *Sends
  the key saved as TINKER_API_KEY to serving.thinkingmachines.dev, and lets
  people use Inkling 2 Small and Inkling 2 Mini.*
- The admin approves. Strut hands the key to Stadeum, Stadeum sets up the
  gateway and allows the models, and strut makes one test call. Jamie
  answers "Working", or the provider's reason for refusing.

Nobody types the key twice, and Jamie never sees it.

## What is there today

**strut**

- **A pasted key no model sees.** A job or the assistant names a secret in
  its reply's `ask.secret`. Strut's app shows a password box and stores the
  value with `secret/add`, which only fills a blank and never replaces a
  value. The value reaches no model, run log, transcript or answer. The
  `Secrets` Concept page tells Jamie this.
- **A step only an admin can say yes to.** `app/make-public` is
  `effect: "write"` and `approver: "admin"`, and runs only as a proposal an
  admin accepted (`ctx.proposal`). Its door checks the accepted record on
  disk, so a forged `ctx.proposal` opens nothing. A turn whose person is
  not an admin is refused the proposal (`admin_required:`).
- **Approval lists.** `src/workflows/job.yaml` and
  `src/workflows/orchestrator.yaml` each list the steps that become
  proposals (`approve:`).
- **Strut already asks Stadeum for model access.** For keys handed to
  machines outside strut, `src/mothership.ts` calls
  `STRUT_MOTHERSHIP_GRANTS_URL` (stadeum-ui's `/api/mothership/keys`) with
  `STRUT_MOTHERSHIP_GRANTS_TOKEN` and the person's `x-strut-actor`. Steps
  reach it as `ctx.services.llm`.

**stadeum**

- **Box-network routes, each with its own key** (`ui/src/lib/deployment-key.ts`).
  Caddy answers `/api/mothership/*` and `/api/ops/*` with 404 on the public
  site, so only the box's own network reaches them.
- **The Models page's code:** `addOtherProvider(name, url, key)` (makes the
  gateway's custom provider and checks the key), `otherNameProblem`
  (refuses built-in and reserved names), `isPrivateHost`,
  `allowProviderModels(provider)`, `saveModelSettings`, `applyModels`
  (each person's key, strut and the gateway's prices follow).
- **People by actor:** `db.user.findUnique({ where: { actor } })` and
  `isAdmin(role)`, as the grants route uses.

## Proposal

### 1. The step: `llm/add-provider`

Built: `src/steps/lib/llm/add-provider.ts`, docs/models.md "The step,
`llm/add-provider`". Beyond what follows: on a server whose calls go
through a gateway but whose host gave strut no door, it refuses and says
an admin adds the provider on the host's Models page; it tests the first
model asked that the host allowed, and makes no test call when the host
says the provider refused the key; a name whose secret strut keeps for
itself (`strut` → `STRUT_API_KEY`) is refused; the test's answer also
names the model it called.

```yaml
- type: llm/add-provider
  config:
    name: tinker                       # starts every one of its models' names
    address: https://serving.thinkingmachines.dev/prod/oai/api/v1
    key: TINKER_API_KEY                # a secret's NAME, never a value
    allow:                             # models people may then pick
      - thinkingmachines/Inkling-2-Small:peft:262144:serving
    # prices: optional, by model, USD per million tokens: { input, output }
    rationale: "Measure Inkling 2 Small on our own tasks"
```

- `effect: "write"`, `approver: "admin"`. It runs only as a proposal an
  admin accepted: a direct call, a workflow step, `meta/run-step` and a
  subflow are refused, as `app/make-public`'s are.
- **The card** (`describe`) says in the person's words where the key goes
  and what people get: the provider's name, the address's host, the
  secret's name, each model, and its price, or that with no price its calls
  count as $0 against spending limits.
- **It runs as follows:**
  - read the key's value with `ctx.services.secrets.get(key)`, as the run's
    person;
  - hand name, address, value, models and prices to the door (§2);
  - make one short call to the first allowed model through the gateway, as
    the person, on the path the `llm` step takes.
- **It answers** `{ provider, working, reason?, allowed, test: { ok, ms,
  error? } }`. The key's value never appears in the answer, the card, an
  event or an error message.
- **On a strut with no door** (Peel, a laptop: nothing between strut and the
  providers), it adds nothing. If strut already calls that provider
  directly, a stored key is all it takes, and the step says so. Otherwise
  it refuses, saying this server has no gateway to add a provider to.

### 2. The door: strut asks Stadeum

Built: `src/gateway-providers.ts`, docs/models.md "Adding a provider to the
host's gateway".

- `ctx.services.llm.addProvider(input, value, { proposal, actor })`, beside
  `grant` and `revoke`: `STRUT_MOTHERSHIP_PROVIDERS_URL` (stadeum sets
  `http://stadeum-ui:3000/api/mothership/providers`), Bearer
  `STRUT_MOTHERSHIP_PROVIDERS_TOKEN` with no fallback (unset, it refuses;
  never strut's admin key), `x-strut-actor` the admin who accepted
  (`decision.by`), not the person who asked.
- `input` is `addProviderInput`, the schema the step will use, which holds
  the name rule (§4.2, `providerKeyName`). `value` is the key the step read.
- The door checks the accepted proposal on disk for exactly this input,
  the admin's edits merged, before it sends anything, as `publicView.addApp`
  does. A step that reaches the door without an admin's yes sends nothing
  (`add_provider_needs_admin:`).
- Absent when the URL is unset; that is the no-door case in §1. With the
  URL and no grants URL, `ctx.services.llm` is there with a `grant` that
  answers null.

### 3. The route: Stadeum

Built in stakwork/stadeum#247 (stadeum `docs/models.md`, "A provider strut
adds"). Beyond what follows, it also refuses an IP address, a name or
password in the address and `*.internal`/`*.local`/`*.localhost` names,
answers 403 for an actor it doesn't know, and answers
`{ provider, working, reason?, allowed }`.

`POST /api/mothership/providers { name, address, key, allow?, prices? }`,
on the box's network only (Caddy's `/api/mothership/*` 404 already covers
it).

- **401** without its own key (`STRUT_MOTHERSHIP_PROVIDERS_TOKEN`, set in
  `stack/stadeum.yml` the way the grants key is). It is never strut's admin
  key and never the grants key.
- **403** unless `x-strut-actor` is a person here who is an admin.
- **400** for a name `otherNameProblem` refuses, an address that isn't
  `https://`, or one `isPrivateHost` says is on a private network. The form
  allows a private address so an admin can add Maple's proxy; this route
  never does, so no proposal can aim a key at the box's own network.
- **409** when a provider of that name exists. Changing a key stays on the
  Models page.
- **Otherwise it does what the form does, then what the form forgot:**
  `addOtherProvider`, then `allowProviderModels` (models strut's catalog
  knows for it), then the listed `allow` models and `prices` added to the
  saved list, then `applyModels`.
- **It answers** `{ working, reason?, allowed }`, with `Cache-Control:
  no-store`. It never echoes the key, and it logs who added what.

### 4. The safeguards, all in one place

The step moves a stored key to an address, so each of these closes one way
it could leak:

1. **Never in chat.** Jamie asks with `ask.secret`. The value goes from the
   password box to the store, and from the store to Stadeum inside the
   step. No model, card, answer, event or log ever holds it.
2. **One key, one provider.** `key` must be `<NAME>_API_KEY` for the
   provider named, upper-cased with anything not a letter or digit as `_`:
   `tinker` → `TINKER_API_KEY`, `together-ai` → `TOGETHER_AI_API_KEY`.
   Built-in and reserved names are refused (Stadeum's list). So no proposal
   can send `GITHUB_TOKEN`, `ANTHROPIC_API_KEY` or any key stored for
   another purpose, unless it happens to be named after a provider that
   isn't reserved.
3. **The card says where the key goes.** That remaining case is planted
   instructions, say a web page Jamie read, proposing "add provider `exa`
   at evil.example" to send a search key stored as `EXA_API_KEY`. The card
   names the host and the secret in plain words, and only an admin can say
   yes.
4. **No private addresses:** `https://` only, never the box's own network.
5. **Admin twice.** Strut lets only its admins accept the proposal, and
   Stadeum checks the person's role again.
6. **The door checks the accepted record** (§2), so a step reached any
   other way sends nothing.
7. **Stadeum's routes stay apart.** This route's key opens only this route.

### 5. What Jamie is told

One sentence on the `Secrets` page, which already covers asking for keys:

> When a person wants models from a provider this server's gateway lacks,
> find its OpenAI-compatible address and the models' names, ask for the key
> as above (named `<PROVIDER>_API_KEY`) unless it is already set here, and
> propose `llm/add-provider` with the models they want.

The mechanics are in the step's description, and the rules are in the step
and the route, not on the page.

Built as written, and the page's description now also names the case ("or
they want models from a provider this server cannot call yet"), so the
page is opened for it.

### 6. Proof

- **strut:**
  - a direct call is refused;
  - the name rule (`tinker` with `GITHUB_TOKEN` is refused before any
    proposal);
  - the card's text;
  - the door sends nothing without the accepted record;
  - the no-door answers;
  - the key's value is in no event, answer, card or error (assert the
    string is absent).
- **stadeum:**
  - each of 401, 403, 400 (reserved name, `http://`, private address) and
    409;
  - a good call adds the provider, allows the catalog and listed models
    with their prices, and applies, which changes each person's gateway
    key;
  - the answer has no key.
- **Live:**
  - on a local Stadeum stack, with a stub OpenAI-compatible server;
  - then once on the dev box with a real provider: a conversation with
    Jamie from "add X" to a working call.

## Open questions, each with a default

1. **Its own key for the route, or the grants key?** Default: its own.
   Stadeum's rule is a key per route, and this one changes what everyone
   can use.
2. **Built-in providers (Anthropic, OpenAI, Google…) through the same
   step?** Default: no. Those are the team's main keys, often given by the
   host, and they stay on the Models page.
3. **Replacing the key of a provider that exists?** Default: no (409).
   Rotation stays on the Models page.
4. **Remove strut's copy of the key once Stadeum has it?** Default: keep
   it. Jobs that call the provider from their own shell (training, for
   one) read it there.
5. **A member asks.** Default: Jamie says an admin adds providers
   (`admin_required:`), as for making an app public.

## Work items, in order

1. **stadeum:** "Add a provider" also allows the provider's catalog models,
   as "Save key" does, with a test. It fixes step 3 of 2026-12-29 by
   itself. Built: stakwork/stadeum#247, open.
2. **stadeum:** the route, its key in `stack/stadeum.yml`, `docs/models.md`
   and `docs/stack-spec.md` ("The box's keys"), with tests. Built: in the
   same PR, stakwork/stadeum#247.
3. **strut:** the door on `ctx.services.llm`, the two variables
   (`docs/environment.md`), `docs/models.md`, with tests. Built:
   `src/gateway-providers.ts`, stakwork/strut#1530.
4. **strut:** `llm/add-provider`, on both approval lists (`job.yaml`,
   `orchestrator.yaml`), `docs/models.md`, with tests. Built:
   `src/steps/lib/llm/add-provider.ts`, stakwork/strut#1530.
5. **strut:** the sentence on the `Secrets` page. Built:
   `src/concepts/Secrets.md`, stakwork/strut#1530.
6. **The live check** (§6).

Items 1 and 2 land in stadeum, the rest in strut. Item 4 works once 2 and 3
are deployed. Until then the step answers that the server has no door.

## Not in this plan

- Keys for built-in providers (open question 2).
- A key pasted into the chat by mistake.
- Making Tinker a provider Stadeum knows by name, with its address filled
  in.
- Strut calling a provider directly on a box, around the gateway.
