# Models: aieo, LLM calls, media and cost control

How a model name becomes a client (aieo, `llm.ts`), media models, the model catalog, and the Mothership gateway path.

This file is the reference for one area of strut; [AGENTS.md](../AGENTS.md) is the
index. A change in this area updates this file, not AGENTS.md.

## Stack

| Concern | Choice |
| --- | --- |
| LLM step    | Vercel AI SDK (`ai`) over an aieo-resolved model — lazy-loaded. `ai`, `zod`, `@ai-sdk/anthropic` are **peerDependencies** (see "One copy per process" below); the other provider SDKs (google, openai, xai, openrouter) are strut's own dependencies, pinned exactly. aieo, the provider layer, is strut's own source (`src/aieo/`) |

## Mothership cost control (opt-in)

`plans/mothership-cost-control.md` is the design; `src/mothership.ts` the
module. Strut core knows two generic hooks and nothing about macaroons:

- **`createStrut({ llmAuth })`** — consulted by the `agent`/`llm` steps and
  the chat turn before a model client is built (`src/llm.ts`), with the
  call's context (`kind`, `provider`, `runId`, `workflow`, `stepPath`,
  `actor`, `principal`). Returns `{ apiKey, baseUrl, headers }` to route the
  call through a gateway, or `undefined` to call the provider directly with
  the secrets boundary's key, as always.
- **`createStrut({ resolveActor(c) })`** — who a request is from, as an
  opaque string strut stores and forwards but never interprets (no accounts,
  no login). The default honors `x-strut-actor` only alongside a configured,
  matching `STRUT_API_KEY`; mcp passes its own hook (the verified JWT's `sub`).

**Stamps.** `WorkflowMetadata.owner` is set by the first publish — or the
first schedule — that carries an actor, and changed only by
`PUT /workflows/:name/owner` (gated). `POST /actor/claim { workflows? }`
claims every ownerless workflow (or the named ones) for the request actor and
never takes one someone else owns — the migration for a workspace that
predates owners (seeded lab workflows, script publishes); the topbar's owner
chip offers it as "Claim" / "Claim all unowned". A run
records `actor` (who launched it) and `principal` (who pays: the actor, else
the owner — so an automation's spend lands on the owner) on `run.start` and
the summary, and hands both to every step as `ctx.actor` / `ctx.principal`. A
resume reads the principal back from the log rather than re-deriving it. The
chat's actor is whoever last spoke to it; the builder's runs are billed to
them. `ChatMeta.createdBy` is who STARTED the chat (the first speaker with
an actor, never re-stamped — the chat twin of `owner`), shown in the chat
history list. The UI shows an actor id's first `-` segment
(`web/src/actor.ts`); storage and the wire keep the whole id.
`WorkflowMetadata.maxRunCostUsd` (`PUT /workflows/:name/run-cap`, the
topbar's cap chip) is the run's cap when routed; nothing else reads it. A
package may ship one for its own workflows (`maxRunCostUsd:` in strut.yaml,
docs/packages.md): the install records it on the workflow's version
(`upstream.maxRunCostUsd`). The cap is the admin's when set, else the
package's on the active version, else `STRUT_RUN_MAX_COST_USD`, else $100
(`workflowRunCap`, src/run-cap.ts). A release never touches the admin's.
The cap chip shows the package's while the admin's is unset. A
PUBLIC run (plans/paid-runs.md §7) carries a cap of its own below it, the
smallest of its item's `capUsd`, the workflow's and what is left of its
daily cap: `RunOptions.maxCostUsd` → `run.start` → `ctx.maxCostUsd` →
`LlmAuthContext.maxCostUsd`, and the run link carries the smaller of the
two (`resolveRunCap`, src/run-cap.ts).

**The module.** `createMothership({ dataDir })` → `{ llmAuth, mount(strut) }` (and `grants`, below).
The host mints, once per person and deployment, a delegation for
`strut-agent` (60 days, a cumulative ceiling) and pushes it with that
person's virtual key and the gateway URL: `PUT /llm/delegations/:actor
{ macaroon, apiKey, baseUrl }`, `macaroon` holding the token whatever its
format (`GET` lists `{ actor, exp, delegationId, v, layers? }`,
`v` the token's format so the host can re-mint an old one, and a record
stored before v2 reads as 1; `DELETE` removes; all behind `requireApiKey`).
`layers`, on a v2 or a Baklava one, is what its two layers say of themselves,
the org's then the person's: `{ runId, nonce, iat, exp }` each, never the
proof or secret. The host mints THE SAME delegation in the other format from
them, so what was spent, revoked or killed still is; a run already going is in
the new format from its next call. A token that cannot be read has no `layers`,
and only the deployment key is shown them: a peer or a person who lists gets
the rest.
`GET /llm/mothership` says which formats this strut takes (`{ enabled: true,
delegations: ["v1", "v2", "baklava"] }`; with no `delegations`, an older
strut: v1 and v2). The PUT checks the shape and that it has not expired. Per run strut appends
one link (the run id, the cap, 8 h) and per step a second one that names
`<workflow>.<step>` — the gateway bills the last name — and sends
`x-macaroon`, `x-bf-dim-session-id: <workflow>` and `x-bf-dim-root-agent:
strut-agent`. A chat turn is one link billed as `strut-assistant`. The
format is the delegation's `v`:

- **Baklava**, `v: 3` (Stadeum, the mothership gateway, to replace v2;
  `@stakwork/baklava`, a copy in third_party/baklava whose README says why it
  is a dev dependency): text that starts `bklv1_`, where a macaroon starts
  `eyJ`. A draft format nobody outside has reviewed: strut can hold and extend
  one, and the host mints none until the gateway is told to take them. The app
  is `mothership`. The delegation is two layers, as v2's two blocks: the org's
  to the person (`run_id`, `user_id`, `agents`) and the person's to strut
  (`run_id` = the delegation id, `agent: strut-agent`, `max_usd_micros` = the
  ceiling). Strut's own are `Token.passOn`, each for a fresh Ed25519 key,
  `proof: "carry"`, times in whole seconds: a job's and a run's say how many
  more may follow (`pass`, one less than the layer before), a step's, a chat
  turn's and a grant's say none (`pass: 0`), so nothing can be added to those.
  Caps are whole millionths of a dollar, rounded down. One that comes to 0
  makes no token (0 is refused at the gateway, and a missing cap is no cap): a
  job with less than that left is spent (`job_budget_spent:`). Every layer's
  caps apply and none can be dropped, as on v2. The gateway's refusals are 401s
  coded `baklava_<code>`, and `token_format_not_accepted` for a format it is
  not set to take. A name in a layer (`run_id`, `agent`) is 1 to 256 printable
  ASCII characters with no space or `/`, else `baklava_unknown_term`: a step
  nested so deep that its name is longer is billed as the first 256. A run id
  with any other character reads percent-encoded at the gateway
  (`app-summary:acme%2Fcrm.3`), and one over 256 so fails before the call.
- **v2** (Stadeum, the mothership gateway; gatekey 1.x): a chain of signed
  blocks plus a proof key. The delegation is two blocks: the org's grant to
  the person (`user_id`, `agents: [strut-agent]`) and the person's to strut
  (`agent: strut-agent`, `max_cost_usd` = the ceiling, its `run_id` = the
  delegation id), and its `proof` is the private key of strut's key. Each
  link is gatekey's `attenuate`: a block signed with the proof, naming a
  fresh Ed25519 key that becomes the new proof. So a holder can append but
  never drop a block (the parent's token would need the parent's key):
  `invalid_proof`. A run's block names no agent (strut-agent holds it); a
  step's or a chat turn's names the agent billed. Every block's caps apply
  at the gateway and nothing narrows, so a run cap above the ceiling is no
  error: the delegation's block stops the spend at the ceiling. No
  `max_steps` (a present cap must be non-zero; absent is none).
- **v1** (Hive, stakgraph's gateway on the swarms; gatekey 0.x as the npm
  alias `gatekey-v1`, `src/mothership-v1.ts`): an org-signed user
  authorization + a user-signed standing invocation, extended by keyless
  HMAC links. A link must narrow its parent, so each restates `max_steps: 0`
  and the lineage from `strut-agent`, and a run cap above the ceiling fails
  before any call. Kept while mcp runs strut against the swarms.

Delegations live in a second encrypted `FileSecretStore`
file, `mothership.json` beside `secrets.json`: never on the services bag (no
step can read another user's macaroon), never in the Secrets list. Tests:
`src/mothership.test.ts` checks the built chain as the gateway does, with
gatekey's own verifiers and, for Baklava, its `Verifier` under the gateway's
rules (`src/test-util/gateway-check.ts`: one test body for v2 and Baklava);
`src/test-util/mint-delegation.ts` mints all three. The default server builds it when
`STRUT_MOTHERSHIP=1`; `docker-compose.gateway.yml` + `npm run test:gateway`
run the whole path locally (see "Running"). A chat's model pick is validated
through the same hook, so a strut behind the gateway needs no provider keys.
The grant explains the gateway's refusals in plain words
(`explainExhausted`, `explainRefused`): a spent ceiling is "re-authorize",
and a model or provider the person's virtual key does not allow (Bifrost
governance: `Model 'X' is not allowed`) is "X is not enabled for this
workspace: ask an admin". Every provider asks the hook, Maple, Numes and
Token Factory included (`src/llm.ts` `resolveModel`): aieo sends a grant's
call to the gateway's route for that provider, and Maple, Numes, Token
Factory and a provider only the gateway has (`modelProvider`) ride its OpenAI-compatible route as
`<provider>/<id>`.
A provider that gateway does not hold — Bifrost's 400 "could not auto
resolve a provider", a Numes or Token Factory nobody added as a custom
provider there — is sent again straight to the provider with the
deployment's key (`LlmAuthResult.direct`, `directWhenGatewayLacks` in
src/llm.ts; one warn line per provider), unbilled by the gateway; under
`STRUT_MOTHERSHIP_REQUIRED=1` it is an error naming the provider to add
(`explainUnrouted`).
A routed call the gateway ended for silence — Bifrost closes an upstream
stream that sends no bytes for its idle window
(`network_config.stream_idle_timeout_in_seconds` on the provider, 120 s by
default; no request header changes it) — fails once, as
`GATEWAY_IDLE_TIMEOUT` (`idleTimeoutOnce` in src/llm.ts, the gateway's error
as its `cause`), instead of the SDK sending it twice more: a retry is the
same request, which goes as quiet the same way. Gemini sends a tool call's
arguments only once they are whole, so a big file written in one call is
minutes of silence; on peel 2026-12-07 neon's prototype jobs failed after
three tries of ~2.5 min each, labelled "OpenAI stream failed" because
Gemini and Grok ride the gateway's OpenAI-compatible route. The window
itself is the gateway's to raise.
A routed call (`ResolvedModel.routed`: the grant carried a `baseUrl`) never
uses Anthropic's server-executed web tools — `createWebTools` hands out
aieo's Exa + HTTP shims instead, because Bifrost drops `server_tool_use.input`
on the request path (2026-09-24, swarm38: every builder turn that searched
and then called a tool died with `…server_tool_use.input: Field required`).
So a swarm behind the gateway needs `EXA_API_KEY` for `web_search`; without
it the builder and the agent step have `web_fetch` only.

**Grants: model calls for a machine outside strut** (stakwork/pods PLAN.md
§3.2). `ctx.services.llm.grant({ name, hours })` → `{ id, env, expiresAt }`,
and `revoke(id)`: a pod's apps call the box's gateway themselves, billed to
the run's principal. Strut adds a link of the grant's own to that person's
delegation: its own run id (`grant-<nonce>`, so the
gateway caps it apart from any run), the cap (`STRUT_GRANT_MAX_COST_USD`,
$1000 by default, the owner's call on 2026-11-20; lowered to the
delegation's ceiling when that is less, so a person with a lower spending
limit still gets a grant), an expiry no later than `hours` from now (at most
24; or the person's authorization, when sooner), billed as the grant's
`name` (written as a step's agent name is, `[A-Za-z0-9_.-]`, at most 64). Then it
asks the host for a virtual key under the person's gateway customer:
`POST <STRUT_MOTHERSHIP_GRANTS_URL>` with the grants key
(`Authorization: Bearer <STRUT_MOTHERSHIP_GRANTS_TOKEN>`, else `<STRUT_API_KEY>`) and `x-strut-actor`, body
`{ name, macaroon, max_cost_usd, expires_at }`; it answers `{ id, key,
address }`, the key joined as `<virtual key>.<macaroon>` and the address
the gateway's public route (`https://mothership.<box>`). `env` is the
standard variables: `OPENAI_BASE_URL` (`<address>/openai/v1`),
`ANTHROPIC_BASE_URL` (`<address>/anthropic`) and `GOOGLE_GEMINI_BASE_URL`
(`<address>/genai`, which Google's GenAI SDK, `@google/genai`, reads), with `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and
`GEMINI_API_KEY` each the joined key. No OpenRouter variables: no SDK reads
an OpenRouter base URL from the environment, so an `OPENROUTER_API_KEY`
would send the key to openrouter.ai; OpenRouter's models are on the OpenAI
route as `openrouter/<org>/<id>`. `revoke` is `DELETE <url>/<id>`
with the deployment key and no person (a job's sweep releases with none); a
404 is fine. The `id` is the host's, and is what a step keeps (a job's
hold), never the key. On v2 and Baklava the grant's block binds whoever holds
the key: the pod's code cannot drop it to spend under the person's delegation
(`invalid_proof`, `baklava_bad_signature`). On v1 it does not (gatekey 0.x carries each link's HMAC,
so the pod can present the person's bare delegation), which is why the cap
and the expiry are sent to the host too, and the key's own budget and
deletion hold it. No grant: a
strut without the Mothership, or without `STRUT_MOTHERSHIP_GRANTS_URL`, has
no `llm` on the bag; `grant` answers null when nobody can be billed here (no
principal, or no delegation for them), an error under
`STRUT_MOTHERSHIP_REQUIRED=1`; a host that refuses, a malformed
`STRUT_GRANT_MAX_COST_USD` or an expired delegation is an error. Either way the machine gets no
variables. The runner binds `llm` to the run's principal as it binds
`secrets` (`forPrincipal`, `bindPrincipal`), and a public run gets none: a
grant's spend is outside the run's own cap. Tests: `src/mothership.test.ts`
("grants for a machine outside strut"), against a fake host endpoint.

**Adding a provider to the host's gateway** (plans/add-model-provider.md).
On a box every model call goes through the gateway, so a provider strut
knows, with its key in strut's secrets, is still refused ("tinker is not
enabled on this server") until the gateway has it. The door is
`ctx.services.llm.addProvider(input, value, { proposal, actor })`
(`src/gateway-providers.ts`), on the bag beside `grant` and `revoke`
whenever `STRUT_MOTHERSHIP_PROVIDERS_URL` is set (`createMothership({
providersUrl })`; with it and no grants URL, `grant` answers null and
`revoke` does nothing).
- **`input`** is `addProviderInput`, what `llm/add-provider` asks:
  `{ name, address, key, allow, prices? }`. `name` is the provider's,
  which starts its models' names here; `address` its `https://`
  OpenAI-compatible address; `key` the NAME of the secret its key is
  stored as, which must be `providerKeyName(name)` (`tinker` →
  `TINKER_API_KEY`, `together-ai` → `TOGETHER_AI_API_KEY`), so no proposal
  sends a key stored for anything else, and never one strut keeps for
  itself (`strut` → `STRUT_API_KEY`, `hiddenFromSteps`); `allow` the provider's own ids of
  the models people may pick (the ones strut knows for it are allowed
  anyway); `prices` by id in `allow`, USD per million tokens.
- **The record is the proof.** It sends only when `proposal` names an
  ACCEPTED `llm/add-provider` proposal on disk (`<dataDir>/proposals`), one
  only an admin could accept (`approver: "admin"`), whose input, with the
  admin's edits merged, parses to exactly `input`. Otherwise
  `add_provider_needs_admin:`, and nothing is sent. `value` is the key the
  step read as the run's person; an empty one is refused.
- **The call:** `POST <STRUT_MOTHERSHIP_PROVIDERS_URL>` with
  `Authorization: Bearer <STRUT_MOTHERSHIP_PROVIDERS_TOKEN>` (never
  strut's admin key or the grants key: unset, it refuses), `x-strut-actor`
  the admin who accepted (`decision.by`), body `{ name, address, key:
  <value>, allow, prices }`. Stadeum's route checks that person is an
  admin there too, refuses a private address and a provider that is there
  already (409), adds it and allows its models (stadeum `docs/models.md`,
  "A provider strut adds"). It answers `{ provider, working, reason?,
  allowed }`; a refusal is `add_provider_refused: <url> answered <status>:
  <its error>`.
- **The value** is in the request body alone: in no answer or error, and
  replaced by `[the key]` should the host or the network repeat it.
- Tests: `src/gateway-providers.test.ts`, against a fake host route and
  proposal records on disk.

**The step, `llm/add-provider`** (`src/steps/lib/llm/add-provider.ts`). Jamie
or a job asks; an admin says yes. It is on the orchestrator's and the job's
`tools` and `approve:` lists, `effect: "write"`, `approver: "admin"`.
- **Asked:** the input above. A secret not named after the provider is
  refused at the call, so nothing is proposed. The card (`describe`,
  `addProviderCard`): "Add Tinker as a model provider", "Sends the key
  saved as TINKER_API_KEY to serving.thinkingmachines.dev", the address,
  and each model with its price, or that with none its calls count as $0
  against spending limits.
- **No door, nothing proposed** (`answerGated`): with a gateway
  (`llmAuth`) but no `addProvider`, it refuses (`add_provider_no_door:`, an
  admin adds the provider on the host's Models page). With no gateway
  (Peel, a laptop), a provider strut calls itself is answered `{ provider,
  added: false, note }` (its stored key is all it takes, and whether it is
  set); any other is refused (`add_provider_no_gateway:`).
- **The yes** runs only as the accepted proposal (`ctx.proposal`): it reads
  the key with `ctx.services.secrets` as the person who asked, hands it to
  the door, then makes one short call (`resolveModel` + `stepAuth`, the
  `llm` step's path) to the first model asked that the host allowed, else
  the first it allowed, through the gateway as that person. None when the
  host said the provider refused the key. It answers `{ provider, working,
  reason?, allowed, test?: { ok, model, ms, error? } }`; `outcome` is the
  card's line ("tinker added, 2 models allowed; the test call worked").
  The key's value is replaced by `[the key]` in any error.
- Tests: `src/steps/lib/llm/add-provider.test.ts`: the input's refusals,
  the card, the no-door answers, the yes against a fake door and a stand-in
  gateway, and on a strut the whole ask, a member refused, an admin's yes
  (the host told the admin, the test call billed to the person, the key on
  no record).

## Key concepts

- **Model picker** (`src/llm.ts` + `GET /llm/models`). The chat runs on
  any aieo provider. `POST /chat { model }` (the flyout's picker, or any
  aieo name typed as "Custom…") is validated — provider known, key
  configured — BEFORE anything is persisted (400 otherwise, so a bad
  pick never creates a dead chat) and recorded on `ChatMeta.model` in
  canonical `provider/id` form (three segments for OpenRouter:
  `openrouter/moonshotai/kimi-k2.6`). Every later turn — including
  notification-triggered ones — resolves that; a chat with no pick records
  none, and each of its turns runs on the deployment's default as it is
  then: `STRUT_DEFAULT_MODEL`, else `STRUT_CHAT_MODEL`. Keys come through
  `ctx.services.secrets` (secret store → env) handed to aieo's
  `resolveModel` as `getSecret`, so a key pasted under **Secrets** works
  for the chat and the `agent`/`llm` steps alike (a store key shadows
  the env var of the same name). Everything provider-shaped keys off the
  RESOLVED provider: the web tools (`web_search` + `web_fetch` via aieo's
  `createWebSearch`/`createWebFetch` — native on anthropic, an Exa-backed
  search (`EXA_API_KEY`, store or env) and a guarded HTTP fetch elsewhere;
  `createWebTools` in `src/llm.ts`, shared with the agent step) and the
  output-token cap. Routed through a gateway (`ResolvedModel.routed`), the
  shims serve every provider — see "Mothership cost control".
  `GET /llm/models` lists every model aieo knows — its aliases and every
  Maple, Numes and Token Factory model — each with its `contextLimit`, its
  `pricing` (USD per million tokens) only where strut knows the model's own
  rate (today Maple's, Numes' and Token Factory's; aieo's flat per-provider rate is not a price, and
  prices and windows are to come from bifrost's datasheet:
  plans/aieo-in-strut.md §6–7), its prompt-cache policy `cache` (`promptCachePolicy`,
  `src/aieo/cache.ts`: `mode: "timed" | "implicit" | "none"`, guaranteed `ttlMs`
  for Anthropic 5m/1h and OpenAI GPT-5.6+ 30m, `effortInvalidates` — best-effort
  providers Google Gemini 4, xAI, older OpenAI, OpenRouter non-Anthropic, Maple,
  Numes and Token Factory are `"implicit"`, while `openrouter/anthropic/*` and
  custom/gateway-only providers are `"none"`), and whether it is `available`: listed in
  `STRUT_MODELS` when the host sets it (`listed: true`; the pickers then
  show only those), else its provider has a key (never values); plus the
  default. The step editor offers the same catalog as a datalist on
  `model` fields whose Zod schema carries `.meta({ suggest: "llm-models" })`
  (`FieldDesc.suggest`), and the system prompt names the configured
  providers — or the host's listed models — so the builder only authors
  runnable `model:` values. Jamie's picker drops a remembered pick the
  list no longer has: the turn then sends no `params.model`. A job a turn
  starts or continues runs on the turn's model: its `params.model` (the job
  launcher reads it off the turn's `run.start`), else the model strut's own
  agent ran that turn on (`ctx.turnModel`, which the `agent` step puts on
  its tools' context and job/start and job/continue hand the launcher), so
  a turn on the connected model never starts a job on the job workflow's own
  default (`claude-sonnet-5-5`, which a Mac with only a Google key cannot
  run; 2026-12-28). Jamie's
  cards send their job turns (Fix, a captcha's answer, a stored secret) on
  the viewer's pick, so a conversation and its jobs run on one model.

- **Provider records** (`STRUT_PROVIDERS`, `src/aieo/records.ts`). A host
  adds a provider as data, with no release: a record names an id, an API
  style (`openai` = Chat Completions, `anthropic`, `google`,
  `openrouter`), an endpoint, a key and optional headers, and its models
  are `<id>/<model>`. strut's `resolveModel` reads them per call through
  the secrets boundary and builds a named record's model from it: its own
  endpoint and key, never a Mothership grant (the person's provider is not
  the gateway's to bill); the record's `contextLimit` else 128k; its
  `maxOutputTokens` else 12,288, since OpenAI-compatible hosts refuse a
  `max_tokens` above the model's own; the same first-response timeout as
  every model call (`llmFetch`). A record never replaces a built-in
  provider: an id like `anthropic` is refused, so no record can take a
  built-in's calls off the gateway. A value that does not parse is
  ignored whole with a warning, as `STRUT_MODELS` is, and every other
  provider keeps working.
  A record with `nameRun: true` (strut's field, kept beside aieo's by
  `namingRun`) names the run on each call a step makes: `x-strut-run` (the
  run id) and `x-strut-step` (the step's event path), on that call's copy
  of the record (`runHeaders`). A trainer's proxy joins the tokens it served
  to the run's verdicts that way (specs/EVAL_SPEC.md §9, `GET
  /workflows/:name/samples`). Off by default, and never on a built-in
  provider, so calls through the Mothership and the gateway are unchanged.

- **Recorded calls** (`src/model-calls.ts`, plans/datasets-and-training.md
  item 4). A run whose trial asked (`trial({ record })` → `RunTrial.record`)
  gets `ctx.calls` from the runner, and `resolveModel` then wraps the model
  it builds in `recording`, a language-model middleware, OUTERMOST: it reads
  the call's params (the AI SDK's standardized prompt and tools, before any
  provider's own rewrite such as `imagesBesideToolResults`) and watches the
  answer go by, and changes no request: the agent step's bytes on the wire
  are the same with it on (model-calls.test.ts). A call is written in the
  OpenAI chat format strut sends an OpenAI-compatible model (`chatOf`,
  `answerOf`: `@ai-sdk/openai`'s chat converter's tool outputs, every
  `content` text, a file or an image a line naming it, a call the provider
  ran left out, a model's reasoning kept as the message's
  `reasoning_content`, as the OpenAI-compatible converter sends it back), so
  a dataset is the same whatever provider answered. Whether a call carries
  on from the loop's last is read without the reasoning, and an earlier
  answer keeps its reasoning where the next request carries less of it back. One `RecordedLoop` per agent loop (`{ run, step, model, at,
  last, calls, system, tools, messages, from }`, `from` where the loop's own
  messages begin), named `<step path>@<first call ms>` and written whole at
  each call through `RunStore.putModelCalls`; a call whose request does not
  carry on from the loop's last (a compaction, a new system prompt) starts a
  new one, and the summarizer's call, which carries on, closes the loop
  before it. A failed or cut-off call is not recorded; a write that fails is
  logged and fails no call. A tool the PROVIDER defines has no schema to
  record: `resolveModel({ recordAs })` names the function tool it is
  recorded as, which the agent step passes for Anthropic's own text editor
  (the generic editor every other provider is offered). Off unless asked.

- **`image` core step** (`src/steps/core/image.ts`, specs/SPEC.md §4.1.6a).
  ONE image from a prompt with any image model, through the AI SDK's
  `generateImage`: `{ prompt, model, size?, aspectRatio?, seed?,
  providerOptions?, name?, images? }` → `{ path, url, mediaType, bytes, model, cost,
  usage, revisedPrompt? }`, the file written where the run's files go
  (`src/media.ts`), never in the output — a workflow declares `path` as a
  deliverable (`kind: image`). The model is aieo's `<provider>/<id>`
  (`resolveMediaModel`, llm.ts → aieo `getMediaModel`): `xai/grok-imagine-image`,
  `openai/gpt-image-1-mini`, `google/gemini-2.5-flash-image` /
  `google/imagen-…`, `openrouter/<org>/<model>` (OpenRouter's `/images`
  endpoint: its Gemini image models and FLUX, Recraft, Seedream…);
  anthropic, maple, numes and tokenfactory make none. **Cost is never
  guessed**: what the response reported (OpenRouter's and a gateway's
  `usage.cost`, xAI's `cost_in_usd_ticks` — read off the response by
  aieo's `reportedCostFetch`, which the SDKs' image schemas drop), else the
  model's datasheet price (image tokens, else per image), else the step is
  refused BEFORE the call (`image_unpriced:`); it goes out through
  `withUsage`, so a run's totals and a public run's charge (base + markup ×
  cost) count it. **Through the gateway** (stakgraph-gateway, Bifrost
  transports v2.2.2 / core v1.10.1, probed live 2026-11-12): xai, openai (the
  bare id — `@ai-sdk/openai` sends `response_format` for any id not starting
  `gpt-image-`, which OpenAI refuses) and google ride
  `/openai/v1/images/generations`. Bifrost's own openrouter provider has NO
  image generation (every version to v2.5.1), so an OpenRouter image model
  rides as `openrouter-images/<org>/<model>`: a custom OpenAI-type provider
  on OpenRouter's images API, which the gateway holds from
  stakwork/stakgraph#1859, and which a person's virtual key reaches only once
  Hive lists it among the key's providers (`DEFAULT_PROVIDERS`); until then
  the gateway refuses it, `provider_blocked`. That PR also makes the
  gateway bill image calls (before it, $0: its post-hook read chat and
  responses usage only, so a run's gateway cap did not stop image spend);
  strut's own cost, and so the public charge, is right either way. A kind a
  provider makes with no `routed` entry is refused through a gateway before
  anything is sent, unless the grant allows a direct call. Spends like `llm` and `agent`: in `SPENDING_STEPS`,
  `PAID_OR_SHELL`, `PAID_OR_SHELL_STEPS`, verify's paid types and reach's
  always-allowed set. As an agent's tool the model sees a 0.6× copy
  (`withMedia`). Image models are not in `GET /llm/models` (chat models).
  Several images: a foreach. `video` next is one more `MEDIA_MODELS` key and
  one more thin step on `src/media.ts`. `npm run test:image` (opt-in, the
  keys in the environment) makes one real image per provider, then edits it.

  **An edit** (`images`): files of the run — paths, or what a `human` step's
  `attachments` hands out, so `images: "{{ photo.attachments }}"` transforms
  a worker's photo — read through `ctx.services.artifacts` by the agent's
  loader (`loadListedFiles`, src/ai/attachments.ts: the same caps, 5 MB an
  image), png/jpeg/gif/webp only, and sent as `generateImage`'s
  `prompt: { images, text }`. No list (a step that sent none) draws from the
  prompt alone. What each SDK does with them (read from the pinned
  sources, 2026-11-17): `@ai-sdk/openai` posts multipart to `/images/edits`;
  `@ai-sdk/google` puts them in a Gemini `generateContent` prompt as inline
  data (its Imagen models it refuses outright, edit or not); `@ai-sdk/xai`
  posts JSON to `/images/edits`, the image as a data URL; OpenRouter's
  provider sends them as `/images`'s `input_references` (every image model
  OpenRouter lists takes image input, but the two listed as text-only —
  Recraft V4.1 Flash — were unavailable, so whether OpenRouter refuses or
  ignores a reference such a model cannot take is unknown). No SDK drops
  them. **Edits through the gateway** (stakgraph-gateway as built from
  stakwork/stakgraph#1859 on 2026-11-12: Bifrost transports v2.2.2, commit
  fdeef8e3, its plugin on core v1.10.1; probed live 2026-11-17) ride
  `/openai/v1/images/edits`, Bifrost's image_edit: openai
  (`gpt-image-1-mini`) edits, its usage passed through with
  `input_tokens_details.image_tokens`; google
  (`gemini/gemini-2.5-flash-image`) reached Bifrost's gemini provider as an
  image_edit but was not run, the gateway holding no Google key
  (`no_key_supports_model`) — its gemini provider edits in source
  (generateContent with the images; Imagen's :predict); xai answers
  `unsupported_operation` ("image_edit is not supported by xai provider"),
  nothing sent to xAI; openrouter (`openrouter-images/…`) answers 404: the
  custom provider maps only generation onto OpenRouter's `/v1/images`, and
  OpenRouter has no `/v1/images/edits`. Those two carry no `routedEdits` in
  `MEDIA_MODELS`: their edit is refused before anything is sent, unless the
  grant allows a direct call (`resolveMediaModel(kind, { edit })` →
  `mediaProviders(kind, edit)`). A mask is not offered (xAI ignores one).
  **Cost**: OpenAI reports an edit's input image tokens
  (`input_tokens_details.image_tokens`), priced at the datasheet's
  `input_cost_per_image_token`; Gemini counts the image in its input tokens,
  priced at its input rate (the same for text and images); xAI and
  OpenRouter report the whole call's cost (an xAI edit $0.022 against $0.02).
  An OpenAI response without `input_tokens_details` would price every input
  token at the text rate, an undercount; none was seen, direct or through
  the gateway.
  A 5 MB (2600×2600) JPEG edits on xAI, OpenRouter (FLUX.2 klein) and OpenAI,
  direct and through the gateway: no downscale.

- **`decide` core step** (`src/steps/core/decide.ts`, specs/SPEC.md §4.1.6b).
  Typed questions about one state, answered by a DECISION model:
  `{ state, questions: { <name>: { type: boolean | choice | score,
  instructions, criteria? } }, attachments?, model?, provider? }` →
  `{ answers, model, usage, cost, unseen? }`, each answer `{ type: boolean, probability }`, `{ type:
  choice, choice, probabilities? }` or `{ type: score, score,
  probabilities? }`. No text is written: it is the judgment in a workflow's
  control flow (route, gate, rank), branched on with an `if`. It is the AI
  SDK's `experimental_decide` through `src/evaluate.ts` (`modelEvaluate`),
  the decider `graph/walk` already used, on the model
  `resolveEvaluationModel` (llm.ts) picks: a decision model aieo knows
  (`isDecisionModel`: Gemini Decision, `google/gemini-decision-2`) through
  `resolveMediaModel("decision", …)`; TypeSafe's `jev`; else any language
  model wrapped in the SDK's `DecisionLanguageModel` (one structured-output
  call, no probabilities for choice or score).

  **Files** (`attachments`, as the agent step's: default `true`, the files
  the run was launched with — a screenshot a person attached in a chat that
  started the job — `false` none, a list those files of the run; here and in
  `graph/walk`, whose every hop shows them): read by `attachedFiles`
  (src/ai/attachments.ts), turned into parts after the state by
  `decisionParts` (src/evaluate.ts), each named `[attachment] <name>
  (<type>)` and then shown as a file when the resolved model takes its type
  (`ResolvedEvaluationModel.media`: Gemini Decision directly images, PDFs,
  audio and video, aieo `decisionMedia`; through a gateway png, jpeg, webp
  and gif, the only file the OpenAI-compatible client sends being an image
  URL; jev png and jpeg; the language-model adapter images), else as its
  text (text, Word), else named in `unseen` and left out — a person's PDF
  never fails a walk on a gateway that cannot carry it. Live 2026-12-18: a
  checkout screenshot ("Payment failed, card declined") beside "why does
  this keep happening?" moved "is it Billing?" from 0.32 to 0.99 and the
  walk's start from Auth to Billing, for ~1,100 more input tokens
  ($0.0001), directly and through the Mothership alike. `decisionState`
  sends a JSON list as one value: the SDK reads a bare array as parts.

  No model (here, in
  `graph/walk` and the builder's walk tool): `DEFAULT_DECISION_MODEL`,
  Gemini Decision, where Google can answer (`googleReachable`: a gateway
  hook on the call, or a Google key in the secret store or env, and never
  when the host's `STRUT_MODELS` names no `google/` model, which stadeum
  writes only for the providers its gateway has a key for); else jev when
  its key is set (those two are `defaultDecisionModel`, all that
  `context/memory` and `context/pages` take unasked: a language model is a generative call per
  hop, in front of every turn); else the deployment's language model. Through a stadeum
  gateway whose admin has saved a model list, each person's virtual key
  allows only the listed models, and that list comes from
  `GET /llm/models`, which has no decision model: the call is refused
  ("not allowed for virtual key") until stadeum allows it. Not in
  `GET /llm/models` (chat models). Spends like `llm`: `SPENDING_STEPS`,
  `PAID_OR_SHELL`, `PAID_OR_SHELL_STEPS`, verify's paid steps,
  `ALWAYS_IN_REACH`.

  **Gemini Decision** (released 2026-12-15): Gemini's Decisions API,
  `POST /v1beta/decisions` with the Gemini key, not `generateContent`; a
  question's type is `noul` (boolean), `choice` or `score`; 2 to 255 options
  or levels; questions are answered in parallel against the shared input,
  which is billed once: $0.10 per million input tokens, no output tokens
  (`GEMINI_DECISION_PRICES` in aieo until the datasheet has the row; the
  Mothership's datasheet has had `gemini/gemini-decision-2` at `1e-7` per
  token, `mode: decisions`, since its 2026-12-07 image). `@ai-sdk/google`
  ≥ 4.0.141 calls it natively (`decisionModel`); before that its
  `evaluationModel` was a structured-output wrapper. A reply whose answers
  are not exactly the questions asked fails the call, and a refusal of any
  one question fails all of them (`Experimental_DecisionRefusalError`).
  **Through the gateway** a grant sends it to the OpenAI-compatible route's
  OpenAI Decisions API, `<gateway>/openai/v1/decisions`, the model named
  `gemini/gemini-decision-2` (`@ai-sdk/openai`'s `decisionModel`); Bifrost
  (core v1.16, transports v2.6.0) hands it to its gemini provider, which
  calls `/v1beta/decisions`. Probed live 2026-12-18 against
  `ghcr.io/stakwork/mothership:stable`: 200 in ~200 ms, the gateway's log
  priced the call as strut did, but the Mothership's own budget hook counted
  it as $0 (`callUsageOf` in its `internal/hooks/llm_posthook.go` reads
  only chat, responses and image results), so a decision call is not yet
  held to a person's cap. A refusal is explained as any model's is
  (`explainingDecision`, llm.ts): the SDK has no wrapper for a decision
  model, so it is the model itself with its call replaced; wrapped as an
  image model, as it was until 2026-12-24, no decision went through the
  Mothership at all. A virtual key needs `key_ids: ["*"]` on its
  gemini entry, as Stadeum writes it, or the gateway answers
  `no_key_supports_model`.

## Files

What each file and folder in this area is, in the order of the tree.

### `aieo/`

the npm package `aieo` (plans/aieo-in-strut.md), built from `src/aieo/` for the repos that still take it from npm (Hive, staklink, mcp): package.json (its version, the provider SDK pins — `src/aieo/pins.test.ts` holds them equal to strut's), tsup.config.js (entry ../src/aieo/index.ts; anthropic, google, openai and provider-utils inlined, as aieo always shipped), tsconfig.json for the build, scripts/ (the live probes: `npm --prefix aieo run try-numes`, keys from strut's `.env`). Nothing strut runs. `npm run build:aieo` → `aieo/dist/` (gitignored; tsup via npx, never a strut dependency), after `aieo/check-install.mjs` refuses an install whose inlined SDKs are not the pinned ones (0.2.8 shipped @ai-sdk/anthropic 4.0.60 from a stale checkout); published by hand: `yarn install --frozen-lockfile`, bump `aieo/package.json`, `npm run build:aieo`, `npm publish ./aieo`. strut itself has no aieo version: it runs `src/aieo/` at its own commit

### `src/aieo/`

aieo, the model layer (moved from stakwork/stakgraph's mcp/src/aieo, history kept): model names → a working AI SDK client (resolve.ts: aliases, `provider/id`, the OpenRouter prefix trap; cache.ts: pure, zero-dependency `promptCachePolicy(provider, modelId, requestedTtl?)` and `splitCanonicalModel` — single source of truth for per-provider prompt-cache behavior: Anthropic timed 5m/1h, OpenAI GPT-5.6+ timed 30m, Google/xAI/pre-5.6 OpenAI/OpenRouter non-Anthropic/Maple/Numes/Token Factory implicit best-effort, `openrouter/anthropic/*` and custom/gateway providers/ACP none — re-exported from provider.ts and index.ts; provider.ts: keys and their companion headers, each provider's client and quirks — thinking rules, Maple's reasoning efforts, gateway paths — output caps, context windows, prices, `computeSessionCost`; the MODEL CATALOG, bifrost's datasheet as data — `loadModelCatalog`, the gateway's key rule, `getModelPrice`, consulted after Maple's and Numes' own tables and before the hand-kept ones, and an image model's prices (`getImagePrice`: image tokens or per image, never OpenRouter's rows, which are not what it charges; `computeImageCost`); `STRUT_MODEL_CATALOG`; MEDIA MODELS — `getMediaModel(kind, provider)` / resolve.ts `resolveMediaModel`: one `connect` (key, gateway, headers, fetch) shared with `getModel`, and one table, `MEDIA_MODELS`, of which providers make each kind (`image`: openai, google, xai, openrouter; `decision`: google, Gemini Decision, with `isDecisionModel` saying which names are one) and how each rides a gateway's OpenAI-compatible route — openrouter as the gateway's `openrouter-images` custom provider, Bifrost's own having no image generation — and which of them the gateway also EDITS for (`routedEdits`: openai, google); `mediaProviders(kind, edit?)`; a response's reported cost (`usage.cost`, xAI's ticks) put on the call's provider metadata, `mediaCostOf`; a kind is one more key in the table), the web tools (search.ts: native Anthropic or Exa; fetch.ts: native or a guarded HTTP fetch, citations), usage, and the helpers its npm users call (`callModel`, `ConversationStorage`). Strut imports it only through `loadAieo()` (llm.ts), lazily: its index loads every provider SDK (`src/aieo/cache.ts` alone has zero dependencies so strut can import it synchronously). Its own env reads go through `env.ts` (`useEnv`), the one file env.test.ts lets read `process.env`. Its six suites sit beside the sources; the npm package is `aieo/` at the root structured.ts: `generateObjectText({ model, provider, schema, … })`, the one way strut asks a model for an object (the `llm` step with a `schema`, a journey's judge, aieo's `callGenerateObject`): the provider's JSON output mode, or, for a provider in `OBJECT_BY_TOOL`, one required tool (`answer`) whose input is the object. Tinker is the one there: Tinker Serving ignores `response_format` (Inkling 2 Small and Mini answered prose to `json_schema` and `json_object` alike, 2026-12-29) and honors a required tool call; `required` and not the tool by name, which Inkling 2 Mini once answered with no call.

### `src/llm.ts`

resolveModel()/resolveCanonicalModel()/listModelOptions()/loadAieo(): strut's glue over aieo's resolve.ts (src/aieo/) — the chat, agent + llm steps resolve model NAME → provider/id/LanguageModel/output cap here; keys via ctx.services.secrets (store → env); backs GET /llm/models (each `ModelOption` carries `cache` from `promptCachePolicy`). `resolveCanonicalModel` is the keyless canonical resolver (built-in providers/aliases, `STRUT_PROVIDERS`, gateway-only `STRUT_MODELS`) used for conversation launch effort-lock checks. Also the `llmAuth` seam (plans/mothership-cost-control.md §1): a host hook that returns {apiKey, baseUrl, headers} per call, consulted before the client is built; `stepAuth(ctx)` builds a step's call context. `resolveMediaModel(kind, opts)`: the same for a media model (the `image` step, a decision model) — the grant's gateway when it routes that kind for the provider (for an `edit`, edits it), else direct only where the grant allows (`direct`), else refused before anything is sent

### `src/model-calls.ts`

a trial's recorded model calls ("Recorded calls" above): `recording(model, { calls, run, step, model, recordAs? })` (the middleware `resolveModel` puts outermost when `ctx.calls` is set), `chatOf(prompt)` and `answerOf(content)` (an AI SDK prompt and answer in the OpenAI chat format, pure), the types `RecordedLoop`, `ChatMessage`, `ToolSpec`. Read back by `trials.dataset` (src/datasets.ts, docs/knowledge.md). Tested in src/model-calls.test.ts (a mock model, and the agent step against an Anthropic stand-in: the same request bytes with it on)

### `src/media.ts`

what a MEDIA step shares (`image` now, `video` next): `saveMedia` — the file where the run's files go (the run's artifacts, or the job's directory on a job run, a `job.update` to a listening host: browser screenshots' rule), `mediaFileName` (the author's `name`, else the step's place in the run — `each-3-pic` in a foreach — led by the run id on a job run), `imagePreview` (the 0.6× copy a model is shown, `sharp`, skipped where it cannot load)

### `src/media-seed.ts`

`image-gen` (src/workflows/image-gen.yaml), seeded at boot by content hash in category `media` like `private-ask`; `createStrut({ mediaWorkflows: false })` seeds none

### `src/mothership.ts`

OPT-IN Mothership cost control (plans/mothership-cost-control.md §3): createMothership({ dataDir, grantsUrl?, providersUrl? }) → { llmAuth, grants?, mount }. `grants` is `ctx.services.llm` (model calls for a machine outside strut, a key the host makes per grant: "Grants" above; with `providersUrl`, `addProvider` too: "Adding a provider to the host's gateway" above). The host pushes one standing delegation per person (PUT /llm/delegations/:actor); strut extends it with a link per run and per step so the gateway bills user × workflow × step and caps the run. `openDelegation` picks the format: Baklava (`bklv1_…`, `@stakwork/baklava`) and v2 (gatekey 1.x, signed blocks with a proof key) here, v1 in src/mothership-v1.ts; each hands back a `Link` (`extend`, `encode`). Delegations live in a second encrypted file (mothership.json), never on the services bag. A public run's own cap (`LlmAuthContext.maxCostUsd`, from `ctx.maxCostUsd` through `stepAuth`) makes the run link carry the smaller of it and the workflow's (src/run-cap.ts). Core never imports it

### `src/gateway-providers.ts`

The providers door, `ctx.services.llm.addProvider` ("Adding a provider to the host's gateway" above): `addProviderInput` (what `llm/add-provider` asks), `providerKeyName` (the secret a provider's key must be stored as), and `createProvidersDoor({ url, dataDir })`, which sends a stored key to the host's gateway only for an admin's accepted proposal on disk. Light: zod, the env and the proposal records, so the step can import its schema.

### `src/mothership-v1.ts`

`openV1`: a macaroon v1 delegation (gatekey 0.x through the `gatekey-v1` npm alias; what Hive mints and stakgraph's gateway on the swarms reads), checked and opened as a `Link` that appends keyless HMAC links restating `max_steps: 0` and the agent lineage. Loaded only for a `v: 1` delegation; delete it and the alias when the swarms retire

### `src/steps/lib/llm/`

llm/add-provider: a model provider added to the host's gateway from a key saved here, on an admin's yes ("The step, `llm/add-provider`" above).

llm/models: the model catalog `GET /llm/models` serves (every model aieo knows, each `available` when the host's `STRUT_MODELS` lists it or, with no list, when its provider has a key here; the deployment's default) over `ctx.services.llmModels`, the one list both read — what strut's own assistant app's model picker reads (plans/jamie-app.md §5). Not the `llm` core step: it calls no model

A small non-agent model call outside any run: the app version summary (`src/apps/summary.ts`, docs/apps.md) calls `resolveModel({ model: "haiku", secrets, llmAuth })` with a `chat` auth (`chatId: app-summary:<name>`, `turn`: the version's number, `principal`: the publisher — the run's principal, else the actor) and `generateText`, in the background of a publish; a failure is a warning, never an error.
