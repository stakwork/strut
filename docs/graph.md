# The graph layer: Neo4j and LadybugDB

The graph engines behind one set of seams, the writers and the reader, embeddings and search, the graph workspace, files on a node, and the `graph/*`, `memory/*` and `node/*` steps.

This file is the reference for one area of strut; [AGENTS.md](../AGENTS.md) is the
index. A change in this area updates this file, not AGENTS.md.

## Stack

| Concern | Choice |
| --- | --- |
| Embedded graph | `@ladybugdb/core` (LadybugDB, the Kuzu fork), an **optionalDependency** with a native addon: for the `memory/*` lib steps (`<dataDir>/memory/graph.lbug`, or `STRUT_MEMORY_DB`), workspace custom steps that keep a local graph, and the Ladybug graph backend (plans/ladybug-backend.md, BUILT 2026-10-14: the graph layer strut owns — the workspace store, runs and jobs, claims, Concepts — on one file under `dataDir`, `STRUT_WORKSPACE_BACKEND=ladybug`, the desktop package's default — `src/graph/ladybug/`, wired by `src/graph/wiring.ts`; an existing filesystem workspace is imported into the file at that boot, `src/graph/fs-import.ts`). `memory/_db.ts` and `graph/ladybug/db.ts` `await import()` it on first use (the graph handle falls back to the platform package, so an install with scripts blocked still loads); registry build never loads it, and without it a memory step fails with an install hint. In the darwin desktop package (addon + bundled OpenSSL + the `vector` and `fts` extensions in `native/`, plans §2.3) only built-in `build/` steps reach it: a workspace custom step outside the bundle resolves `strut`/`vein` through strut-resolve-hook.ts and nothing else |

## Files

What each file and folder in this area is, in the order of the tree.

### `src/graph-writes.ts`

GRAPH WRITES, HEARD (plans/live-feeds.md §2, §3): `bindGraph` — the runner's per-run view of `services.graph`, its `nodes` / `edges` writers wrapped (a Proxy per mutating call: write, writeMany, update, softDelete, deleteNode; edges write, writeMany, update, delete, move) so each write is noted when it returns; a step calling `graph/*` steps through `ctx.registry` passes the same ctx and is heard too. `graphReporter` gathers a run's writes, types what it can (the run's own writes, then `reader.getNode`, ≤ 50 a send), drops strut's own types (`isQuietType`: `Strut*`, Claim / Check / Evidence, Thing, Schema), and sends a second after the last write (≤ 5 s after the first, and at the run's end): `job.update { kind: "graph", id: <runId>, state: "written", detail: { writes, types, refs } }` to the run's job — cumulative, so the outbox's coalescing loses nothing; Hive re-reads a canvas card's trees on it — and every write to the deployment's `GraphChangeFeed` (`services.graphChanges`, 5 000 writes), which `graph/changes` and `GET /graph/changes` read (ids, types, time). A proposal's apply is heard the same way (`id: proposal:<id>`). The view also wraps the ontology's writers (`schemaSource`'s writes, the resolver's `createEdgeSchema` — what `createNodeSchema` and a `create-triplet` that adds an edge rule go through), noted as a `Schema` change, quiet to the job and the feed; and when the bag has a `history` (src/history.ts) a send that held a write the history RECORDS (`historyRecords`: a Concept, a `PARENT_OF` edge, a `Schema` change, a Claim or Check or their edges — a write whose type the send could not learn counts) tells it "run R flushed" (or "proposal P") and who, before strut's own types are dropped; a send of instances alone tells it nothing and takes the view off its waiting list (`skipped`), since a snapshot reads every Concept. A view's first write puts it on the history's waiting list (read-your-writes). With the bag's `onWrites` (a package's `on:`, src/packages/on.ts, docs/packages.md), each send's node writes go there too, folded to one op per node (`netOps`), with who wrote (`WriteBy`: the run or `proposal:<id>`, its person, the run's own `onWrite` mark), a delete with the node's small values as they were (`lastValues`, read with its type before the delete; `on:`'s alone, stripped before the feed) — never a Concept branch's writes nor a trial's (`bindGraph { trial }`). Not heard: raw Cypher, another process's writes

### `src/node-files.ts`

FILES ON A NODE (plans/package-seams.md §1): a package keeps files on any node, in a folder of its own, under `<dataDir>/nodes/<ref_id>/<package>/v<N>/…` with a `_versions.json` (`{ last, versions: [{ version, at, runId?, bytes, paths, note? }] }`) — the way an app's versions are kept, the same on every graph backend (the graph holds the node, the disk its files). `nodeFileStore(dataDir, { live? })`: a write replaces the package's folder whole as its next version (written to a temp folder, renamed in, then the record; one write at a time per folder), at most `NODE_FILES_MAX_BYTES` (10 MB) a version (`node_files_too_big:`), the last `NODE_FILES_KEPT` (20) kept and the rest's folders removed, version numbers never reused; a path is relative and `/`-separated with no `.`/`..` segment, and never a file and a folder at once (`node_files_bad_path:`); a folder is `strut` or a package's `publisher/name`, never under `strut/` (`node_files_bad_package:`); with `live` (createStrut passes the graph's `reader.getNode`) a write lands only on a node the graph holds live (`node_not_found:`), so a soft-deleted node takes no new version. `read(ref_id, pkg, version?)` the latest or the one named, null when none; `list(ref_id)` every kept version of every package's folder, each package's newest first. A soft delete keeps the files, so a restore finds them; a delete for good takes them: strut deletes a node for good only when its type says `erase_on_delete` (below), and leaves its files to the sweep: `sweep(exists)` — at boot and daily in createStrut, `exists` the engine's `readRaw` (live or soft-deleted), a failed read counted as there — removes the folder of every node the graph no longer holds at all, whoever removed it (raw Cypher, another process, a branch's drop). THE CAPABILITY (`ctx.services.nodeFiles`, `NodeFilesCapability`: `write(ref_id, files, { note? }) → { version }`, `read(ref_id, { package?, version? })`, `list(ref_id)`) is a VIEW: one package's folder and the run that writes. The shared bag's writes strut's own folder (`strut/`, the box's own steps too); the runner binds each run's (`bindNodeFiles`: the run's id on each version it writes; a test on a past job writes none, `refuse`); a package's step holds its package's, bound by its fence by its type (`nodeFilesAs`, src/packages/fence.ts — `stadeum/pods/bake` writes `stadeum/pods/`). A read takes the view's own folder unless it names another: reading is open, as a node's fields are, so a secret never goes in a node's files. Not the `files/` area of plans/workspace-files-and-includes.md (a workflow's prompts, published like it)

### `src/steps/lib/node/`

node/files { ref_id, package?, version?, list? } (`effect: "read"`): one package's folder at a version — the calling workflow's package's (`ctx.package`, strut's outside a package) unless `package` names one — as `{ package, version, at, note?, files }` (a file's text, or `{ base64 }` when it is not UTF-8; `version: null` and `files: {}` when there is none), or with `list: true` `{ versions }`, every package's kept versions. node/write-files { ref_id, files, note? } (`effect: "write"`, so a `job:` grant shows it): replaces the calling workflow's package's folder on the node (`files`: path → text or `{ base64 }`) as its next version → `{ ref_id, package, version }`; a package's step that calls it with its own ctx keeps its package's folder (_shared.ts `nodeFilesOf`). An app reads through node/files like any step. node/add-claim { node, text, checks, sealed? } (`effect: "write"`) and node/verify { node, version, input, claims?, explicit? } (`effect: "write"`): author and verify Claims on package-owned graph nodes (`<Type>/<name>`) through `ctx.services.nodeClaims`, fenced per package (`src/packages/fence.ts`, `upstream.graphTypes`) to graph types declared in that package's `graph/*.yaml`

### `src/steps/lib/memory/`

memory/remember, recall, get, ontology, forget, merge, export, import, lexicon, attributes: an agent's long-term memory on embedded LadybugDB (_db.ts: lazy handle, schema, migrations, `memoryWrite`; _ontology.ts: the Ontology rows — entity types + predicates, aliases, cardinality one/many, unknown terms kept `proposed` — and `vocabulary()`, the one place steps read behaviour from, cached per database until a write to the Ontology commits: a type's `parent` (single, child wins), `naming`, `role: user` (singleton matching, the default speaker, refused by forget/merge), `role: dictation` (the type dictation makes a new word as: memory/lexicon's `lingo_type`), a predicate's `role: alias` (its fact text names the subject) and `role: mishearing` (heard_as: how dictation mishears the subject, the wrong text in `Fact.value` and the written form it stands for in `Fact.form`, NULL for the name — never an alias, so nothing resolves, recalls by name or pairs on it); _ontology-seed.ts: the seeded terms, add-only plus a NULL-only backfill; _lang-en.ts: language data, `STRUT_MEMORY_LANG`). No step names a type or predicate: memory-ontology.test.ts fails on one in a string literal. Graphiti-style Episode → Entity ← Fact with world time (valid/invalid, NULL unless the words gave one) and record time (created/expired): a fact is superseded, never overwritten, and one whose end has passed is stored past (a current fact that began before the one held is history); an episode has a `speaker` (default the user, NULL when the user has no entity yet; first person means the speaker); remember, merge and forget are one transaction each on a write connection of their own (`memoryWrite`); forget is a soft delete with a reason; merge leaves the duplicate as an ALIAS_OF. lexicon is dictation's vocabulary in one read (Peel's): each live entity's cased written forms (its name and its name facts' values), its mishearings, `dictation_off` (attributes.dictation, written by attributes, which sets or clears entity attribute keys) and ranking inputs, plus the mishearings forgotten with reason `undone` so they are not learned again (it now reads the workspace graph, a Ladybug file or Neo4j: docs/audio.md, src/steps/lib/dictation/_graph.ts). export / import (_snapshot.ts) move the whole graph between struts: export, in the writes' queue (`memoryExclusive`), CHECKPOINTs and writes one .tar.gz (manifest.json + EXPORT DATABASE's Parquet) to `<memory folder>/snapshots/`, kept until the next export; import loads one into an EMPTY graph only (no Entity, Fact or Episode rows), and a failure part-way leaves it empty. Owner-only folder

### `src/steps/lib/graph/`

graph/* knowledge-graph steps over src/graph (the strut-native twins of the mcp lab's jarvis/* steps — same names, inputs, outputs, except graph-search: its hits also carry where a code node lives — `repo` and `path` with editor line numbers (a code index over git, as stadeum/code-graph keeps one), or `file` with lines from 0 (stakgraph's standalone graph) — and it takes `exclude` (path parts or file-name globs to leave out, matched against `file` and `path`; on a Ladybug file only the ones it has a column for) — plus ten strut-only ones: changes, the graph writes made through strut after a cursor (`ctx.services.graphChanges`, src/graph-writes.ts — ids, types, time; `types`, `since`, `wait`; plans/live-feeds.md §3); query, ONE read-only Cypher query as a workflow step (`readQuery`, src/graph/query.ts — the chat's `graph_query`; rows keyed by column, strings whole, `maxRows` ≤ 1000 with `truncated`, a write or a failed query FAILS the step; never served to an app page, which reads by type with `find`; the `builder` seed grants it, since with no raw read the job wrote custom steps that opened the graph themselves); delete-edge removes one edge (by `edge_ref_id`, or source + type + target, the locator edit-edge takes), delete-node soft-deletes a node of ANY type in the namespace with its edges, or erases it when its type says `erase_on_delete` (its card says "Erased", its output `erased: true`) (the node writer's `deleteNode`; `softDelete` keeps its strut-domain guard) — the two writes hive's `graphEdgeDelete` / `graphNodeDelete` proposals needed (plans/proposals.md §6b), create-schema registers/extends a node type (its card, where a job proposes one: `Add node type: <type>`, or `Add fields to node type: <type>` for one that exists, with Under, Description and Fields — `?` read as optional — and, for a type that exists, Package: the packages installed or opened here whose release carries its `graph/<Type>.yaml` (`ctx.services.packages.typePackages`), since the fields go into that package at its next Commit; docs/jobs.md, docs/packages.md), edit-node patches a node (`node_data`, `properties_to_be_deleted`, and `edits`: exact-match `{ property?, old, new }` changes of a text property, applied inside the write by the node writer's `update` — src/graph/text-edits.ts; on a Concept, a whole new `docs` over existing docs is refused and a page from git becomes a proposal or is skipped — _concept-page.ts, docs/knowledge.md item e), edit-edge patches an edge's properties, move-node re-homes a node (the one edge that places it — any type, either direction — is muted and written again to the new place, one transaction, cycles refused; graph reads skip muted edges, as jarvis's do), walk gathers context for a goal hop by hop with a decision model (Gemini Decision or jev via experimental_decide, or a wrapped LLM) judging relevance/next/enough, shown the run's attached files at every hop (`attachments`, default the files the run was launched with: a screenshot steers the walk; docs/models.md); it starts from the nodes `start` names and the top hits of `query`, both when both are given (a node once, the named first; until 2026-12-22 `start` won and `query` was ignored; `context/memory` reads its own beforehand, `searchSeeds`, and passes them as `WalkDeps.seeds`), `asker` names who the goal is for in the state every decision is judged against and in each relevance question, and `maxMs` bounds the whole walk: past it what it waits on is left and it returns what it kept, `stopped: "time"`, a hop cut short ending as a `step.end` with `cut: true` and no verdict. `context/memory` runs the same walk inside a turn (docs/knowledge.md "A server's memory") and leaves some types out (`exclude_node_type`, not an input of the step). The step returns its `usage`, and a run's cost does not count it — plans/graph-walk.md — find, the nodes of ONE type whose properties match (`src/graph/find.ts`: `where` field → value or `gt`/`gte`/`lt`/`lte`/`in`/`contains`, `orderBy`, `limit` ≤ 500 + a `cursor`, `count`; fields are the type's schema attributes, `ref_id`, `updated_at` (when the node last changed, epoch ms), `created_at` (`date_added_to_graph` accepted as its old name), so nothing the caller writes reaches the statement; one dialect-helper statement on both engines; no provenance — a list is not what the caller named; plans/apps.md §4.3), count, how many nodes of each type and edges of each type, with the totals, in one call (`src/graph/count.ts`; never served to an app page, which counts one declared type with `find`'s `count`) — and two strut-only INPUTS on graph-get: node_type + name, an exact lookup by key for types keyed by name, never a search; and `children: <EDGE_TYPE>`, which adds the nodes it points to along that edge as { ref_id, node_type, name, description } sorted by name, each with the names of the nodes IT points to along the same edge as its own `children` (10 at most, then `children_truncated`), and `paths`, where the node sits: for each node pointing to it along the edge (10 at most), the names from the top down to that node, climbing through the first node above not already on the path (cycle-safe), 10 names at most and "…" first where cut — a node, where it sits and its table of contents two levels deep in one call, read the same from a Concept page's file (2026-11-28; one more read per child and per level climbed); and `required: true`, for a workflow that cannot go on without the node: every failure the step returns as a string for a model — not found, an unknown type, a malformed lookup — is thrown instead); _shared.ts's `graphCtx` takes `ctx.services.graph` — the backend the server wired, a Neo4j or the desktop's Ladybug file — and only without one opens a Neo4j from env; graph-steps.test.ts is a live end-to-end test graph-get with `peer` reads the node from ANOTHER strut's graph (src/peer-reads.ts `readPeerNode` → that strut's `GET /graph/get`, the step itself run there under the caller's reader list: by `ref_id`, or `node_type` + `name`, with `children`; the same answer tagged `peer`, accessed under the peer; `owner`, `namespace`, `include_deleted` stay local); graph-get also answers a Concept BY NAME from the file strut ships where no graph holds the page (`ctx.services.conceptFiles`, `source: "file"`; docs/knowledge.md, "Pages read from their files").

### `src/graph/`

the graph layer on TWO engines behind one set of seams (plans/ladybug-backend.md §4): Neo4j over bolt, in the storage names jarvis gave it (plans/jarvis-graph-compat.md; jarvis itself is gone, plans/ontology.md), and a LadybugDB file (`ladybug/`). Each holds a graph strut alone writes. Opt-in via openGraphBackend

### `src/graph/engine.ts`

the seams: `GraphEngine` (kind, namespace, query, tx, the nine `Dialect` helpers — node / isType / typeOf / edgeType / live / edgeLive / int / lower / project, no tenth) + `NodeEngine` / `EdgeEngine` / `SchemaSource` (+ `ClosedRegistry`, a source that is code), the statements the writers and the resolver cannot write neutrally — and the batch reads a reconcile over hundreds of nodes needs (`NodeEngine.readByKeys`, `EdgeEngine.liveEdgesOfMany`), one statement where a loop of `refByKey` / `readRaw` / `liveEdgesOf` was one transaction per node. Pure code above the seams is shared; a `GraphBackend` IS a `GraphEngine`

### `src/graph/neo4j-engine.ts`

the Neo4j implementation: the Cypher moved behind the seams as it was (the UNWIND-MERGE template, the IS_ALIAS rewrite, shortestPath, the `:Schema` meta-graph reads and writes); wraps Integers from the schema, so `int()` lives nowhere else. `asEngine(bolt)` for a bare Bolt

### `src/graph/ladybug/`

the LadybugDB engine (plans/ladybug-backend.md, ruling 6 as amended 2026-10-28: a DYNAMIC ontology, plans/memory-in-workspace-graph.md PR A): ontology.ts — the ontology IN the file, as on Neo4j: a type is a `Schema` row of the `Node` table (`node_type: 'Schema'`, its fields columns, its key spec the row's `key_spec`, its declared attributes one JSON column `attributes`), its parent and every allowed `S -[E]-> T` an edge of the ontology's own rel table `SCHEMA_EDGE` between two Schema rows — a parent link marked `is_parent` (read only by the ancestor walk), a rule unmarked with `edge_type` E (read only by the edge-rule lookups), apart from the data's rel tables so a read of an edge type never meets the ontology; `*` the wildcard; a declared attribute adds its column (`ALTER TABLE Node ADD`, one name one column type everywhere — a clash is refused), a new edge type its rel table, both in the caller's transaction; `LadybugCatalog` caches the file's columns and rel tables per handle (dropped on every schema write; a write that names one it lacks reads it again on its own transaction); `seedOntology` seeds registry.ts at open, once per seed version (stamped `ladybug_ontology_seed:<hash>` in `Migration`): planned whole before any DDL (a seed type a runtime type got to first — a clashing column, a name or alias — is skipped and warned, never a failed open), seed types set back to the seed's keys (runtime attributes kept), edge rules add-only. A Schema row is no node: `getNode`, neighbors, counts, `softDelete` and the edge writers' ref_id lookups leave the ontology out. registry.ts — the SEED in code: the nineteen types a new file holds (the ten Strut types the store and projector need, Claim / Check / Evidence, Concept — with exactly the attributes strut reads and writes, no Thing vestiges, no per-stem vectors), the edge types (the Concept tree as `PARENT_OF`, parent → child, as every reader walks it; `CHILD_OF` too; `DERIVED_FROM`, what a work product was made from), Concept's `unique_source_id` (a seeded page's stamp), `nodeColumns()` (the columns a new file is made with: generic, Schema fields, one per seed attribute; the module refuses to load on a type conflict), `ontologySeed()` (Thing, then the seed types as flat Schema maps, the edges, the stamp); db.ts — the handle: one Database per absolute path on globalThis, owner-only folder, the addon or its platform package (CI's --ignore-scripts), `vector` + `fts` REQUIRED to open (`STRUT_LADYBUG_EXTENSION_DIR`, else the pinned copies: extensions.ts — sha256 per platform for the installed core, Ladybug's own builds taken from its extension-repo image at a digest and held on a stakwork/strut release, downloaded and verified into the model cache through src/audio/download.ts; no pin for the core or platform → `INSTALL`, with a warning), the DDL (one `Node` table, `ALTER ADD` per column so a new seed attribute lands on restart; one rel table per edge; `Migration`), two indexes, the ontology seed, a write queue whose `withWrite` refuses every statement after a failure (the engine rolls back and the next would auto-commit), `readOnly()` = a connection of its own whose every statement runs in `BEGIN TRANSACTION READ ONLY` (NOT a second read-only `Database`: one reserves `MAX_DB_SIZE` of address space per open — 1 TB; at the addon's default 8 TB a process fits eight to ten, and `close()` never returns it), rows made plain (INT64 → number, a struct's nulls and `_label`/`_id` dropped), and a `close()` that lets the queued writes and then the reads in hand end (every read counts itself: the read connection's, a `readOnly()` one's, a slow read's EXPLAIN), refuses what is asked after ("the graph is closing"), and only then runs CHECKPOINT and closes the connections: a read beside a CHECKPOINT, or on a connection as it closes, is a segfault in the addon (0.21.2) that ends the whole process, a server's too (2026-12-23: a journey's copy closed under its projector's reads, and the test's process died). So the engine's own checkpoint (inside a COMMIT once the WAL passes 16 MB, beside whatever is reading) is off once the file is open (`CALL auto_checkpoint=false`; on until then, because an index build's COPY leaves its rows out of the WAL and relies on the checkpoint after it: each write of the open runs with no read beside it), and the handle folds the WAL in itself (`foldLog`): after a write that leaves it at 16 MB or more, in the writes' queue before the next one, new reads are held (`ladybug-reads` in the pulse's waits) until the reads in hand have ended and the CHECKPOINT is done. No write runs then, so a write that reads never waits on itself. Reads in hand that take longer than 100 ms put it off until they have ended, so the model's own query (up to 60 s, `readOnly()`'s default limit too) never stalls the rest; the wait it allows doubles each time it is put off, up to 60 s, so overlapping reads cannot let the WAL grow without end. One that fails is a warning, never a failed write, and is asked again 16 MB later. Reads are held 120–285 ms for 16 MB of writes (2026-12-23: 11,000 to 86,000 nodes; Linux on 2 CPUs, 26,000 nodes, 159–181 ms). Any new CHECKPOINT, and any statement that makes the engine take one (COPY, an index build), must run through `alone` the same way. 0.24.1 lived through 1,039 checkpoints beside reads where 0.21.2 dies within a few hundred, but it moves a file from storage version 47 to 55 as it opens it, which an older strut then cannot open. A new engine moves every older file so (0.23.1: 47 to 53), for good, so before it touches one the open copies it, with its logs, to `graph.lbug.before-storage_v47.bak` (a rollback puts those back under the file's name; what was written since is lost). The log of a strut that was killed names the extension files its engine loaded, and a replay by a new engine that loads them ends the process, so they are moved aside until the log is folded in (`setExtensionsAside`; one that is missing is passed over); engine.ts — the dialect (`(n:Node {node_type: 'T'})`, `deleted_at IS NULL`, `label(r)`, CAST), nodes (pre-read `(node_type, key)` → CREATE the misses in one UNWIND, SET the hits; soft delete = `deleted_at` then the edges in three statements), edges (MERGE on `edge_key` — the rows of one shape in one UNWIND, a repeat in the batch or a lone row one at a time — typed columns only — an unknown edge property is an error, no alias rewrite, no flags, `SHORTEST` for the cycle check; an edge type needs its rel table), and the schema source = `LadybugSchemas` over ontology.ts (`holdsStrutTypes`: the resolver reads Strut types from the rows, not strut-schemas.ts); reader.ts — `LadybugReader`, the read surface over the one table: lookups, `namesLike`, neighbors and counts (two directed statements, `importance` order in TS), schemas from the Schema rows (the root Thing left out), columns from the catalog, and `search` = `QUERY_FTS_INDEX` (all words required, any-word fallback, no fuzzy) + `QUERY_VECTOR_INDEX` (`1 - distance`), both filtered after their top-k so every filter over-fetches both halves, into the shared fusion. The one filter inside an index: an untyped search's vector half, when a type says `untyped_search: false`, reads a projected graph without those types (`untypedGraph`: `PROJECT_GRAPH('untyped_<hash>', {'Node': 'NOT n.node_type IN [...]'})`, made once per connection, read lazily); its keyword half drops them after the read and widens, since `QUERY_FTS_INDEX` reads no projected graph (0.21.2: "Table … does not exist"). One namespace; a domain is the types whose Schema names it; hidden = `deleted_at`, no per-field vectors; Schema rows are never hits. No migrations, no pass

### `src/graph/bolt.ts`

neo4j-driver wrapper (`Neo4jConfig`); int() for Integer writes (plain JS numbers write as FLOAT). `run` and `txRows` time every statement for the pulse (src/pulse.ts, docs/server.md); `explain` answers a statement's plan operators (`EXPLAIN`, nothing runs), which the pulse asks of a slow one — `txRows` takes the `Bolt` to explain through (the Neo4j engine's transactions and the search reader pass theirs). On a LadybugDB file the same timing wraps every connection's statements (`timed` in ladybug/db.ts; a slow READ is EXPLAINed on the read connection, never a write) and the write queue reports its waits as `ladybug-writes`

### `src/graph/deletion.ts`

the one delete model, as NEO4J fragments: NODE_LIVE / EDGE_LIVE filters, EDGE_IN_SCOPE (both ends :Data_Bank in $ns), nowMs, DELETE_NODE_TAIL (stamp deleted_at ms + is_deleted, hard-delete in-scope edges). Edges are never muted. A node whose type says `erase_on_delete` is not stamped but erased (`NodeEngine.erase`, "Types whose delete erases" below)

### `src/graph/strut-schemas.ts`

the 14 Strut node types (StrutApp + StrutAppVersion, plans/apps.md §1.3; StrutJob: exact_key on the job id, indexed title + summary, plans/job-index.md §6; StrutArtifact the newest: one per (job, artifact id), exact_key, the fold's newest version, `HAS_ARTIFACT` from its job and `DELIVERED` from each run whose output declared it, and `pr_state` (`merged` | `closed`) on a pull request once `job/pr-checks` found it over; StrutProposal the newest: one per proposal, exact_key, a projection of its record — `IN_RUN` the run that made it, `ACCESSED` each node its apply wrote, `proposal_status` never `status`, plans/proposals.md §2) + the edge registry (label registry in plans/generic-storage.md; `StrutJob -ABOUT->` any node: each live link on a job's record, plans/work-about-a-node.md; `IN_CHAT` from a builder chat's `StrutTurn` and from an assistant conversation's `StrutAgentSession`, one `StrutChat` type for both, its `kind` saying which; `PUBLISHED` from a `StrutJob` to each workflow, step and app version a run of it published, beside `Person -PUBLISHED->` for the version's `actor` (a seed rule, seed-types.ts), none for a name only a peer or a stranger's run gave (`knowsActor`, core.ts: the projector's rule for `LAUNCHED`): written with the version by `GraphWorkspaceStore`, the version's own `job` and `run_id` staying the record, so read those and never the link (an imported version has none), docs/server.md; `CAUSED` from a `StrutJob` or a pull request's `StrutArtifact` to an `Error`, and `FIXED` from a `StrutJob`, each with `how` and `at`, `errors.ts` below); a workflow's and an app's version keep `first_used_at`, when it was first used (epoch seconds), and `used_days`, the first seven days it was (`errors.ts`); author-time checks. The four WORKSPACE types (StrutWorkflow/-Version, StrutStep/-Version) are `exact_key`: their node_key tokens are the HEX of the exact name (`strutstep-706f642f74657374` for `pod/test`), not jarvis's sanitized form, which strips every non-alphanumeric and made `pod/test` and `pod_test` ONE node (swarm38, 2026-10-07); the run/chat types keep jarvis's composition. The flag never reaches the Schema node

### `src/graph/schema-seed.ts`

idempotent domain registration through `SchemaSource`: Thing root, Schema nodes, CHILD_OF, the migration stamp; the constraints and vector/fulltext indexes are Neo4j DDL (`engine.bolt`). It creates `strut_search_text_index`, the one keyword index the reader uses, and each domain's `domain_<d>_search_text_index` (the same `Data_Bank` text, `Domain_<d>` nodes: what an untyped search reads around a type that says `untyped_search: false`), made at boot for every domain the graph's Schemas name (step 8) and by `createNodeSchema` for the domain a new type brings; no attribute index per domain (an older graph keeps the ones it has, unread). Also the seed types (seed-types.ts), each created through `createNodeSchema` only when no Schema has its name, and each of their edge rules only where the graph does not already allow that edge; Neo4j also gets `Person -SENT-> StrutAgentSession` that way (a Jamie turn's speaker: a Ladybug file keeps no agent sessions). A seed type's row that exists is strut's, so an attribute added in code since (`Concept.step`, 2026-11-24) is added to it, add-only, as a Strut type's is (`reconciled` in the report). A seed type the graph holds under another key (a `Person` a box declared with `graph/create-schema`, keyed by its name; an older graph's, written while jarvis shared it) is not ours: left exactly as it is, given none of the seed edge rules that touch it (`LAUNCHED`, `STARTED`, `SENT`), and named in `foreign`, so the projector writes no `Person` there; a seed type under such a parent (a `Video` under a box's own `Content`) is left out the same way (`parent … is foreign`). Returns `mode: "file"` at once on a store that seeds its own Strut types (Ladybug). Dictation's vocabulary (seed-types.ts `VOCABULARY_TYPES`: `Lingo`, `Mishearing`) is seeded the same way: created when missing, a held one extended add-only when it is dictation's (keyed by ref_id, requiring nothing dictation does not write), and one that is not (an app's own `Lingo`, keyed by its name) replaced by dictation's when nothing of it is there — no node, live or soft-deleted, in any namespace, no subtype and no edge rule: its Schema node goes with its CHILD_OF link, `replaced` in the report — and otherwise left exactly as it is, `foreign`; the boot warns about both (backend.ts), and dictation refuses to write on a graph with a `foreign` one

### `src/graph/seed-types.ts`

the types BOTH engines seed beside the Strut ones (plans/ontology.md): Claim, Check, Evidence (the claim layer) and Concept, under the names and key specs jarvis's library gave them (so older graphs keep their keys), with the attributes strut writes and reads (Concept's `step`: the read step a page under `Recent Work` lists its items with, and `types`: the node types a page under `Dream` covers, docs/knowledge.md; `ABOUT` goes from a Concept to any record it is about), and `Person` (anyone: someone memory knows of, or someone who signs in here; keyed by its ref_id since two people may share a name, found by its `email` or its `actor` — both identifiers, so a second Person with either is refused; the user is the one marked `is_owner`), and `Plan` / `PlanStep` (a job's plan and its items, plans/plan-nodes.md: written by the projector from the job's `plan.md`, `plans.ts`; a Plan keyed by its job id as hex, `plan_key`, so two job ids never share one, a step by its plan and its item's id), `Usage` (one app's or one workflow's use on one UTC day, `ABOUT` it, written by the pass in src/usage.ts, docs/apps.md: keyed by its subject as hex and the day; a workflow's has no page's counts; who launched its runs as JSON; not embedded, left out of an untyped search and, unless asked for by type, of neighbors and the walk (`excludedNodeTypes`, steps/lib/graph/_shared.ts); no `role`, so home sync does not copy it; erased by a delete; its attributes have names of their own, `people_count` and not `people`, since a LadybugDB file holds one column type per name and an app may declare the plain ones), and `Error` (one distinct error, `errors.ts` below), `Content` (external reference material in the `Content` domain, keyed by `ref_id`; `url` is a plain field, never an identifier, since a child inherits its parent's identifiers and parts of a piece share its URL) with its 6 kinds of media (`Video`, `Article`, `SocialMediaPost`, `WebPage`, `TextContent`, `Image`), `Account` (an account on an external platform in `Entity`, keyed by `platform-handle`, its platform a field), and `Topic` (a subject or theme of discussion, study, or interest in `Content`, keyed by `topic-name` with `alt_names`), their edge rules (with `Person -LAUNCHED-> StrutRun` and `Person -STARTED-> StrutJob`, a plan's `IN_JOB`, `HAS_STEP`, `AFTER` and a step's `IN_JOB`, an error's `ABOUT` its workflow, app or pull request, plus `Content -AUTHORED_BY-> Account`, `Person -HAS_ACCOUNT-> Account`, and `Content -RELATED_TO-> Topic`, which every type under `Content` takes), and their domains (`Epistemic`, `General`, `Entity`, `Content`). `Content`, `Account` and `Topic` are core because different writers meet at them; a type for one platform (a YouTube video, an X post) is a package's, under the kind it is. Ladybug's registry.ts seeds them at open, schema-seed.ts on Neo4j; every other type is created at runtime. Beside them dictation's vocabulary, `VOCABULARY_TYPES` (docs/audio.md): `Lingo` (an entity word, keyed by its ref_id so a word with no Latin letters is one) and `Mishearing` (a hidden record, not embedded), which ladybug/registry.ts takes from here; `notDictations(held, ours)` says why a type the graph holds under one of those names is not dictation's (another key, an attribute of another type, a required one dictation never writes)

### `src/graph/plans.ts`

A JOB'S PLAN in the graph (plans/plan-nodes.md): `readPlanFile` reads the items block at the top of a `plan.md` (YAML's failsafe schema, so a job id of digits stays text; an item needs an `id` and a `title`, a second id that keys like an earlier one is left out, an unknown `state` is `planned`, an `after` naming no item of the plan is dropped; null when there is no block or no item), and `writePlan` writes it the way the file says it now: one `Plan` (`IN_JOB` the job that keeps it; its summary the file below the block, capped at 2,000 characters), a `PlanStep` per item (`HAS_STEP`, its `position` the file's order, its `state` planned / later / done / dropped), a step the plan held and the file no longer lists deleted, and each step's `AFTER` and `IN_JOB` edges set to exactly the ones the file names (one no longer named deleted, a job the graph cannot find given no edge). `holdsPlans`: the graph's `Plan` and `PlanStep` are strut's (their key specs), else nothing is written. The projector calls them at the end of each top-level run of a job whose directory has `plan.md` (projector.ts `projectPlan`; an item's job found by its key, written from the index when the graph has none), so the model keeps its file and calls no tool. `readPlan` reads a job's plan back for a card to draw (the `job/plan` step, Jamie's chart): its title and each step in the plan's order with its state, the ids of the items it comes after and of the jobs it was done in; null when the graph holds none. Tests: `plans.test.ts` (both engines, `job/plan` with them), and the projector's "a job's plan".

### `src/graph/errors.ts`

WHAT WENT WRONG, AND WHAT CAUSED AND FIXED IT (plans/organization-memory.md §4.2): one `Error` node per DISTINCT error, written by code where strut already handles the event, with no model call.
- **One or two:** the place and the message's FIRST LINE that says something, stripped (`stripMessage`): URLs, emails, paths, ids, numbers and quoted values taken out, cut to 200 characters. An HTTP status stays (`HTTP 401`, `status code 500`), JSON that begins on that line, or right under one that ends in a colon, is read whole, however many lines it covers: the error is its `message` values, each with the `path` it is about, its `type` and its HTTP status (`Input validation failed: total: Invalid input: …`, a Zod error's), and when it has none of these, its strings. The cut is on a whole character. The step type is no part of it (the same failure from another step is the same error), only kept on the record. So a new bug can hide inside an old record: "Cannot read properties of undefined (reading 'a')" and "(reading 'b')" are one error, and the second gets no cause of its own.
- **At most 50 a place** (`ERRORS_PER_PLACE`): a new one then takes the place of the oldest that was seen once and that nothing links to, which is deleted (back again, it is not new, and gets no cause). With none to give up, it is counted on one more record, "Other errors", which gets no cause and no fix; nor does an error first kept after that record exists, which may have been among them. Only the first 4,000 characters of a message are read, and no pattern takes longer than its text is long: a page may send a message of any length.
- **What it holds:** `error_kind` (`run`, `page`, `check`), `error_place` (`workflow:<name>`, `app:<name>`, or the pull request's URL), `step_type`, `error_message` (the stripped line, what it is embedded and searched by), `error_sample` (one occurrence, at most 4,000 characters) with its `log_ref`, `first_seen_at`, `last_seen_at`, `seen_count`, the `first_version` and `last_version` it was seen in (a pull request's: the commit), `newest_version` (the newest by publish order it was ever seen in, which the last sighting need not be: an old tab, a pinned run) and `open_seen_at` (when it was last seen with nothing newer in use; gone once no later version can have ended it), `longest_gap` (the longest it stayed away before it came back, in seconds), and `caused_at` and `fixed_at` (when its cause and its fix were last written, absent while it has none: a link moves no date of its own, so this is how the record itself changes on the day it gets one or loses one, and a reader by `updated_at` sees it). `ABOUT` its `StrutWorkflow`, `StrutApp` or the pull request's `StrutArtifact`; a place the graph does not hold gets none.
- **Where they come from:** `noteRun`, a top-level run's end (`projectRunOnce`; docs/engine.md "A run's error"); `noteCrash`, a page's kept `app/report-error` run; `noteChecks`, each read of a job's pull request (docs/jobs.md `src/pr-checks.ts`). Not yet: a call that keeps failing (the app monitor's warning) and a visitor's page.
- **Never a test's**, neither an error nor a use: a trial (a test on a past job is one), a check's run, a run another run started, an app's preview version, a load test's person (`src/tests.ts`), and whatever is marked `use: false` (a load test's, strut's own browser looking at a page: a call, a crash, a run the page starts). Nor does a version a test published earn a cause or a fix: it records no job (docs/engine.md `src/workspace.ts`). A journey plays on a strut of its own (`src/journeys/copy.ts`), whose graph is not this one.
- **A use** is one that worked: a top-level run that ended well, a page's call that was answered (`noteUse`, at most once an hour per version, and at once after a crash or a write of the app, which may make another version live). It stamps `first_used_at` on the version (a run that started earlier and ended later moves it back) and adds the day to `used_days` (UTC, the first seven). A failure stamps nothing, or every first crash would fall on its version's first day.
- **An unknown cause or fix is better than a wrong one.** Every rule below is all or nothing, and where two jobs could be meant neither is written. A version's job is read from its `job` field, never from a `PUBLISHED` link.
- **A version made live again is not a new one**, and earns neither: `causeOf` looks at whether a later one was in use before the error, and one that only ever failed was (it is the `newest_version` of an error), being the usual reason to go back; `fixOf` only at versions published after the newest it was seen in. A thing deleted and made again under its name starts over: what broke before that is not fixed by it.
- **`CAUSED`, `how: "first version"`** (`causeOf`): the error was never seen before; its version records its job; and it came within a day of that version's first use, however long after the publish that was (published on Friday, first used on Monday, broken a minute later). When the failure is itself the first use, the version must be under a day old. Last, a look back: when one of the workflow's last 500 failed runs from before the version was published said the same (`StrutRun.error_message`; for an app, its kept crash reports), the error is older than the version and gets no cause.
- **`FIXED`, `how: "stopped after"`** (`fixOf`): the first version published after `newest_version` to be used records its job; the error still happened within the day and a half before that first use (`open_seen_at`: a nightly run's comes a day apart, and a little more); and since that first use, that version or a later one was used on seven different days without it, seven full days went by, and it has been quiet for longer than it ever was before (`longest_gap`). Decided when the thing is used, so nothing looks on a clock, and a quiet week in which nobody used the thing says nothing.
- **No fix for an error that ended without one:** the version of a workflow it was last seen in ran again and worked, so it stopped by itself (an app's page call says nothing of its crash, so this is a workflow's alone); or people went back to an older version, which is so only when that version is the ACTIVE one: a tab still open on it is not. Either clears `open_seen_at`, as does an error whose fix can never be told, so a later run reads only the errors still open: one query, whatever the place holds.
- **Neither, when another job may be the one:** a version of the same thing that another job (or a person) made was first used, or published and not used, within a day of that first use; or was published in between and never used, so that the version in question holds its change too; or a step, a subflow or a granted workflow the version uses got a version of another job's in the day around its publish and first use, or in between (one level deep: `USES_STEP`, `DEPENDS_ON`, `USES_WORKFLOW`). For a fix, the version that had the error is no doubt, whoever made it, however recent: it cannot have ended its own error. And another job's change counts for as long after the first use as the error ever stayed away (`longest_gap`): one that comes every ten days may be ended by whatever changes in the next ten.
- **`CAUSED`, `how: "check"`:** the pull request; and the job whose run first `DELIVERED` it, when that job made the commit that failed: its own checkout's git log says so (`madeAt`, src/pr-checks.ts), so a job that only lists the pull request, or a person's push, is never blamed; and nor is it for a merge, a rebase or an empty commit, or for a check that already failed on a commit before. A check that later passes on the commit it failed on was a flake: its `CAUSED` edges are deleted, nothing fixed it, and failing again on that commit brings none back.
- **`FIXED`, `how: "check"`:** every check is green on another commit, one that job made in a turn told to fix them, with a change of its own: merging or rebasing on `main`, or an empty commit to run the checks again, fixes nothing. A person's commit credits nobody.
- **Seen again, an error loses its `FIXED`**, and a later fix writes a new one, the same job's too. What is written stays otherwise: the edge writer keeps one edge per source, type and target, so running anything twice writes nothing twice. An error a person deleted that comes back is not new, and gets no cause.
- Writes are one at a time per graph (`inTurn`; `errorsSettled` waits for them), and best effort: a failure is logged and the run, call or pass goes on. A graph with an `Error` type of its own gets none. There is no backfill: `graph/project` over older runs writes none.
- **What it cannot tell**, known and left so: an outage on a new version's first day is blamed on that version's job, and an error that came once, in the last use before a new version, is credited to that one's. A change two levels down (a step of a subflow's), or in strut itself, is not seen. An error that returns in a later version keeps the cause it had. Whether the base branch's own checks were red too is not asked (it would take one more read of the forge per failed check), so a job's commit on a red `main` is blamed for that check. An app is used, as far as this knows, when its page makes a call: one that makes none gets no cause, and one whose first call comes long after its publish looks new that day. So does a version imported from files (`fs-import.ts`), whose earlier use nothing kept.

Read them as any node: `graph/graph-search` with `types: ["Error"]`, and `graph/graph-neighbors` for its links. Tests: `errors.test.ts` (both engines).

### `src/graph/write-anew.ts`

`writeAnew(b, type, data, links, tx)`: write a node that, where a deleted one had its key, is the new one alone. The node writer restores a deleted node on a key match and keeps the optional fields it is not given (and on LadybugDB its old edges); this takes those fields off, and the edges of the given types into it. A version published again after a delete (`GraphWorkspaceStore`) and an `Error` that comes back go through it.

### `src/graph/node-writer.ts`

§6 validation gate + node_key composition (jarvis's sanitizer, verbatim; hex tokens for an `exact_key` type — `keyToken`) + Data_Bank (the type's `index` fields; for a type with no usable `index`, the fallback over `PRIORITY_FIELDS` and every field not in `DATA_BANK_EXCLUDED_FIELDS`, jarvis's lists kept as strut's: changing them changes the text written for every such node) + the create/upsert/restore/update semantics; issues no Cypher — `NodeEngine` does (`neo4j-engine.ts`, `ladybug/engine.ts`); softDelete (Domain_strut only) + retirePlannedEvidence; deleteNode (any type) hides, or erases a node whose type says `erase_on_delete` (`NodeEngine.erase`). A write may ask for `embed: "later"`: its text is written, its vectors cleared and handed to the backend's background embedder (`NodeWriterOptions.later` — Neo4j's pass `soon`, a Ladybug file's backfill, both in a worker thread), for a caller writing hundreds of nodes at once (MiniLM is ~9 ms a text on a laptop's CPU, inline on the main thread); with no background embedder, or on a caller's transaction, it embeds inline

### `src/graph/edge-writer.ts`

the edge rules (closed Strut registry for Strut sources, the resolver's edge schemas for the rest: every edge needs a rule, plans/ontology.md ruling 1), stamps, update() = jarvis PATCH /v2/edges/:ref_id (stamps protected), move() with its cycle check; an edge that takes another's place is dated as the first of those (`madeAt` → `EdgeInput.since`), so a run with a cut (cut.ts) finds what was moved since where it is now: move(), a branch merge that gives a page another parent (`landPages`, src/branch-merge.ts) and a page file that names another (`seedConcepts`); issues no Cypher — `EdgeEngine` does (on Neo4j: MERGE by edge_key with the IS_ALIAS rewrite, ON CREATE only, a legacy muted edge made live)

### `src/graph/schema-crud.ts`

createNodeSchema(): register a non-Strut node type like jarvis POST /v2/schema (its rules `role`, `embed`, `identifiers`, `key`, `untyped_search`, `erase_on_delete` and `find_by`, each set on an existing type when given; `ensureFindIndexes`, below) (parent, attribute grammar, node_key, CHILD_OF, constraint) or add-only extend an existing one, on both engines (on Ladybug a new attribute is a new column); on Ladybug a name or `aliases` entry that is already another type's name or alias is refused, and a `managed_by` type only takes its owner (plans/memory-in-workspace-graph.md decision 9; `SchemaSource.typesNamed`, Ladybug's — Neo4j checks neither). Also `schemaImpact()` (live/deleted instance counts, incident edge count, active CHILD_OF child schemas, and protected/system status), `softDeleteNodeSchema()` (tombstones `:Schema` with `deleted_at`/`is_deleted` and soft-deletes live instances, refusing Strut system/protected types and types with active child schemas), and `purgeNodeSchema()` (permanently detach-deletes instances, vectors/EdgeText rows, and the `:Schema` node; requires `confirm_permanent: true`).

### `src/graph/exact-key-migration.ts`

one-shot boot re-key of existing StrutWorkflow/-Version/StrutStep/-Version nodes from the sanitized name to the exact (hex) key — ledger-stamped, idempotent, every namespace, soft-deleted nodes included; ref_ids, edges and the Schema nodes untouched

### `src/graph/embeddings.ts`

local all-MiniLM-L6-v2 via transformers.js, tokenized like sentence-transformers (256 incl. specials), 2 intra-op threads; + the EMBEDDING PASS (plans/semantic-search.md §1): a timer in the serving process that keeps `Data_Bank` + `text_embeddings` + the domain label current on EVERY node of a Schema-marked type, whoever wrote it (stakgraph's ingest, an import) — stale = the stored text ≠ the writer's composition from the Schema's `index` fields, or no vector — strips the no-embed types (`embed: false`: `Turn` via its Schema, `StrutToolCall` / `StrutTurn` in code), pages by `node_key` (an index seek per page, never a scan), works 15 s a minute (the budget checked between batches of 100 rows), sweeps hourly (code types first), embeds NEWCOMERS by `date_added_to_graph` between sweeps (marked labels only, a `>=` cursor: stakgraph stamps a whole ingest batch alike). Its inference runs in a WORKER THREAD (`WorkerEmbedder`, over `ModelWorker` — src/model-worker.ts): onnxruntime-node's `run()` is synchronous, and on the serving process's main thread every forward pass stalled every request (swarm38, 2026-10-11: mcp's `/lab/health` 0.34 s → 1.74 s during a tick); the writer and search keep the in-process model. `GET /graph/embeddings` is its status; `STRUT_GRAPH_EMBEDDINGS=off` turns it off with the embedder. `soon(refs)`: the nodes a writer left without a vector (`embed: "later"`) are embedded in the next tick, ahead of the sweep and the newcomers (an updated node's stamp is old, so it is no newcomer)

### `src/graph/search.ts`

the read surface — `GraphReader` the INTERFACE every consumer reads through (`backend.reader`), `Neo4jReader` the read paths over bolt (ported from jarvis's), the ranking shared with `ladybug/reader.ts`: hybrid search (RRF + title boost + usage tiebreak; a question of 4+ words fuses the keyword half at half weight, quoted spans and words the analyzer would split are phrases — `fusionWeights`, `queryParts`), get/neighbors/counts, ontology, namespaces — on Neo4j jarvis's registry, the lowercased names on a `(:NameSpace {ref_id, data})` record (the Ladybug reader stores none: a file's namespaces are the ones its nodes are in). `listNamespaces` (and so `resolveNamespace`) reads across every record; `registerNamespace` write-locks every record in one order before it reads them (Neo4j's `_LOCK_` idiom), so registrations at once wait for each other and none is lost, and appends to the first, making one only when there is none. Nothing short of a uniqueness constraint serializes that first create, so registrations at once on a graph with no record may each make one; the reads cover them. Until 2026-11-29 a read took one record: a run's two parallel registrations on a new graph made two, and every write to the second's namespace was refused (`INVALID_NAMESPACE`). Routing: the keyword half reads ONE fulltext index over every node's composed search text (`strut_search_text_index` on `Data_Bank`, created by schema-seed.ts; none on a graph never seeded, where the keyword half reads nothing), its `type` and `domains` a WHERE after the index with the same over-fetch as vectors — so a runtime type is keyword-searchable on its declared `index` fields whichever type came first in its domain, as on a Ladybug file (plans/ontology.md item 4). The vector half (`routeIndexes`): a typed search reads the requested types' DOMAIN vector indexes with an over-fetch (`overfetch`: k from cap×10 by ×4 to 2,000 — the database cannot filter a vector query, so `type` is a WHERE after the nearest-k cut), an untyped one the global `text_embeddings_vector_index` — unless a type says `untyped_search: false` ("Types an untyped search leaves out" below): then `untypedOut` names the types left out, and the untyped search reads each other domain's index (`domain_<d>_vector_index`; for the keyword half `domain_<d>_search_text_index`), skipping a domain all of whose types are left out, with `NOT ANY(t IN $untyped_out …)` in the WHERE. `exclude` leaves results out by their `file` (`excludeRegex`: a path part matches whole `/` segments, a pattern with `*` or `?` the file name, case-insensitive; a node with no `file` stays) — one `=~` in the same WHERE, so a search with it over-fetches both halves, the keyword one's `limit` like a vector `k`. `linked` keeps results with a live edge of a type to a live node of a type (`parseLinks` → `linkedClause`: `EDGE>Type` leaves the result, `EDGE<Type` arrives at it, any one passes, the type resolved like `type`'s) — one `EXISTS` per entry in that WHERE, over-fetching the same way. A node it shows is live, unmuted, not blocked, and of no hidden record type (`visibility`: ladybug/registry.ts `HIDDEN_TYPES`, of which a Neo4j graph holds dictation's `Mishearing`), as the Ladybug reader leaves them out; graph/find refuses those types on both engines

### `src/graph/branch.ts`

the graph as a run on a CONCEPT BRANCH has it (src/branches.ts, plans/concept-evals.md item b): `onBranch(b, namespace)` — the reader held to the branch through the reader-list seam (`withBranch`, scope.ts: `ReadScope.concepts`, applied by both readers wherever they apply a list — a node is seen when it is a `Concept` exactly when it is in the branch's namespace; a keyed read of a Concept asked in the backend's own namespace or none reads the branch's, `branchedNamespace`; a Neo4j search reads the branch's namespace beside the one asked; a list that reads the own namespace reads the branch too; graph/find and resolve take the branch's namespace for a Concept, `branchedNamespaceOf` / `onBranchSide`; a raw query is refused, `BranchRawQueryRefused`) — and the writers wrapped: a Concept written there (asked in the own namespace, `default` or none; any other namespace refused), nothing else written there, `update` / `deleteNode` / `restoreNode` of a Concept off the branch refused, an edge (write, update, delete, move) with a live Concept at an end, or a branch page at one end and anything off the branch at the other, refused (a `GraphReadError` `REFUSED`). `assertBranchMove`: graph/set-namespace moves nothing into or out of the branch and no Concept; `assertBranchLink`: graph/assert's facts (written in a transaction of their own, temporal.ts) are held to the same link rule for the ends it is given. Schemas are shared (types are not on branches, ruling 6). Main never reads a branch: while the graph holds one (`GraphBackendBase.branches.held`, one object every handle and view shares, kept by the branches service — loaded from the records at boot, set before a create writes, read again after a drop), a LADYBUG search or fact search that names no namespace leaves out every namespace starting `branch-` (`BRANCH_NAMESPACE_PREFIX`, search.ts) and over-fetches for it; with none it issues the query it always did. Neo4j's reads name the own namespace already. A branch's namespace counts as read, for a raw query (`mayQueryRaw`), by a list that reads the own namespace — its pages are copies of the own one's — and against one that does not. Raw Cypher that names no namespace (the mcp lab's and Hive's over `:Concept`) sees a branch's copies: the builder's Ladybug conventions say to leave `branch-*` out

### `src/graph/cut.ts`

A RUN WITH A CUT reads the graph as it was (`RunTrial.cut`: a test on a past job, docs/knowledge.md "A PAST JOB IS A CASE too"). `cutSql(kind, cut)` is the filter as query text, `node(alias)` and `edge(alias)` to append to a WHERE plus the parameters they name: on Neo4j `date_added_to_graph` (ms; what strut's writers and jarvis's both stamp on every node and edge, where `created_at` is a type's own field in seconds), on Ladybug the core `created_at`. Made at the cut or later is out; so is one that was deleted then and has been written again since: a write that brings one back keeps its first date and notes the last time it was gone (`deleted_from`, `deleted_until`, ms, on no response; on a file `backFrom` is the SET, and `addDeletedSpan` in ladybug/db.ts gives a rel table that lacks them the two columns, looked for at every open: a table made by an older strut, after a rollback, has neither; on Neo4j a deleted edge is really gone, so one written again is new). One with no date is in, whenever it was made: strut's own from before dates were kept, and a package step's raw `CREATE` that writes none. A Concept in `cut.pages` (read as it is now), and the `PARENT_OF` edge that puts it under its parent, is in whatever its date (not one that put another page under it since). With no cut every clause is the empty string and there is no parameter, so an ordinary read's statement is what it was. It is applied below the tools: both readers put it wherever they put a reader's list (`ReadScope.cut`, search.ts and ladybug/reader.ts), edge counts, `linked` filters and a fact's evidence included, so search, get, the batched get, neighbors, edges and walk need nothing of their own. `withCut(b, cut)` (scope.ts) is the view, put on the run's graph by the runner (`bindTrial`), carried by every view made from it, and put by `graphFor` on a graph a step opened itself (`ctx.trial`). A read that goes round the reader (find, count, resolve, duplicates) takes `boundsOf(b)`: `cut`, to write into its own statements, and `query`, which in a run with a cut REFUSES a statement that does not name it, so a new read that forgets the cut fails rather than shows what came since; `whole` is the unheld query, for what strut must know of the graph as it is (a node's type, a page's version), never a caller's rows. Raw queries are refused (`CutRawQueryRefused`), and the view has no `bolt` or `lbug` handle. There are no versioned reads: a node made before the cut and changed after is seen as it is now, and so is where it sits: an edge that takes another's place is dated as that one (`EdgeInput.since`, edge-writer.ts). IT WRITES NOTHING (docs/knowledge.md "IT WRITES AND PUBLISHES NOTHING"): the writers (`nodes`, `edges`, `schemas`), the engines and the schema source under them are handed over by `readsOnly` (cut.ts), a proxy that keeps the methods named as reads and answers every other one, a method added later among them, with `REPLAY_REFUSED`; a transaction (`tx`) and the readers' `registerNamespace` are refused too. A value kept under a symbol is not handed out: a guarded writer keeps the writer under its guard there. A trial with no cut writes as any run does. Tried and taken out (2026-12-23): writes let through live, not read back, a name the cut hides refused; and a namespace for each sample's writes: the typed reads kept them apart, but the package build, the other writers, graph/changes and raw queries did not, and every server's edge reads paid for the condition. Tests: `src/graph/cut.test.ts`, every read and every write on both backends

### `src/graph/backend.ts`

openGraphBackend(cfg): `GraphConfig` is `Neo4jConfig | LadybugConfig` (`{ kind: "ladybug", path, namespace: "default" }`), overloaded per kind, cached per config. Neo4j: runs the migrations and the seeds on first open (strut bundles no jarvis library: plans/ontology.md), then STARTS the embedding pass (nothing waits on it; `close()` stops it). Ladybug: the handle's open IS the schema (DDL + the ontology seed) — no migrations, no pass; `reader` is the `LadybugReader` over its FTS + HNSW indexes, the writer embeds inline

### `src/graph/wiring.ts`

the default server's workspace from env: `workspaceBackendFromEnv` (`STRUT_WORKSPACE_BACKEND`: neo4j | ladybug | fs), `graphWorkspaceFromEnv` (Neo4j: NEO4J_*), `ladybugWorkspaceFromEnv` (the file at `STRUT_GRAPH_DB`, default `<dataDir>/graph/graph.lbug`, its own owner-only folder like memory's; then the fs import), `graphMaterializeDir` (`steps/_graph`)

### `src/graph/fs-import.ts`

the one-shot fs → graph import (plans/ladybug-backend.md §6 item 4, §7.1), a boot step: `FileWorkspaceStore.snapshot()` published through the GraphWorkspaceStore — every workflow version under its own label with description + provenance, then active / category / publisher / owner / cap / automations; every step version in label order, then the active one — and only once it all went through, the files moved to `<dataDir>/fs-workspace.imported-<ts>/` (the run store's `workflows/<name>/runs/` stay) and the `Migration` ledger stamped. Content-addressed, so a rerun is a no-op; a label holding OTHER content in the graph is `fs_import_conflict:`; a non-active version today's lint refuses is skipped and named; a version keeps when it was published (`publishedAt`) and who, which job and which run made it, as fields: no `PUBLISHED` link and no `Person`, since it runs before the store has anyone to link (`setPublishers`)

### `src/graph/query.ts`

readQuery(): read-only raw Cypher for the chat builder's graph_query and the `graph/query` step — keyword pre-check (writes, apoc, and Ladybug's COPY / LOAD / INSTALL / ATTACH / IMPORT / EXPORT + the index procedures) + the engine's own read-only mode (a READ tx on Neo4j; on Ladybug `LadybugHandle.readOnly`, a READ ONLY transaction on a connection of its own), streamed row cap, query timeout, strings/vectors compacted. The tool description and the prompt's "Graph backend" line say how nodes are laid out on each (`graphConventions`, ai/prompts.ts)

### `src/graph/count.ts`

countGraph(): `graph/count`'s nodes by type and edges by type in one namespace, with the totals — what agents wrote raw Cypher for, a different statement on each engine. Two grouped statements with the dialect helpers (`typeOf`, `edgeType`, `live`, `edgeLive`) over every data node (`(n:Data_Bank)` vs `(n:Node)`). A node counts as graph/find reads one: live, unmuted on Neo4j, of a type the ontology knows (no `HIDDEN_TYPES` row), not hidden by the caller's list (`boundsOf`, `hidesType`, `readsNamespace`), a branch's Concepts on a Concept branch (`branchedNamespaceOf`, `onBranchSide`). An edge counts when it is live and both ends count; on a Ladybug file a fact only while current (`timeClause`), as graph-get's edge counts. Tests: `src/graph/count.test.ts`, on both engines

### `src/graph/test-util.ts`

`testBackends()`: the list every behavioral graph suite iterates — a Ladybug temp file (skipped with `STRUT_TEST_LADYBUG=off`, or with the reason when the addon or the extensions are missing, which on CI is a failure) and Neo4j when `STRUT_TEST_NEO4J_URI` is set (wiped between cases: a throwaway container only); the check that Ladybug runs here makes a whole file, and the first `open` takes it; `open({ embedder })` hands the writer and the reader one embedder; `seedConceptSchema` lets a suite write Concepts on either engine (the one Schema row on Neo4j); `rawNode` / `rawEdge` / `setNodeProps` / `edgeCount` / `nodeCount` / `anyNode` / `typeFrom` / `rawWrite` give a test the same picture on both engines; `wipeGraph` + the canonical snapshot

### `src/graph/fixtures/`

Python-produced MiniLM golden vectors + jarvis sanitize_node_key parity cases

## Private domains

A package may keep graph DOMAINS to itself (`private: { domains: [vault] }`
in its `strut.yaml`; `PrivateDomains` in `src/graph/scope.ts`). The nodes of
the types in such a domain are read and written through strut's graph doors
by that package alone. It is for what a package's rules trust or must not
show: its tasks' leases, verdicts and test answers.

- **Who the package is.** A step of its own: the fence hands it the bag's
  graph as its package (`ownedBy`, src/packages/fence.ts), and it carries
  that to every strut graph step it calls with its context. And a step run
  in one of the package's workflows or apps (`ctx.package`: a workflow's
  `graph/find`, a tool call of an agent in it, the own call of a page of
  its app). Everyone else is not: a person's page or route, Jamie and every
  other agent, another package, a visitor.
- **Reads.** `graphFor` adds the box's private domains, less the caller's
  own, to the list its reader is held to (`ReaderList.private_domains`), and
  they hide as a host's `exclude_domains` do, on both engines: get, find
  (`unknown node type`), search, neighbors, walk, resolve, merge. The
  ontology steps and `GET /graph/types` leave the types out too
  (`withoutPrivate`). `GET /graph/nodes/:ref_id` is a 404.
- **Writes.** The same view's writers are guarded (`guardedWriters`): a node
  write that names a type of a hidden domain, an update, delete or restore
  of a node of one, and an edge to or from one are refused (`… is
  <package>'s own (its private domain "<d>")`), before anything is written.
  A write by ref_id costs one read of the node, only on a box that has a
  private domain. `graph/create-schema` refuses a type declared into the
  domain, and an extension of one in it (`privateTo`).
- **Knowledge's admin page reads them, and writes none.** A call of strut's
  own Knowledge page shown to an admin (`readsPrivate`: `strut/knowledge`,
  first-party, `admin`, the page's own call, never a run it launches)
  carries the other packages' domains as `ReaderList.read_only_domains`
  instead: its reads see them, its writers are guarded as anyone's are.
  `graph/get-ontology` marks each such type `kept_by: <package>`
  (`keptTypes`), and the page offers no New, Edit or Delete on it. A
  member's Knowledge page, every other page and every agent see nothing.
- **The map** is the box's installed packages, read after every package
  write as the git hosts are (createStrut's `privateDomains`); every door
  asks it at each call, so an install takes effect at once.
- **Step code that is not strut's own** (a package's step, a step a member
  or the builder wrote) gets a graph whose typed writers refuse another
  package's private nodes, and whose raw writes name their types (below).
- **What it does not hold.** A raw read-only query (`graph/query`, the
  builder's `graph_query`, a step's own `graph.query`) still reads the
  nodes: its rows carry nothing to filter by, and a private domain never
  turns raw queries off (ruled 2026-12-10; a host's own `exclude_domains`
  still does). The engine's own handles on the bag (`graph.bolt`, the
  node and edge engines) are no door. The change feed still lists a private node's
  id, type and time. An app in the public view shows the types it
  declares, whoever keeps them. A package that is uninstalled keeps
  nothing: its nodes stay, open to every reader.
- **At install** (`checkPrivateDomains`, src/packages/graph-types.ts): a
  private domain is one package's, is the `domain:` of a graph type that
  package ships, and holds no type that is not its own, in the set or on
  this graph already. Each refusal is a `409`.
- Tests: `src/packages/private-domains.test.ts`, on both engines.

## Raw writes name their types

Code strut does not ship runs its own Cypher through `ctx.services.graph`:
`query`, and `run` inside `tx` (`checkedGraph` in `src/graph/raw-writes.ts`,
handed out by the fence to a package's step and by `holdStep` to a step a
member or the builder wrote). A read runs as it is. A write runs only when
every node it deletes, sets, removes, makes or links comes from a pattern
that names its type, and no type it names is in another package's private
domain. `MATCH (n:Initiative {status: 'old'}) DETACH DELETE n` runs;
`MATCH (n) WHERE n.updated_at < $t DETACH DELETE n` is refused (`raw graph
write refused: …`, a `ScopeRefused`).

- **A type** is a label on Neo4j (`Node`, `Data_Bank` and `Domain_*` name
  none), and on a LadybugDB file the pattern's `node_type`:
  `(n:Node {node_type: 'Initiative'})`, as `dialect.node` writes it. A
  variable a typed pattern bound earlier in the same part of the query is
  typed when named again, through `WITH n` and `WITH n AS m`; so is one an
  `UNWIND` or `FOREACH` takes from `collect(n)` of a typed `n`. A
  relationship is written when one of its ends is typed. Each side of a
  `UNION`, each statement, and each subquery body has its own variables.
- **Refused besides**: label expressions (`:A|B`, `:!A`, `:%`, a label in a
  parameter), procedure calls and `apoc`, `LOAD`, and schema and admin
  statements, but a Neo4j index or constraint (`CREATE`/`DROP INDEX`,
  `CONSTRAINT`), which a package manages (neo4j-optimiser).
- **It reads the text**: it stops a write that forgot its types (the
  cleanup that matches every node, the walk to whatever is linked), not
  code set on getting around it. What it cannot follow it refuses: a
  node reached through a relationship, a renamed value, a path's nodes.
- **Strut's own steps are not held to it**: `graphFor` takes the graph a
  checked one was made from (`UNCHECKED`), so `graph/*` and every lib step
  a package calls with its context run their own Cypher, under the view's
  guard as before. The typed writers' own statements are strut's too
  (`inWriter`).
- Tests: `src/graph/raw-writes.test.ts` (the reading), and
  `src/packages/private-domains.test.ts` (a package's step, the owner's, a
  member's, on both engines).

## Types an untyped search leaves out

A type may say `untyped_search: false` (`graph/create-schema`, a package's
`graph/<Type>.yaml`). A search that names no type and no domain leaves its
nodes out; one that names the type, or its domain in `domains`, finds them as
before. It is for types with many nodes whose names are every word, which
crowd every other search: an index of code (stadeum/code-graph's `Code*`
types, about 22,000 nodes for one large repository), where an untyped "Concept
pages" came back as tests and a function named `page`.

- **Stored** on the Schema: a property on Neo4j, an `untyped_search BOOL`
  column on a LadybugDB file (added at open). In `SCHEMA_CORE_PROPERTIES`, so
  it is a setting, never an attribute. A subtype inherits it unless it says
  otherwise, as `embed`; unset is `true`.
- **Read at every untyped search**, from the Schemas (`untypedOut`,
  search.ts). Nothing is written to the nodes: no label, no embedding, no
  index entry. Setting it, or setting it back with `untyped_search: true`,
  takes effect at the next search. Leaving the line out of a later
  create-schema or type file leaves it as it is, as `embed`.
- **Out of what the search reads**, so none of its results go to them:
  - Neo4j: the global indexes hold every node, so the untyped search reads
    each other domain's index instead and merges them (vectors by cosine,
    which compares across indexes; keywords by Lucene score). A domain all
    of whose types say it is not read.
  - A LadybugDB file: the vector half reads a projected graph without those
    types. Its keyword half cannot: the FTS extension reads no projected
    graph, and a file has one keyword index over every node. There the
    keyword half drops them after the read.
- **A LadybugDB file pays for each column a query names**, about 200 for a
  whole node, more than for the rows it reads. So `neighbors` reads the node
  it starts from once, after its edges: on every row beside the other end it
  doubled the time (50 ms against 19 for one direction, 2026-12-23).
- **A LadybugDB file's keyword half asks once per word.** Its reads wait in
  one line, so a search asks all of a message's words at once, and a search
  by type (or with `exclude_types`, `domains`, `exclude`, `linked`) reads each
  word's index once where the word is in fewer rows than that read asks for:
  the rows the filter leaves out come back empty, so the read says whether
  there were more (`overfetch`'s `full`). Until 2026-12-23 it widened up to
  three times per word, one after another: about 50 queries for a sentence. It asks nothing for the
  commonest words the index holds for no row (`STOP_WORDS`, reader.ts; a test
  asks the index for each): "the" or "what" took 15 to 80 ms to find nothing,
  about half the time of a sentence's search.
- **`exclude_types`** (`SearchParams`) leaves out more types for one search,
  the same way, beside whatever it names in `type` or `domains`: graph/walk's
  `exclude_node_type`. Its keyword half reads up to 50,000 rows past them
  (`EXCLUDED_OVERFETCH`, where a typed search stops at 2,000), since they are
  logs: one busy app's name matches thousands of its runs. It stops where the
  index has no more, so only a search that meets that many pays for them
  (20,000 matching runs: about 0.2 s on Neo4j, 0.7 s on a file).
- **Dropped after the read** when they cannot be kept out: a type that shares
  its domain with types that stay (strut's own `StrutWorkflowStep`, or give
  such types a domain of their own: the code index's is `code`), and on
  Neo4j a search with no domain to skip, one whose domain index is missing or
  not yet online (a new domain's, or after the upgrade while
  `domain_<d>_search_text_index` builds), or a graph with a live type that
  has no domain — those read the global index. The read is at the page's
  size, as a search that leaves nothing out, and is read again wider only
  when left-out nodes took places on a full page (`readPast`, search.ts): a
  type left out costs nothing until its nodes match.
- A graph where no type says it searches exactly as before.

## Types whose delete erases

A type may say `erase_on_delete: true` (`graph/create-schema`, a package's
`graph/<Type>.yaml`). A delete of one of its nodes then removes it for good,
on both engines, instead of hiding it. It is for nodes copied from something
kept elsewhere, which can be made again: an index of code
(stadeum/code-graph's `Code*` types), whose package deletes a node for every
function a commit removes, and every node of a repository that leaves the box
(about 22,000 for a large one). Hidden, those stayed in the graph and its
indexes for good, vectors and search text included, and were filtered out
after every lookup.

- **Stored** on the Schema, as `untyped_search` is: a property on Neo4j, an
  `erase_on_delete BOOL` column on a LadybugDB file (added at open), in
  `SCHEMA_CORE_PROPERTIES`. A subtype inherits it unless it says otherwise;
  unset is `false`. Setting it on an existing type is a rule change, as
  `embed` is (`changed: ["erase_on_delete"]`). The resolver carries it as
  `NodeSchema.erase_on_delete`.
- **Read by `NodeWriter.deleteNode`** (`graph/delete-node`, a dictation undo,
  a branch merge: every delete of a node of any type). In one transaction it
  reads the node's type and, for such a type, calls `NodeEngine.erase`
  instead of `softDelete`:
  - Neo4j: `DETACH DELETE`. Every edge goes, whatever its other end (another
    namespace's too: a node cannot be removed and keep them), and the vector
    and search text leave the indexes with the node.
  - A LadybugDB file: the node row, every edge, and the search rows of its
    edges (the `EdgeText` rows its facts are found by). The file's rule is
    that a delete hides (plans/graph-temporal.md), except for such a type.
  - The result says `erased: true` and counts every edge removed.
- **What still works**: a package's `on: deleted` gets the node's last values,
  read before the delete (`lastValues`, graph-writes.ts), and the change feed
  reports the delete as any other. A later create with the same identity
  makes a new node with a new ref_id. The node's files (node-files.ts) go at
  the next sweep, as for any node the graph no longer holds.
- **What is gone**: nothing of the node is left for `include_deleted` to show
  or for `graph/restore-node` to bring back. The restore says so when it
  finds nothing; there is no node left to read the type from.
- Turning it on erases nothing already deleted: a node hidden before stays
  hidden until something removes it. strut's own types (a closed registry)
  do not take it. A graph where no type says it deletes exactly as before.

## Which packages declare a type

A package's install stamps each type its release declares: `package_stamps`
on the type's Schema (a list property on Neo4j, a `package_stamps
STRING[]` column on a LadybugDB file, added at open), one stamp per package,
the JSON of its release (packages/graph-types.ts `stampPackageTypes`). The
installed list reads them, so a package of graph types alone is listed
(docs/packages.md). In `SCHEMA_CORE_PROPERTIES`, never an attribute, and
left out of the ontology a reader lists (`splitSchema`): it is strut's
bookkeeping, not something a model needs.

## Types looked up by a field

A type may say `find_by: [field, …]` (`graph/create-schema`, a package's
`graph/<Type>.yaml`): the fields its nodes are looked up by, with
`graph/find`'s `where` or a package's own query. On Neo4j each gets an index
on the type's label, so such a lookup reads the nodes that match instead of
every node of the type. Without one, a package whose records grow with use
(the Stakwork package's turns at tasks, one per worker per task, ever) gets
slower at every lookup as its history grows.

- **Stored** on the Schema, as `untyped_search` is: a list property on
  Neo4j, a `find_by STRING[]` column on a LadybugDB file (added at open), in
  `SCHEMA_CORE_PROPERTIES`. Each field is a one-value attribute of the type,
  its own or inherited (not a `list` or `complex`). Not inherited: a
  subtype's nodes carry its own label, so it names its own. Setting it on an
  existing type is a rule change (`changed: ["find_by"]`); a type file or a
  create-schema without the line leaves it as it is.
- **The indexes** (`ensureFindIndexes`, schema-crud.ts): one range index per
  field, `CREATE INDEX IF NOT EXISTS FOR (n:<Type>) ON (n.<field>)`, made
  whenever the list is given, on a new type or one that exists, so a
  package's every install and update makes what is missing. Neo4j builds an
  index in the background; lookups read every node until it is online. An
  index is never dropped: a field taken off the list keeps its index, as a
  type keeps an attribute.
- **A LadybugDB file** keeps no index but a table's key (0.21.2: "HASH
  indexes are currently supported only on node primary keys"), so there the
  list is only recorded, and a lookup scans the type's column.
- **A lookup by key**: `getNodeByKey` (graph/get by `node_type` + `name`)
  matches on the type's label, whose `node_key` index finds the node. Until
  2026-12-12 it matched on `Data_Bank`, which has no `node_key` index, and
  read every node in the graph.
- Tests: `src/graph/find-by.test.ts`, on both engines.
