# Local desktop setup + speech-to-text (sherpa-onnx)

Context: we want strut to run as a **child process of a native desktop app**
(Swift on macOS, Kotlin on the JVM/Windows/Linux) with the existing web UI
shown in a webview, and we want **speech-to-text** that works the same way
whether strut is that local child process or a server that a mobile app talks
to. This doc covers both: what it takes to package strut for local use, and how
STT lands in strut via [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx).

Status: §2 (desktop packaging + host contract) and §4 (STT) are built on
`main`; §3 and §4.8 are not. Struck-through items are done. Findings are from
reading the tree as of 2026-09-04, updated 2026-09-08. The client-facing
contract, including how to obtain and spawn strut, is
`native-dictation-client.md`.

---

## 0. Decisions up front

- **STT runs inside strut, not in the host app.** Strut is the process we
  package on every platform, so the recognizer lives there and native clients
  only capture audio and send it. The Swift/Kotlin sherpa bindings are
  reserved for a future offline-only mobile mode.
- **Streaming dictation is the product surface; there is no STT workflow
  step in v1.** Workflows sit *around* the recognizer as the learning loop
  ("dream cycles", §4.8), not in front of it. A batch `audio/transcribe`
  step can come later if a server workflow needs one.
- **Model family: Zipformer/NeMo transducers.** They are the only sherpa
  models that accept hotwords (contextual biasing), which is the mechanism
  the dream cycle drives. Whisper/Moonshine/SenseVoice are out (§4.2).
- **Desktop ships strut as a staged directory** (`build/` + `node_modules/` +
  `web/dist/` + a `desktop.js` launcher) run by a Node the host provides, not
  a single-file executable, for the first cut. Single-file (SEA / Bun / Deno
  compile) is a later optimization once the step loader no longer scans
  directories next to the running module (§2.2).
- **Desktop defaults to the filesystem workspace** (`STRUT_WORKSPACE_BACKEND=fs`).
  Graph features need a Neo4j the app doesn't ship (§3).
- **Native addons ship beside the binary, one platform each**, never
  embedded. This applies to `sherpa-onnx-node` and, if we keep it, to
  `onnxruntime-node`.

---

## 1. Topologies we must support

| Topology | Who runs strut | Audio path | Notes |
|---|---|---|---|
| Desktop app | child process, `127.0.0.1:<port>` | host captures mic → local HTTP/WS | webview loads `web/dist` from the same origin |
| Mobile app | remote server | app captures mic → HTTPS/WSS | same routes, different base URL |
| Server workflow (later) | server | files already on disk / artifacts | batch `audio/transcribe` step, not in v1 |
| Offline mobile (later) | none | on-device sherpa binding | out of scope; keep API shape identical |

The only client-side difference between rows 1 and 2 is the base URL and how
the API key is obtained.

---

## 2. Local (desktop) setup

### 2.1 What already works

- Server is Hono on `@hono/node-server`; `listen()` takes a port
  (`createStrut.ts` ~L1892).
- `web/dist` is a static Vite bundle. The frontend calls the API through a
  relative `BASE`, so a webview pointed at `http://127.0.0.1:<port>` needs no
  frontend change.
- `STRUT_API_KEY` gating exists (`auth.ts`).
- Heavy deps (AI SDK providers, `@huggingface/transformers`, gdrive/octokit)
  are already `await import()`-ed lazily.

### 2.2 Blockers, in order of importance

1. **Neo4j is a boot dependency by default.** `graph/wiring.ts` verifies bolt
   at startup. Desktop launches with `STRUT_WORKSPACE_BACKEND=fs`. Consequence:
   `graph/*` steps and embeddings are unavailable locally unless the user
   points `NEO4J_*` at a reachable instance (allowed, just not default).
2. **Step discovery scans directories relative to `import.meta.url`**
   (`steps/registry.ts` `LIB_DIR` / `CORE_DIR` + `readdir` + dynamic
   `import()`). This is fine for "Node + bundle dir" packaging as long as the
   step files ship as real files. It breaks any single-file build. Fix when we
   go single-file: a build-time generated step manifest (static imports) with
   `readdir` only for custom steps.
3. ~~**Custom steps are materialized to disk and `import "strut"`.**~~ Done:
   a module resolve hook (`src/strut-resolve-hook.ts`, registered by the
   step registry) maps the bare specifier to the running strut's own entry,
   so the workspace can live anywhere (Application Support on desktop) and
   steps get the same module instance the server runs. A one-line
   `package.json` (`"type": "module"`) is written beside the custom steps so
   tsx in dev treats them as ESM out of tree, as Node already does.
4. ~~**`web/dist` is resolved relative to the module.**~~ Done: `STRUT_WEB_DIST`
   (or the `webDist` option) overrides it.
5. ~~**Bind address.**~~ Done: `STRUT_HOST` (default unchanged for servers;
   desktop passes `127.0.0.1`), and `STRUT_PORT=0` resolves to the bound port.
6. **Subprocesses** (`shell.ts`): the agent's `bash` tool spawns `bash`, the
   `exec` step spawns the program directly (no shell). macOS/Linux fine;
   Windows needs either Git-Bash detection or a `STRUT_SHELL` override for
   the bash tool, and `exec` depends on whatever the host has on PATH (no
   python/ffmpeg ships in the bundle). Not blocking for a macOS-first release.
7. ~~**Native addons** (`onnxruntime-node`, `sharp` via transformers).~~
   Done: `package:desktop` ships transformers.js + onnxruntime-node (the
   binding and its `libonnxruntime` moved into `native/`, onnxruntime-web
   left out) for graph search on Ladybug; `--no-embeddings` leaves the stack
   out (§2.3). sherpa ships its own `libonnxruntime` inside its platform package.

### 2.3 Packaging: phase A (ship this first)

Inside the app bundle (macOS `Contents/Resources/strut/`, similar on others):

```
strut/
  desktop.js               # launcher: desktop defaults, then build/server.js
  strut                    # sh wrapper over desktop.js (tarball users)
  package.json
  build/                   # tsc output; steps as loose files (registry scans them)
  web/dist/                # Vite output
  node_modules/            # --omit=dev; sherpa's and Ladybug's loaders pointed at native/
  native/                  # sherpa-onnx.node, lbugjs.node + the dylibs they link, libvector/libfts.lbug_extension: all the host signs
  desktop.json             # what was staged (ladybug, ladybugExtensions, embeddings, stt): desktop.js's defaults
```

plus a Node binary the host provides (not staged; 22.18 or newer: strut needs
22, and `.ts` custom steps load through Node's type stripping, default from
22.18; `desktop.js` refuses older). No esbuild
bundle: the step loader scans `build/steps/**`, and the sherpa addon has to
be a real file anyway, so there is nothing to gain from bundling yet (§2.4).

- **Built by `npm run package:desktop -- --smoke --tar`** (`scripts/package-desktop.mjs`):
  tsc + vite, stage `package.json` + `build/` + `web/dist/` + the two entry
  points, copy the production closure out of the root `node_modules` to the
  same relative paths (first checked to be yarn.lock's install: its
  `.yarn-integrity` entries must equal the lockfile's; then every staged
  version is checked against the installed tree's at the same path, so
  nothing floats to npm's newest) with a throwing stub for each
  optional package left out (so resolution never walks up past the bundle),
  keep one
  `sherpa-onnx-<platform>` and only this platform's `onnxruntime-node`
  binaries, move that package's addon + the dylibs it links into `native/`
  (the one directory the host code-signs; the unlinked C++ API dylib is
  dropped, and a binary anywhere else fails the build) and point
  `sherpa-onnx-node`'s loader at it. Darwin targets also get LadybugDB
  (`@ladybugdb/core`, pinned like sherpa): `lbugjs.node` moves to `native/`
  beside `libssl.3` + `libcrypto.3` copied from the build machine's Homebrew
  `openssl@3` (its rpaths name only Homebrew/MacPorts), install names
  `@rpath/…`, rpath `@loader_path`, ad-hoc re-signed, license in
  `licenses/OpenSSL.txt` (outside `native/`, which holds only binaries); the build fails if a load command still names
  `/opt/homebrew`, `/usr/local` or `/opt/local`. Beside the addon go the
  two extensions the graph backend REQUIRES (`plans/ladybug-backend.md`
  ruling 4), `libvector` + `libfts.lbug_extension`, versioned with the
  Ladybug CORE (`0.21.0` for `@ladybugdb/core` 0.21.2): the packager takes
  strut's PINNED copies (`src/graph/ladybug/extensions.ts`, sha256 per
  platform for the installed core — never Ladybug's `INSTALL`, whose files
  extension.ladybugdb.com rebuilds under the same version), refuses a core
  with no pins, checks that every `lbug::` symbol each file imports is one
  the staged addon exports (`nm`, either arch, so a cross-stage gets it
  too), and, on the build machine's own platform, loads both into the
  staged addon before `desktop.json` names them. `desktop.json` records what was staged, and
  `desktop.js` boots on the **Ladybug workspace** (`STRUT_WORKSPACE_BACKEND=
  ladybug`, `STRUT_LADYBUG_EXTENSION_DIR=native/`, `STRUT_GRAPH_EMBEDDINGS=
  off` without the embeddings stack) when the addon and both extensions are
  there — a filesystem workspace found under the data dir is imported into
  the file at that first boot (§3.1). No darwin target or no
  matching `openssl@3` (a darwin-x64 cross-stage on Apple silicon): Ladybug
  is left out with a warning and the launcher stays on fs. `--no-stt`
  leaves sherpa out; `/audio` then answers 501 "stt not available". Then
  (`--smoke`) spawn `desktop.js` from a temp dir with only `STRUT_WORKSPACE`
  and `STRUT_CACHE_DIR` set, parse the ready line for port + key, and check
  `/health` (`workspace.backend` is `ladybug` with Ladybug staged, and a
  workflow published over the API reads back — the graph store serves),
  `/steps` (a workspace step that `import "strut"`),
  `/audio/models` (`available: true`, or the 501 under `--no-stt`), the UI,
  that closing stdin under `STRUT_EXIT_ON_STDIN_EOF=1` exits it, and that
  Ladybug opens and queries a database from the copy with `DYLD_*` cleared
  and both extensions loaded from `native/`, every image that loads
  (libssl/libcrypto and the extensions included) from `native/`,
  and that each stub answers an import with its "not in this build" error. `--tar` writes
  `strut-<platform>.tar.gz`; `--platform` cross-stages, fetching only the
  target's addon package, at the wrapper's version from the installed tree
  (sherpa 1.13.7 today), never npm's newest.
- **Released by `.github/workflows/strut-desktop.yml`** on a `v*` tag:
  darwin-arm64 (smoke-tested on the runner) and darwin-x64 (cross-staged)
  tarballs as release assets.
- Measured (darwin-arm64, 2026-09-07): **99 MB** before the Node binary and
  models, with the defaults: the embeddings stack uninstalled
  (`@huggingface/transformers` + `onnxruntime-web`/`-node` + `sharp`,
  ~200 MB — MiniLM only serves graph search, which needs Neo4j; `--embeddings`
  keeps it and `graph/embeddings.ts` fails with a clear message without it)
  and sourcemaps/typings/docs stripped (~70 MB). Largest pieces left: sherpa
  34 MB, `aieo` 15 MB (its nested `ai`/`@ai-sdk`/`zod` copies — align
  versions to dedupe), `react-dom` 7 MB. Three Mach-O binaries to sign, all in
  `native/` (the sherpa addon and the two dylibs it links; all ad-hoc signed
  as shipped). With Ladybug (2026-10-13, darwin-arm64): 115 MB, `native/`
  61 MB (`lbugjs.node` 21 MB, OpenSSL 6 MB), six Mach-O files; `--no-stt`
  81 MB, `native/` 27 MB. With its two extensions (2026-10-14): 117 MB,
  eight Mach-O files (`libfts` 1.6 MB, `libvector` 0.8 MB), the smoke
  booting the server on the Ladybug workspace. `lbugjs.node` 0.21.2 is built for macOS 26
  (`minos`), Homebrew's OpenSSL for the build machine's macOS. The
  earlier ~150 MB estimate assumed an esbuild bundle, which the step loader
  rules out for now (§2.4).

### 2.4 Packaging: phase B (single binary, later)

Only after §2.2 items 2–4 are done. Candidates: Node SEA (requires CJS entry +
`sea-config` assets), Bun `--compile`, Deno `compile` (already installed on
dev machines). All three still need native addons beside the binary. Do not
start this until phase A is in users' hands.

### 2.5 Host ↔ strut contract

(What the host does past this — the chain to the person's orgs, rooms, the
wake turn — is `specs/DESKTOP.md`.)

Host spawns `node <dir>/desktop.js` (done). The launcher applies these
defaults; each is an env override, so a host can set none of them:

| Var | Launcher default | Host override |
|---|---|---|
| `STRUT_HOST` | `127.0.0.1` | — |
| `STRUT_PORT` | `0` (let the OS pick) | — |
| `STRUT_WORKSPACE` | `~/Library/Application Support/strut/workspace` (XDG / `%APPDATA%` elsewhere) | `<App>`-specific dir if wanted |
| `STRUT_WORKSPACE_BACKEND` | `fs` | — |
| `STRUT_WEB_DIST` | the staged `web/dist` | — |
| `STRUT_CACHE_DIR` | `~/Library/Caches` (models at `<cache>/strut/models`, shared by MiniLM and sherpa, §4.5) | or `STRUT_MODEL_DIR` |
| `STRUT_API_KEY` | random per launch, printed on the ready line | host-generated key |
| `STRUT_SECRET_KEY` | unset (secrets file only obfuscated; boot warning) | stable per install, from the OS keychain |
| `ANTHROPIC_API_KEY` etc. | unset | from the host's settings UI |
| `STRUT_EXIT_ON_STDIN_EOF` | unset | `1`, with a stdin pipe the host holds open: strut exits when it closes |
| `STRUT_SOLO` | `1` (one person's strut: Jamie shows no Share and no Everyone) | `0` to show them |
| `STRUT_JAMIE_CONNECT` | `0` (Jamie shows no Connect: Peel cannot reach a strut on loopback to link) | unset to show it |

Protocol:

- strut prints one JSON line on stdout when ready (done):
  `{"event":"ready","port":51234,"host":"127.0.0.1","key":"…"}`, after the
  human lines (`key` is present because the launcher sets `STRUT_READY_KEY=1`;
  a plain `node build/server.js` omits it). The launcher also prints the UI
  URL with `?key=` on stderr, and `--open` launches it in the browser.
  `listen()` rejects on a bind failure instead of crashing.
- Host loads the webview at `http://127.0.0.1:<port>/?key=<STRUT_API_KEY>`
  (done): the UI stores the key in `sessionStorage`, strips it from the URL,
  and sends it as a bearer on every request and as `?key=` on the dictation
  socket. Settings → Connection also accepts a pasted key (`localStorage`).
- Host kills the child on quit. strut already handles `SIGTERM` via the run
  store's durable resume, so a hard kill is recoverable. A host that can
  die without quitting (crash, force quit) also sets
  `STRUT_EXIT_ON_STDIN_EOF=1` and keeps a stdin pipe open: the kernel
  closes it with the host and the launcher exits.
- Health: `GET /health` (unauthenticated) so the host can detect a crashed
  child and restart it.

Webview notes: WKWebView allows plain HTTP to localhost without ATS
exemptions. Compose Desktop has no built-in webview; use JCEF/KCEF (or JavaFX
WebView). Microphone capture stays in the host, not the webview (§4.6).

---

## 3. Embeddings without Neo4j (brief)

- Inference is not the problem. `@huggingface/transformers` runs MiniLM on
  the WASM backend (`onnxruntime-web`, already a dep) with identical vectors.
  Force `device: "wasm"` in `graph/embeddings.ts` when `onnxruntime-node`
  isn't present. Also make `allowLocalModels` configurable so a bundled model
  under `STRUT_MODEL_DIR` is used offline.
- **Storage is the open decision.** Vectors live in Neo4j vector indexes. With
  the fs backend there is nowhere to write them. Options, cheapest first:
  1. Desktop connects to a remote/Docker Neo4j (zero code).
  2. Small local vector store for the fs backend (sqlite-vec, or flat file +
     brute-force cosine; 384-dim MiniLM is fine to ~50k vectors).
  3. **Embedded graph DB (LadybugDB)** — a real local graph backend, not just
     vectors. See §3.1.
  4. Embed Neo4j + JRE in the app (heavy; last resort).
- Not required for STT. Defer until a desktop feature actually needs search.

### 3.1 LadybugDB as a local graph backend

**BUILT — `plans/ladybug-backend.md` (2026-10-14).** The spike suggested
below was run, the conform-or-not question answered there (jarvis-shaped
rows in Ladybug-native tables: one `Node` table, a rel table per edge type,
ten types declared in code), and all four slices landed: the desktop
package boots on `STRUT_WORKSPACE_BACKEND=ladybug` — the workspace store,
claims, run projection and Concept search on one file under the data dir,
`<dataDir>/graph/graph.lbug` — and imports a filesystem workspace it finds
there at the first boot (`src/graph/fs-import.ts`). The embeddings stack
ships by default (MiniLM is downloaded on first use; a load that fails
leaves the file keyword-only until the next start); `--no-embeddings`
leaves it out, and the file's search is fulltext-only. What follows is the original sketch, kept for the reasoning.

- **What it is.** [LadybugDB](https://github.com/LadybugDB/ladybug) is the
  maintained fork of Kuzu (Kuzu was acquired by Apple and archived late 2025;
  do not build on it). MIT, embedded, single file on disk, Cypher, Node
  bindings (`@ladybugdb/core`, native addon), disk-based HNSW vector index
  and full-text search as loadable extensions.
- **Why it's attractive.** One engine covers the graph workspace store, run
  projection, `graph/*` steps, and vector + fulltext search, all in a file
  under the app-support dir. No JVM, no daemon, no port. Strictly more than
  option 2 for similar packaging cost.
- **Why it's not a driver swap.** The seam is good: every query goes through
  `Bolt` (`graph/bolt.ts`), ~50 Cypher call sites across ~11 files, and the
  `GraphBackend` interface + storage conformance tests already exist. But
  the Cypher is Neo4j-shaped:
  - Ladybug is schema-first (`CREATE NODE TABLE`, typed columns, primary
    key). Strut does schema-less multi-label `MERGE` with labels computed at
    runtime (`node-writer.ts` ~L568: type + `Node` + `Data_Bank` +
    `Domain_*`). Ladybug's multi-label patterns are query-side, not a node
    carrying N labels.
  - `CREATE CONSTRAINT / VECTOR INDEX / FULLTEXT INDEX`, `CALL db.*`, and
    the three `apoc.*` uses all need rewriting to Ladybug's
    `CREATE_VECTOR_INDEX` / `CREATE_FTS_INDEX` and query functions.
  - Vector and FTS are separate shared libraries loaded at runtime. For an
    offline desktop they ship beside the binary, same rule as native addons
    (§0).
  - Variable-length paths, `UNWIND`, params, and most `MATCH`/`RETURN`
    shapes should survive with light edits.
- **Open design question: how much to conform.** Two positions, both live:
  - *Keep the jarvis-shaped logical model* (`node_key` + `namespace`
    identity, `Data_Bank` supertype, `Domain_*` labels as a labels column)
    and translate only inside the backend. Keeps writers/reader/conformance
    tests unchanged and leaves the door open to syncing a desktop graph to a
    swarm's Neo4j later.
  - *Ladybug-native schema.* Cheaper and cleaner if the local graph never
    needs to interoperate with jarvis; some of what the jarvis model carries
    (namespace, supertype labels) exists only for a shared server. It may be
    fine not to conform everything. Cost is a second logical model to
    maintain and no cheap sync path.
  - Lean: undecided. Decide with the team before any code.
- **Suggested order.** Ship phase A on the fs workspace first (graph steps on
  desktop say "connect a swarm"). Then a one-day spike: run strut's Cypher
  strings against Ladybug and count what breaks, which also informs the
  conform-or-not question. Only then a `LadybugBackend` behind
  `GraphBackend`, gated on a desktop feature that actually needs search or
  graph. Rough guess for the backend: two to three weeks.

---

## 4. Speech-to-text via sherpa-onnx

### 4.1 Facts (measured 2026-09-04 on an M-series Mac, Node 24, sherpa-onnx-node 1.13.7)

- Apache-2.0. CPU-only on desktop. npm `sherpa-onnx-node` + one optional
  platform package (`darwin-arm64`, `darwin-x64`, `linux-x64`,
  `linux-arm64`, `win-x64`, `win-ia32`; 23–34 MB each). Native addon; on
  macOS it loads with **no** `DYLD_LIBRARY_PATH` when installed normally.
- Streaming Zipformer (kroko, 57 MB): recognizer builds in ~0.9 s; decodes
  7 s of audio in ~100 ms (RTF ≈ 0.015). Output is cased and punctuated.
  Its exported chunk is 128 frames = **1.28 s**, so partials arrive every
  ~1.3 s — accurate but not "live". Chunk size is baked into the export.
- Streaming Zipformer 20M (2023-02, 128 MB): partials every **320 ms**, but
  uppercase, no punctuation, and noticeably worse accuracy on the same
  clip. Not worth shipping.
- NeMo streaming fast-conformer transducers (int8 ≈ 105 MB) measured on
  the same clip: **480 ms** variant → partials every ~570 ms, decode
  220 ms / 7 s; **80 ms** variant → partials every ~150–200 ms, decode
  560 ms / 7 s (RTF 0.08). Lowercase, no punctuation, accuracy on par with
  kroko ("stack work", "fink swarm", "vain work flow"). Load ≈ 0.4 s.
- **sherpa's NeMo online transducer is greedy-only** ("Unsupported decoding
  method: modified_beam_search"), so the NeMo streaming models cannot take
  hotwords. Fast partials and biased decoding come from different model
  families — hence the two-recognizer stream in §4.4.
- Nemotron-speech streaming 0.6B, 80 ms variant (int8, 463 MB): the
  accuracy ceiling — cased, punctuated, got "Sphinx" right unbiased — but
  decode is 3.9 s / 7 s on two threads (RTF ≈ 0.55), load ≈ 0.9 s, and it
  is the same NeMo implementation: **greedy-only, no hotwords**. An option
  for fast desktops that want a single recognizer without biasing, not the
  default.
- Bundles its own `libonnxruntime`. Loading it alongside `onnxruntime-node`
  in one process risks symbol clashes on Linux. Another reason to run
  MiniLM on WASM (§3) and drop `onnxruntime-node` from desktop builds.
- Models are separate `.tar.bz2` downloads. Node has no bzip2; extract by
  spawning `tar xjf` (bsdtar on macOS/Windows 10+, GNU tar on Linux all
  handle bz2).
- **Tail flush:** after the last audio the stream must be fed ~2 s of
  silence before `inputFinished()`, or the final chunk's words are lost
  (observed: "post the re" vs "post the results to hive").
- **A stream's sample rate must never change.** sherpa `exit(-1)`s the whole
  process on "You changed the input sampling rate" — no exception to catch.
  The service pads the flush at the stream's own rate and rejects a
  mid-stream rate change before it reaches the addon.
- **End to end over the WebSocket** (two-recognizer default, 100 ms frames
  sent at real-time pace): partials arrive 50–100 ms behind the audio
  position; the final lands ~300 ms after `end`; wall time ≈ audio length.
  First connection pays ~1.3 s for recognizer construction, later ones ~3 ms.

### 4.2 Hotwords — the mechanism the dream cycle drives

- Transducer-only, `modified_beam_search` only (greedy ignores them).
  Cost: decode went 80 → ~100 ms on the 7 s clip. Negligible.
- **`modelingUnit` must be `"bpe"`.** Unset, sherpa defaults to `cjkchar`
  and silently splits each hotword into single characters, which the model
  never emits — hotwords then have no effect at any score. This cost an
  hour; do not repeat it.
- `bpe` mode needs a `bpe.vocab` (sentencepiece vocab, `piece\tscore`).
  The released models don't ship one. **Synthesize it from `tokens.txt`**:
  every non-special token with a constant score of `-1`; sherpa's unigram
  encoder then picks the fewest-pieces segmentation. Verified: with this
  vocab, hotwords `sphinx`/`Sphinx` turned "on this FHIC swarm" into
  "on the Sphinx swarm" at score 1.5–3.
- Score is per matched token. 1.5–3 works; 5 over-biases ("Open the
  Stak | Graph, then …"). Per-phrase `:score` suffix is supported; the
  dream cycle should set it per term rather than one global number.
- Casing must match what the model would emit (kroko is cased: "Jarvis"
  came out capitalized unprompted, unknown names came out lowercase).
  Emit both forms for proper nouns.
- Limits: a hotword only helps when the acoustic path is already in the
  beam. "Stakwork" stayed "stackwork" at every score — the model hears
  "stack work" and the boosted token path is a different spelling. That is
  a post-correction case (§4.8 step 4), not a hotwords case.

### 4.3 Audio contract

- Engine input is 16 kHz mono float32. sherpa resamples other rates itself
  (verified with a 24 kHz WAV), so accept:
  - WAV files (any rate, 8/16/24-bit PCM) for the batch route;
  - raw PCM16LE frames with a declared `sampleRate` for streaming (what
    native mic capture produces cheaply on every platform).
- Not accepted in v1: compressed formats. Clients decode natively.

### 4.4 Surface

Everything lives in `src/audio/` and is exposed as `ctx.services.stt?`
(optional, like `artifacts`) so future steps can transcribe without
importing sherpa. All `sherpa-onnx-node` imports are lazy; without the
addon the routes return `501 { error: "stt not available" }` and strut boots
and passes every other test.

**`GET /audio/stream`** (WebSocket, `@hono/node-ws`) — live dictation:

- Client: `{"type":"start","model":"<id>","sampleRate":16000,"hotwords":"<list name>"|["phrase", …],"session":"<id>"}`
  then binary PCM16LE frames, then `{"type":"end"}`.
- Server: `{"type":"ready",model,partialModel,hotwords}`, `{"type":"partial","text"}`
  on every change, `{"type":"final","index","text","words":[{text,start}]}` on
  endpoint detection and on `end`, `{"type":"error","error"}`.
- **Two recognizers per stream when `partialModel` is set**: the fast
  greedy NeMo model produces the partials, the hotword-capable Zipformer
  produces the finals and owns endpoint detection (both are reset on its
  endpoint). Partials feel live (~150 ms); finals are biased, cased and
  punctuated. Combined RTF ≈ 0.1 on M-series. With `partialModel` unset
  one recognizer does both.
- One recognizer per (model, hotwords hash, score, endpoint rules), cached;
  streams are cheap.
  Decoding is synchronous native work, ~1–2 ms per 100 ms frame on
  M-series — but a recognizer takes up to ~1 s to build and `transcribe`
  decodes a whole file in one go, so the recognizers, their streams and
  `transcribe` run in a worker thread (`src/audio/decoder.ts` over
  `ModelWorker`, 2026-10-23); a stream's `push` is a round trip to it.
- Auth: `Authorization: Bearer` **or** `?key=` (a webview's WebSocket
  cannot set headers). HTTP routes below use the normal bearer middleware.
- The upgrade happens on the Node server, not inside Hono. Strut's own
  `listen()` attaches it; a host that mounts `strut.app` itself (mcp's
  Express bridge under `/lab`) hooks the server's `upgrade` event and hands
  matching requests to `createAudioUpgradeHandler(stt, { basePath,
  authorize })` — `authorize` because an upgrade bypasses the host's HTTP
  auth middleware (mcp applies its Basic `admin:API_TOKEN` rule there;
  browsers resend cached Basic credentials on same-origin handshakes).
  See `mcp/src/lab/mount.ts` `attachLabAudio`.

**Web UI client** (`web/src/dictation.ts`, `SettingsDialog`, the mic in
`ChatFlyout`): mic → AudioWorklet → PCM16 → `/audio/stream`, dictating into
the AI chat input. Settings (gear icon) has "Enable dictation", which
downloads the default pair, plus an inline hotwords list for experimenting;
both are browser-local (`localStorage`), since installation is already a
server fact. Streams log under `chat-<id>` sessions. The desktop/mobile
hosts capture natively instead (§4.6).

**`POST /audio/transcribe`** — raw `audio/wav` body, `?model=`,
`?hotwords=`. Same output as a `final`. Push-to-talk and voice memos.

**`GET /audio/models`** — catalog entries with `installed`, size, chunk
latency, language. **`POST /audio/models/:id/download`** — SSE progress
(bytes, then extracting, then done); sha256 verified from the catalog.

**Sessions and hotword lists** (the dream-cycle seam, §4.8):
- `GET /audio/sessions`, `GET /audio/sessions/:id` — finals per session as
  JSON, written as `<dataDir>/audio/sessions/<id>.jsonl` by the stream.
- `POST /audio/sessions/:id/corrections { index, text }` — the user's edit
  of a final. Highest-signal training data.
- `GET/PUT/DELETE /audio/hotwords/:name` — a named phrase list (one per
  line, optional `:score`), stored under `<dataDir>/audio/hotwords/`. The
  stream's `start.hotwords` names one.

### 4.5 Model catalog (`src/audio/models.ts`)

id → GitHub release URL, sha256, size, file layout, chunk latency, casing.

| id | Size | Partials every | Hotwords | Notes |
|---|---|---|---|---|
| `zipformer-en-kroko` | 57 MB | 1.3 s | yes | cased + punctuated; finals model |
| `nemo-fast-conformer-en-80ms` | 103 MB | ~0.15 s | no (greedy-only) | partials model |
| `nemo-fast-conformer-en-480ms` | 106 MB | ~0.57 s | no (greedy-only) | middle ground if 80 ms costs too much CPU on a weak target |
| `nemotron-speech-en-80ms` | 463 MB | ~0.15 s | no (greedy-only) | accuracy ceiling; RTF ≈ 0.55 on 2 threads, cased + punctuated |

Defaults: `model` = `zipformer-en-kroko`, `partialModel` =
`nemo-fast-conformer-en-80ms`. Env `STRUT_STT_MODEL` / `STRUT_STT_PARTIAL_MODEL`
and per-call overrides. Dropped: the 2023-02 20M Zipformer (fast but weak).
`STRUT_MODEL_DIR` (alias of the existing `STRUT_MODEL_CACHE`; default
`<cache root>/strut/models` where the root is `STRUT_CACHE_DIR`, else
`XDG_CACHE_HOME`, else `~/.cache` — the same root mcp's GAIA checkout uses,
so a server's `~/.cache/strut` volume persists both) holds `stt/<id>/`. Downloads happen on first use or via
the route, never at boot; server images pre-bake.

### 4.6 Client responsibilities (Swift / Kotlin)

Full client contract, with a Swift sketch: `native-dictation-client.md`.

- Capture the microphone natively (AVAudioEngine / AudioRecord), mono
  PCM16LE at the device's native rate — declare it in `start`, strut
  resamples. Do **not** use `getUserMedia` inside the webview.
- Live: open `/audio/stream`, send ~100 ms frames, render partials, replace
  with finals. Push-to-talk: buffer, wrap as WAV, `POST /audio/transcribe`.
- Show the user's finals editable; send edits as corrections.

### 4.7 Testing

- Unit: catalog resolution, hotwords compile (bpe.vocab synthesis +
  file layout), the WebSocket protocol over a fake engine. No addon needed.
- Live (opt-in, `STRUT_TEST_STT=1`, like `STRUT_TEST_NEO4J_URI`): download
  kroko once into a temp model dir, stream its bundled `test_wavs/0.wav`
  as PCM frames, assert the final; then the same with a hotwords list.
  Skipped when the addon is missing.

### 4.8 Dream cycles — how recognition evolves with a user or company

The recognizer never retrains. What evolves is the **hotwords list** (an
environment artifact in `EVOLVE_SPEC.md` terms — layer 2: versioned,
reviewable, changes what every later run sees) and, optionally, a
correction glossary. Workflows produce both; nothing here is a new step type.

1. **Capture.** The stream logs every final to the session file; the UI
   sends the user's edits as corrections. Corrections say exactly which
   words the model gets wrong.
2. **Dream.** A scheduled workflow reads recent sessions and corrections,
   optionally company sources via the existing `gdrive/*`, `slack/*`,
   `github/*` steps, and an `llm` step extracts the lingo: names, product
   terms, acronyms, each with a suggested boost and both casings. It writes
   the list with an `http` step to `PUT /audio/hotwords/<name>`.
3. **Apply.** The next stream that names the list gets a recognizer built
   with it. Partials are biased directly; no latency cost.
4. **Correct.** For misses hotwords can't fix (the "stackwork" case), a
   glossary of `wrong → right` pairs applied to finals only, either as a
   string replacement or a small fast LLM pass. Finals can afford 100 ms.
5. **Measure.** Corrections per hundred words per list version. The eval
   substrate already knows how to score a versioned artifact; a list that
   makes things worse rolls back like a workflow version.

Open: whether the glossary lives in the same file as the hotwords (one
artifact per user/company) or beside it. Lean: same artifact, two sections.

## 5. Order of work

1. ~~**STT core**~~: done (`src/audio/` service, catalog, hotwords compiler,
   `/audio/stream` WebSocket, `POST /audio/transcribe`, `/audio/models` +
   download, sessions + hotword lists).
2. ~~**Model bake-off**~~: done (§4.1); kroko finals + NeMo 80 ms partials.
3. ~~**Server prerequisites for desktop**~~: done — `STRUT_HOST`,
   `STRUT_WEB_DIST`, `STRUT_PORT=0`, structured `ready` line, `strut.close()`,
   `?key=` handoff in the UI, `STRUT_MODEL_DIR` / `STRUT_CACHE_DIR` fallback.
4. **First dream cycle**: a sessions → llm → `PUT /audio/hotwords` workflow
   plus the corrections UI. Proves the loop before packaging.
5. **Phase A packaging**: strut side done (`package:desktop` + `desktop.js`
   launcher + smoke test + release tarballs); remaining is the macOS host:
   embed Node + the staged dir, code-sign `native/`, spawn
   `desktop.js` and stream the mic (`native-dictation-client.md`).
6. **Kotlin host**, Windows shell override.
7. Later: single-binary (phase B), local vector store or LadybugDB backend
   (§3, §3.1), batch `audio/transcribe` step, offline-mobile bindings.

## 6. Open questions

- Hotwords per user vs per company: lists are named, so both exist; the
  open part is whether a stream can name several and how they merge.
- Non-English dictation: kroko ships de/es/fr streaming variants and
  Nemotron 3.5 is multilingual. Catalog entries only; nothing else changes.
- Speaker diarization and VAD: sherpa ships silero-VAD and speaker
  embedding models. Not in v1; the streaming route's endpointing is enough.
- Decoding on the event loop vs a worker thread: decided — a worker thread
  (2026-10-23), so a slow target never stalls the server.
- LadybugDB local graph (§3.1): do it at all, and if so, jarvis-shaped
  logical model vs. Ladybug-native schema. Team discussion pending.

---

## 7. Decision rules

- Transcription logic lives in `src/audio/`, exposed as a service; routes
  are thin. No STT step in v1; workflows learn around the recognizer.
- Hotwords need `modelingUnit: "bpe"` + a synthesized `bpe.vocab`. Always.
- Everything sherpa is lazy-imported and optional. A strut without the addon
  must boot and run every non-audio test.
- Native addons are never embedded; ship one platform dir beside the binary.
- Clients capture audio, strut recognizes it. No second STT implementation in
  the host apps until offline mobile is actually scheduled.
