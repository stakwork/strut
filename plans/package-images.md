# A package's own image

> **Status (2026-12-08): the strut half (§1, §2) built in stakwork/strut#1153; Stadeum's half (§3) and the package's block not started.**
>
> - **Written against:** strut `main` @29655180, stadeum `main` @6d36224.
> - **Builds on:** `plans/marketplace.md` §11 (an environment a package needs
>   is declared in `requires` and provided by the deployment, never shipped)
>   and stadeum's "Added images" (stakwork/stadeum#172, `docs/stack-spec.md`
>   "Added images"), which already runs an image an admin adds to a box.
> - **Decided** holds only what Evan ruled. Everything this plan chose
>   itself is under **Open**, each with the default it builds.

## Problem

Some packages need a container running beside strut. The first is
`conceptive/unblockable-browser`: its workflows drive a Browser MCP server in
`ghcr.io/conceptivehq/unblockable-browser`. Today an install can't say so.
Two things join the package to its container, and neither is declared:

- strut adopts the container **by name**. A package whose short name says
  "browser" gets the host of that name registered as `browser`, if it
  answers on port 8930 at `/mcp` (`adoptBrowserBeside`,
  `src/browser/mcp.ts`; docs/browser.md "A package brings its browser by
  name"). Nothing else can use this rule, and the port and path are fixed
  in strut's code.
- The admin starts the container **by hand**. On a Stadeum box that is now
  the Updates page's "Added images" form, where the admin retypes the image,
  the Chromium flag and a token that strut shares. Peel and cabal still run
  a `docker run` container that was started by hand on 12-02.

So the admin who installs the package must know, from outside the package,
that it needs an image, which one, and how to set it up.

## Decided

| # | Question | Ruled |
| --- | --- | --- |
| 1 | Every box, or per box | **Per box.** unblockable-browser must not ship on every Stadeum: "you can just add images if you need them" (Evan, 2026-12-05) |
| 2 | Where the ask comes from | **The package install.** Any image a package needs is offered when the package is installed. It is never started automatically: the admin who installs the package accepts it (Evan, 2026-12-08) |
| 3 | Who registers the image's MCP server | **strut** (Evan, 2026-12-08), not the host that runs the image (§2 step 3). strut is what calls it, and the same rule then works whoever started the container: Stadeum's ops, a compose file, a desktop. Stadeum's part stays the ask and the row ops runs |

## 1. The declaration

A package names its images in `requires`, beside the binaries, runtimes and
secrets the deployment provides (`src/packages/format.ts`):

```yaml
requires:
  images:
    - name: unblockable-browser          # its host name on strut's network
      image: ghcr.io/conceptivehq/unblockable-browser:0.3.0@sha256:42f4fbd8…
      chromium: true                     # Chromium's sandbox profile and 1 GB of shared memory
      keep: /opt/unblockable-browser/profiles
      cpus: 2                            # a suggestion: the admin changes it
      memoryGb: 2
      settings: [BROWSER_MCP_TOKEN]      # its environment, by name only
      mcp: { port: 8930, path: /mcp, token: BROWSER_MCP_TOKEN, as: browser }
```

- The fields are Stadeum's `AddedImage` fields (`ui/src/lib/ops/contract.ts`),
  and nothing more. A declaration can't ask for a published port, a host
  folder, the Docker socket, privileged mode or a network other than strut's.
  Whatever runs it gives it what the Updates page gives an image: the
  `browser` network only.
- `image` carries a digest, so what the admin accepts is exactly what runs.
  The tag before it is only for people to read.
- `settings` are names. The host makes each value (Stadeum makes 32 random
  bytes for a blank one) unless the admin types one. A package never ships a
  value.
- `mcp` is optional: the image serves MCP over HTTP at
  `http://<name>:<port><path>`, with the setting named by `token` as its
  bearer. `token` must be one of `settings`. `as` is the name strut
  registers the server under: the image's own `name` when left out. `as:
  browser` makes it the browser that runs' pages open on (`RunBrowser`); any
  other name becomes an ordinary registered server, whose tools an agent
  reaches as `mcp/<as>/<tool>` (docs/server.md `src/mcp-registry.ts`).
- Strict like the rest of the manifest, so an older strut refuses a package
  with `images` instead of installing it without one. A bundle may not carry
  `images`, as it may not carry any other `requires` key.

`requires.runtimes` (marketplace.md §11.1, where a command runs) stays as it
is. A runtime is a shell. An image is a service the package's steps or its
agent call.

## 2. What strut does

strut never starts a container. It holds no Docker socket, and it isn't
always on Docker.

1. **Reads and records** `requires.images` at every install door (git,
   `pk:`, `file:`, a bundle part, the boot list, Jamie's `package/install`).
2. **Says what is missing.** `GET /packages` lists each package's `images`
   (the declaration as written) and `missing.images`: the names that don't
   answer on strut's network. "Answers" means `mcp` lists tools with its
   token, or, with no `mcp`, the name resolves on strut's network (Docker's
   DNS names only a container that is there). The install's
   result and warnings name them too, so whoever installed the package (an
   admin, Jamie, a proposal) is told an image is needed.
3. **Registers the MCP server once it answers.** At install, at boot, and
   once a minute while any declared `mcp` is not registered, strut probes
   it. When it answers, strut writes `{ name: as, url, tokenSecret: token }`
   to the MCP registry. For `as: browser` the server must also list Browser
   MCP's tools (`answersAsBrowser`). A registration a person made under
   that name is left alone, as `adoptBrowserBeside` does today. This
   replaces "install it again once the container is there".
4. **Lets go on uninstall.** Uninstalling removes the registrations the
   package's images made (`releaseBrowserBeside`, made general).
5. **Retires the rule by name.** `browserBeside` / `adoptBrowserBeside`
   become the general code in 3 and 4. A package's own image is now found
   only by its declaration (Open 4).

No new route. Docs: `specs/API.md` (`GET /packages`, the install result),
docs/packages.md (format.ts, installed.ts), docs/browser.md (replacing "A
package brings its browser by name"), and a pointer from marketplace.md
§11's table row "A service over the network".

## 3. What Stadeum does

Stadeum is the host that can run an image, so the admin accepts it there.
ops doesn't change: it already runs the `AddedImage` rows.

1. **Packages page.** An installed package with a declared image, where no
   added image has that name, shows **Needs an image** beside its keys
   (where `KeysNeeded`, `packages/parts.tsx`, sits). It shows the name, the image, whether
   it runs Chromium, its CPUs and memory, and its settings by name. **Add**
   saves an `AddedImage` from the declaration (`saveImage`, `lib/ops/added.ts`),
   with the CPUs and memory editable and the settings left blank unless the
   admin types a value. The `mcp.token` setting is marked for strut, so
   strut gets the same value. The install's done view says "Needs an image"
   the way it says "Needs keys".
2. **A new version of the image.** When a package update declares another
   `image` for a name already added, the page shows **Update image**. The
   old one runs until the admin accepts.
3. **Whose image it is.** `AddedImage` gains `package String?`, the package
   that asked for it. The Updates page row says which. Uninstalling the
   package removes an image that came from it, unless another installed
   package declares the same name. Kept files stay, as `removeImage` keeps
   them.
4. **One name, one container.** If the name is already taken (another
   package's image, an image the admin added by hand, a service of the
   stack's), the page says so and offers no Add.

Members never see it: the Packages and Updates pages are admin-only
(`requireAdmin`). A package Jamie installs for a member waits there until an
admin adds its image, as its keys do.

## 4. Order of work

1. **strut** (one PR): §1 in `format.ts` with its tests; §2 in
   `installed.ts`, the install result and `src/browser/mcp.ts`, tests with a
   fake prober (an answering host gets registered by the sweep; a person's
   registration is kept; uninstall releases); the docs. Must be on `stable`
   before any package declares `images` (strict parse).
2. **stadeum** (one PR): §3, with tests in
   `ui/src/app/(app)/packages/actions.test.ts`, and the Prisma migration for
   `package`.
3. **The package:** the `requires.images` block in
   `stakwork/unblockable-browser`'s `packages/unblockable-browser/strut.yaml`
   (the fork peel and cabal install from), with the 0.3.0 digest.
4. **Peel and cabal:** remove the container started by hand
   (`/opt/unblockable-browser/README` on each says how), because the new one
   answers to the same name on the same network. Then update the package and
   press Add on the Packages page. Check: `GET /mcp-servers` shows `browser`
   → `http://unblockable-browser:8930/mcp` with `BROWSER_MCP_TOKEN`, and
   `POST /mcp-servers/browser/test` is ok.

Verified end to end on Docker Desktop with a local Stadeum stack: install
the package, see Needs an image, Add, strut registers `browser` within a
minute, `browser-capture` runs on it, uninstall removes both.

## Open

| # | Question | Default (what this plan builds) | Why |
| --- | --- | --- | --- |
| 1 | Must `image` carry a digest? | **Yes**: a declaration without `@sha256:` is `bad_package` | A tag can be pushed again, so the code that runs could change without anyone accepting it. A digest makes accepting mean something and needs no machinery. Added images typed by hand keep allowing a tag |
| 2 | A registered image that stops answering | **Stays registered**: calls fail and say so | Quietly falling back to strut's own Playwright browser would defeat an unblockable browser and change results without telling anyone |
| 3 | Uninstalling the package | **Removes the image it brought**, unless another installed package declares it | The admin accepted it for this package. Leaving it running costs CPU for nothing |
| 4 | Keep the by-name rule as a fallback | **No**: removed | Two ways to find one container is more to explain. Peel and cabal move in step 4 |
| 5 | The package changes | **Yes**: one `requires.images` block in our fork's `strut.yaml`; a PR to conceptivehq's repo is optional | This reverses the 12-02 rule that the package must not change. Matching by name can't work for an arbitrary image |
| 6 | Hosts other than Stadeum (the desktop, the lab) | **Nothing runs it**: they see `missing.images`, and the registration happens if they start the container themselves | strut holds no Docker socket (marketplace.md §11.1) |
| 7 | Suggested CPUs and memory in the declaration | **Allowed**, shown in the form, the admin changes them | The publisher knows what the image needs. Blank keeps Stadeum's default, half the box's |

## Not

- **Not a container per run or per job.** One long-running container per
  box, shared by every run, as the browser is today. A per-job container is
  marketplace.md §11.3's later plan.
- **Not a build.** A package ships no Dockerfile and no compose fragment. It
  names a published image.
- **Not a sandbox for the package's steps.** The image is isolated by the
  network it is on. The package's steps still run in strut, behind the
  secrets fence.
