# Baklava, copied

`stakwork-baklava-0.1.0.tgz` is the npm package `@stakwork/baklava`, from
[stakwork/baklava](https://github.com/stakwork/baklava) at commit
`3ac59c83972ae4f0034c443ba41ff28922cf3279` (its `ts/`, after `npm ci && npm pack`).

sha256 `ea034d07af150e2286dddb025eab7b869ce6995737230b49496cae7b73feceae`

It is a copy because that repo is private: the image build and CI could not
fetch it. **Never change it here:** change it there, then copy again. Once it is
public, a normal dependency replaces this folder.

`src/mothership.ts` uses it, to hold and extend delegations in that format.

It is a **dev dependency** on purpose, though the server needs it at run time
(the image installs dev dependencies too, as it does for `tsx`). As a normal or
optional one, a host that installs strut from git (stakgraph's mcp, with yarn 1)
fails to install: yarn looks for the `file:` path in the host's own folder. As a
dev one the host installs as before and has no Baklava: `GET /llm/mothership`
does not list it there, and a Baklava delegation is refused.
