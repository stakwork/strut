#!/bin/sh
# The container-mode live suite (src/agent-launcher/runs.live.test.ts) with
# strut in a container of its own image, as root, its data in a volume, as
# on a box: the owner hand-off and the SSH agent's socket run for real, which
# Docker Desktop can't show from a Mac. This checkout's src/ over the
# image's. docs/agent-launcher.md.
set -e
image="${STRUT_SANDBOX_IMAGE:-ghcr.io/stakwork/strut:stable}"
volume="strut-test-data-$$"
docker volume create "$volume" >/dev/null
trap 'docker volume rm -f "$volume" >/dev/null' EXIT
docker run --rm \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$volume:/data" \
  -v "$PWD/src:/usr/src/strut/src:ro" \
  -e STRUT_TEST_DOCKER=1 -e STRUT_TEST_DOCKER_DATA="$volume:/data" -e STRUT_AGENT_LAUNCHER=docker \
  --entrypoint node "$image" --import tsx --test src/agent-launcher/runs.live.test.ts
