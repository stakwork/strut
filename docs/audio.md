# Speech, dictation and voice

Speech-to-text, text-to-speech, dictation's vocabulary and fixer, the vocabulary applied to text on a server (`lingo/correct`), and the voice service route.

This file is the reference for one area of strut; [AGENTS.md](../AGENTS.md) is the
index. A change in this area updates this file, not AGENTS.md.

## Files

What each file and folder in this area is, in the order of the tree.

### `fixer/`

node-llama-cpp for dictation's fixer (src/audio/fixer.ts), a package of its own (fixer/package.json, fixer/yarn.lock) so no install of strut carries it — its CUDA and Vulkan builds are ~740 MB on Linux — and only the desktop package does (scripts/package-desktop.mjs stages it at fixer/; `--no-fixer` leaves it out). `index.js` re-exports it for the fixer's worker, which imports that file by path (`fixerRuntime`); `check.ts` holds the real package to the shape fixer-engine.ts types by hand (`npm run check:fixer`, run by the desktop job). Install: `yarn --cwd fixer install --frozen-lockfile --ignore-scripts`, never from `prepare` (mcp runs it). Without it there is no fixer: dictation/models lists none, dictation/use refuses one, transcription and learning take the no-fixer path

### `src/voice.ts`

`POST /voice/calls` (plans/private-voice.md §4.1): a person's call set-up handed to the voice service beside strut (`STRUT_VOICE_URL` + `STRUT_VOICE_TOKEN`, `createStrut({ voice })`) — the body unchanged (≤ 16 KB, 413 over), the person as `x-strut-actor`, the shared token as the bearer, its status and body back unchanged; a person token or the deployment key with an actor (the plain peer key never, a GET included), 503 unconfigured or unanswered (15 s). A group call (stadeum plans/group-calls.md §5, §7) adds two, forwarded the same way: `GET /voice/calls` → the service's `GET /calls` (`{ group, livekit }`: whether the box can join a group call, and the LiveKit it joins), and `POST /voice/calls/ticket { room, name }` → `POST /calls/ticket` (a person's own `box_<32 hex>` LiveKit identity in a call the box is in, so their turns run as them); `{ mode: "group", room, key, record? }` on `POST /voice/calls` needs nothing of strut. A route, not a workflow: the body and answer hold the call key and room tokens, so nothing of either is logged or kept. `warmSpeech`, from `listen()` when a voice service is set: the recognizer `/audio/transcribe` picks (over silence) and Kokoro (one word), downloaded and loaded in the background so a call's first turn waits for neither

### `src/steps/lib/dictation/`

dictation/models, dictation/use { speech?, fixer? (null: none) }, dictation/remove-model { id } (refused for an active model or the default speech model): the dictation model picker over `ctx.services.stt.dictation` (src/audio/dictation-models.ts), each answering `{ models: [{ id, kind, name, summary, recommended, bytes, description, state, progress?, downloaded?, selected, active, removable, error? }] }`; dictation/enable { ref_id, on } turns dictation off/on for one entity (the `dictation` attribute memory/lexicon reads)

dictation for any client (plans/native-dictation-client.md §7a). The vocabulary: add (by hand), remove (a mishearing, or a lingo-type word with all of its), undo (forget reason undone). correction: { typed, edited } → { learned: [{ heard, written, undo }] }: what the user's edit of dictation's text teaches — audio/lingo.ts `mishearings`, judged by the user's fixer model (nothing learned with none installed, or one that takes longer than the timeout once loaded) — each mishearing written as the pair alone (never the sentence) on the entity that writes it or a new word of the lingo type; undone pairs and dictation_off words never. The models: models, use, remove-model over `stt.dictation` (_models.ts). _shared.ts: `readLexicon` (what /audio/transcribe reads) and `learn`

_graph.ts: the vocabulary on the workspace graph, the same steps and shapes on a LadybugDB file and on Neo4j. A word is a node of an entity type (`role: entity`: a `Lingo` dictation made, or anything the graph knows by that name), a mishearing a hidden `Mishearing` record naming it by `entity_ref_id`; both types are seed-types.ts's `VOCABULARY_TYPES`, seeded at a file's open and at Neo4j's boot (docs/graph.md). Whose: on a Ladybug file (a person's Mac) the person's, in the private namespace; on Neo4j (a box) the organisation's, in the graph's own namespace, shared by everyone who uses the box, and there dictation makes no person — a fix inside a full name (`name`) needs a node of that name already (refused otherwise: add the name as a word first). A Neo4j graph that held another `Lingo` before (an app's own, keyed by its name) gets dictation's in its place when nothing of the other is there (no node, live or deleted) and jarvis does not share the graph; otherwise it keeps it as it was (as a swarm keeps jarvis's own `Lingo`, so dictation is off there): the seed leaves it and warns at boot, memory/lexicon reads, and every write that would add a word refuses (`notDictations`). Neo4j stores `created_by` on the two types (strut-schemas.ts `OWN_CREATED_BY`), which dictation/undo and changes-since read. changes-since / apply-changes read and replay on either engine; home sync (/home/pull, home/sync) moves a Ladybug memory only (`dictationGraph`). graph/merge is Ladybug's, so on Neo4j nothing is merged away

### `src/steps/lib/lingo/`

lingo/correct { lines: [{ text, ... }], footnote? } → { lines, changes: [{ line, heard, written, at }], words }: this server's vocabulary applied to lines of text (a recorded call's, before its summary is written, and Jamie chat), with NO model (Evan, 2026-11-28: a word a person taught is a plain replace; a judge would only be for guessing words nobody taught, which is not built). Backed by `cachedLingoMatcher` in `dictation/_graph.ts` (a lightweight loader of live `Mishearing` records and their target entities + live `Lingo` nodes, cached in memory per `(backendKey, namespace)`, invalidated automatically via `NodeWriter.mutated` and Ladybug `merge`, plus a 60-second safety TTL) and `compileLingoMatcher` in `audio/lingo.ts` (first-word indexed, longest phrase first, whole words, case aside, never overlapping, never across punctuation, skipping fenced code blocks, inline code, URLs, and slash-separated paths). Each taught mishearing becomes how its word is written (its `form`, else the word's name); when `footnote: true` (used by `orchestrator.yaml` so the model knows what was autocorrected), each replacement renders as `<written> (autocorrection, user originally typed: <heard>)` via `footnoteEdits` / `formatLingoFootnote` in `audio/lingo.ts` while `changes` stays unchanged; plain replacement (`footnote` omitted or `false`) is the default so call transcripts are unaffected. Text already written so is no change; a word turned off with dictation/enable left out. One-word pairs apply here because on a server every pair was entered by a person; dictation on a Mac, which types anywhere and learns from edits, keeps `heardOnly`'s two words or more. A changed line gets the corrected `text` and the text as it came in `heard` (one already there is kept); every other field passes through. `line` in `changes` is the line's place in `lines`. `words`: the names of dictation's own words (of the lingo type, or with a mishearing; not turned off), for a prompt to spell them exactly. A server with no wired graph has no vocabulary (as /audio/transcribe; never a Neo4j opened from env): the lines as they came. `effect: read`. Tested on a Ladybug file and on Neo4j (lingo.test.ts, in `npm run test:graph`'s list)

lingo/save { name, description?, source?, conversationId?, runId?, quote? } → { ref_id, name, description?, created }: saves a word or short phrase to the live `Lingo` vocabulary (any signed-in user; `effect: write`), backed by `graphSaveLingo` in `dictation/_graph.ts`. Looks up an existing live `Lingo` node with the same name (case-insensitive) in the target namespace and updates its `description` (and fills in any absent origin fields: `source`, `source_conversation_id`, `source_run_id`, `source_quote`) when present, or creates a new `Lingo` node via `NodeWriter` with `created_by: ctx.actor` (real user), automatic `created_at`/`updated_at`, and origin metadata (leaving dictation's `created_by: "dictation"` and `dictation/undo` untouched). Because writes go through `NodeWriter`, `NodeWriter.mutated` immediately invalidates `cachedLingoMatcher`. `audio/lingo.ts` also exports `appearsOutsideCodeAndUrls` and `filterUnknownTerms` used by `conversations.ts` (`readTurn`) to filter `orchestrator.yaml`'s optional `unknownTerms` against code/URLs and the live Lingo vocabulary (re-evaluated on read so newly saved terms disappear immediately even for cached settled turns). Tested on Ladybug and Neo4j (lingo.test.ts, lingo.test.ts in audio/, orchestrator-seed.test.ts, conversations.test.ts)

### `src/audio/`

speech-to-text over sherpa-onnx (plans/local-desktop-and-stt.md §4), and text-to-speech the other way (plans/private-voice.md §3.3). Streaming dictation is the product surface; workflows learn AROUND it (hotword lists, "dream cycles" §4.8), no STT step in v1

### `src/audio/stt.ts`

createStt(): models (download.ts), the dictation picks (`stt.dictation`) and the fixer they pick (`stt.fixer`, fixer.ts), hotword lists, streams (PCM in → partial/final out; `push` / `end` are async, a round trip to the recognizer thread) and their session log, two-recognizer mode (fast greedy partials + hotword-capable finals), batch transcribe (the caller's `model`, else the user's installed speech pick, else `STRUT_STT_MODEL`; an `offline` model — Parakeet — decodes the whole clip in one pass and cannot stream); the recognizers run in a WORKER THREAD (decoder.ts over `ModelWorker`); sherpa is an optionalDependency, lazy-imported in the worker; an injected `engine` (tests) runs in process, `engineModule` swaps the worker's

### `src/audio/decoder.ts`

what runs in the recognizer thread: the sherpa engine surface (OnlineRecognizer, and OfflineRecognizer for an offline model), one recognizer per (model, hotwords hash, score, endpoint rules), each stream's decode loop (partials, endpoints, finals, words), and `transcribe`'s whole pass over a WAV — a recognizer's streams must live on the thread that built it, so building and decoding are both here

### `src/audio/tts.ts`

createTts(): text-to-speech, the speaking half of a voice conversation — Kokoro (`TTS_MODELS`, downloaded on first use by download.ts into STRUT_MODEL_DIR/tts/<id>) and `speak(text, { voice?, speed?, model?, signal? })` → `{ sampleRate, voice, audio }`, `audio` mono 16-bit PCM a piece per sentence as it is generated; a bad request is a `SpeakRequestError` before any model loads; the model runs in a WORKER THREAD of its own (synthesizer.ts over `ModelWorker`), never queued behind a dictation decode; aborting the signal, or leaving the loop, stops the speech; sherpa is the same lazy optionalDependency; an injected `engine` (tests) runs in process, `engineModule` swaps the worker's

### `src/audio/synthesizer.ts`

what runs in the speech thread: sherpa's OfflineTts (built once per model, `lang: en-us` so espeak-ng reads the text and no lexicon is loaded, `maxNumSentences: 1`, up to four intra-op threads) and one generation at a time, each pulled by the main thread a sentence per `next` call from `generateAsync`'s `onProgress`. A stop is heard by sherpa only when a sentence ends, after it began the next: up to two sentences are generated for nothing

### `src/audio/models.ts`

catalogs: STT_MODELS (id → release URL + sha256 + chunk latency + hotwords? + offline?; STRUT_MODEL_DIR/stt/<id>), FIXER_MODELS (Qwen3 0.6B / 1.7B GGUF Q4_K_M on llama.cpp, each with its learn margin; the 1.7B is the default to offer; STRUT_MODEL_DIR/fixer/<id>), and DICTATION_MODELS — what a user picks from: Kroko + Parakeet TDT 0.6B v2 (offline) as speech, the fixers (plans/dictation-models.md); TTS_MODELS (Kokoro v1.0 fp32, its voice table by speaker id, `af_heart` the default; the int8 export was half the speed on CPU; STRUT_MODEL_DIR/tts/<id>)

### `src/audio/download.ts`

the ONE model downloader: fetch, sha256, extract a .tar.bz2 (`tar xjf`) or keep a single file, `.ok` marks it installed; concurrent installs of one dir share a download, and of two processes installing it each works in a `<dir>.tmp-…` folder of its own and the first to finish stands

### `src/audio/dictation-models.ts`

the user's picks (speech, fixer or none) in <dataDir>/audio/dictation.json, each model's state (available / downloading with progress / installed); a pick not on disk downloads in the background and is used once installed; the dictation/models, use, remove-model steps are thin over it

### `src/audio/hotwords.ts`

contextual biasing: list format, synthesized bpe.vocab from tokens.txt (REQUIRED with modelingUnit "bpe" — unset = cjkchar = silent no-op), named lists under <dataDir>/audio/hotwords

### `src/audio/sessions.ts`

<dataDir>/audio/sessions/<id>.jsonl: finals + user corrections (the dream cycle's training data)

### `src/audio/ws.ts`

GET /audio/stream WebSocket (raw `ws` on the Node server — @hono/node-ws doesn't support node-server 2.x); Bearer or ?key=; a socket's stream calls (open, every push, end) run one after another, so audio reaches the recognizer in order

### `src/audio/lingo.ts`

dictation's vocabulary pipeline, pure over a `Lexicon` and a `Fixer` (plans/dictation-models.md): code finds and builds, the model only scores. `recall` (1–3-word spans fuzzy/sound-alike against every entry's heard and written forms; an exact past mishearing beats the same letters beats near, then the shortest span), `rewrite` (a candidate kept when the sentence with the word scores likelier than as heard, in its own capitals too; fillers and doubled words by rule with an exception list; a taken-back phrase when the fixer names `{ wrong, cue }` and code finds it before the cue; edits carry their offset), `heardOnly` (no fixer: exact learned mishearings of two or more words; its vocabulary half, `learnedEdits`, takes one-word pairs too when its caller asks, `oneWord`, as lingo/correct does), `mishearings` (a word-level diff, each change of ≤ 4 words a side that `soundsAlike` asked yes/no; never an undone pair or an off word), memory/remember's input for a learn (`learnInput`, `undoIds`)

### `src/audio/fixer.ts`

`DictationFixer`: the user's picked fixer (`DictationModels.fixerModel`) in a ModelWorker of its own, loaded on first call, swapped when the pick changes, unloaded after 5 minutes idle; `within` + FIX_TIMEOUT_MS (1.5 s) for the callers' fallback; `fixerRuntime`: node-llama-cpp's way in, fixer/index.js when fixer/ is installed (the desktop package, a checkout that ran its install), else null — no fixer here

### `src/audio/fixer-engine.ts`

what the fixer's worker runs: the judge / take-back prompts (Qwen3 ChatML, thinking off) and node-llama-cpp (Metal, GGUF; imported by the path the worker is handed, the part it calls typed here as `LlamaLib`, which fixer/check.ts checks against the real package) — `judge` (log P(yes) − log P(no), one forward pass), `score` (log-likelihood after "Dictated by someone who often mentions X"), `retract`; one sequence per task so each fixed prefix stays cached; imports only types from strut so the worker loads it alone

### `src/audio/dictation-eval/`

cases.jsonl (learn + fix cases, synthetic) and run.ts — `npm run eval:dictation`, opt-in: the real pipeline and DictationFixer against the GGUFs in ./.models/gguf (gitignored), with fixer/ installed; precision, recall, p50/p95, load time

### `src/audio/routes.ts`

/audio/models (+ SSE download), /audio/transcribe (WAV body; `text` with the vocabulary applied by the fixer, read per call from memory/lexicon — the workspace graph's, Ladybug or Neo4j; none on a strut with no graph — `heard` + `changes` when it changed, `fixer` the model used or null — none, or slower than 1.5 s: fillers and doubled words by rule, exact learned mishearings of two or more words only; `?lingo=0` skips it), /audio/hotwords/:name, /audio/sessions/:id (+ corrections); `speakRoutes`: GET /audio/speak (the TTS models, their voices, `installed`), POST /audio/speak ({ text, voice?, speed?, model? } → `audio/pcm` s16le mono at `x-sample-rate`, streamed a sentence at a time; JSON errors only before the first sentence; a hang-up aborts the speech)
