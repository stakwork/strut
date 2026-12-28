#!/bin/sh
# The container-mode live suite (src/agent-launcher/runs.live.test.ts) as on a
# box: strut in a container of its own image, as root, its data in a volume,
# and the launcher in a second one, which alone starts sandboxes, over the
# socket the two share. The owner hand-off, the SSH agent's socket and the
# sandboxes' network run for real, which Docker Desktop can't show from a
# Mac. This checkout's src/ over the image's. docs/agent-launcher.md.
set -e
image="${STRUT_SANDBOX_IMAGE:-ghcr.io/stakwork/strut:stable}"
name="strut-test-$$"
label="strut.test=$name"
cleanup() {
  docker ps -aq --filter "label=$label" | xargs docker rm -f >/dev/null 2>&1 || true
  docker ps -aq --filter "network=$name" | xargs docker rm -f >/dev/null 2>&1 || true
  docker volume ls -q --filter "name=$name-" | xargs docker volume rm -f >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  [ -z "$made" ] || docker image rm -f "$made" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# An image from before it had nftables, which sets the sandboxes' network walls.
if ! docker run --rm --label "$label" --entrypoint test "$image" -x /usr/sbin/nft; then
  made="$name:nft"
  printf 'FROM %s\nRUN apt-get update && apt-get install -y --no-install-recommends nftables\n' "$image" | docker build -q -t "$made" - >/dev/null
  image="$made"
fi

docker volume create "$name-data" >/dev/null
docker volume create "$name-socket" >/dev/null
docker network create "$name" >/dev/null
socket=/run/strut-launcher/launcher.sock
data=/data/live/data

docker run -d --name "$name-launcher" --label "$label" --network none \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$name-data:/data" -v "$name-socket:/run/strut-launcher" \
  -v "$PWD/src:/usr/src/strut/src:ro" \
  -e STRUT_AGENT_LAUNCHER="$socket" -e STRUT_WORKSPACE="$data" \
  -e STRUT_SANDBOX_NETWORK="$name" -e STRUT_SANDBOX_STRUT_URL=http://strut:3000 \
  --entrypoint node "$image" --import tsx src/agent-launcher.ts >/dev/null

# strut's side: Docker's socket here is the test's own eyes, never strut's.
docker create --name "$name-strut" --label "$label" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$name-data:/data" -v "$name-socket:/run/strut-launcher" \
  -v "$PWD/src:/usr/src/strut/src:ro" \
  -e STRUT_TEST_DOCKER=1 -e STRUT_TEST_DOCKER_DATA="$data" -e STRUT_AGENT_LAUNCHER="$socket" \
  -e STRUT_TEST_DOCKER_LABEL="$name" -e STRUT_TEST_ONLY_STRUTS=in-struts-environment \
  --entrypoint node "$image" --import tsx --test --test-force-exit ${1:+--test-name-pattern="$1"} src/agent-launcher/runs.live.test.ts >/dev/null
docker network connect --alias strut "$name" "$name-strut"
docker start -a "$name-strut" || { status=$?; docker logs "$name-launcher"; exit $status; }
