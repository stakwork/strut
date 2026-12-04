import { randomUUID } from "node:crypto";
import type { ToolSet } from "ai";
import { isTurnToken, turnToken } from "./auth.js";

/**
 * strut's tools for ONE turn of an outside coding agent (acp/prompt:
 * Claude Code, Codex, goose, … over ACP; plans/agent-containers.md §8).
 *
 * The step builds the tools as the `agent` step does (src/agent-tools.ts),
 * with its own run's context, and opens a door for them here: a URL on this
 * server, `/mcp/turns/<id>`, and the turn's token (`turnToken`, auth.ts) to
 * send as `Authorization: Bearer`. The agent gets both in its `mcpServers`.
 * The route serves the tools over MCP (`toolsetServer`, src/ai/mcp.ts) while
 * the door is open; the step closes it when the turn ends, and from then on
 * the token opens nothing. The tools run in strut, as the run's person,
 * whoever presents the token: they were built with the run's own context.
 *
 * The URL is on the address this server listens on (`listen()`), loopback
 * when it listens on every interface: an agent started the local way runs on
 * the same machine. A strut a host mounts without `listen()` uses its public
 * URL; with neither, no door opens. An agent in a run's sandbox (container
 * mode) is handed the address a sandbox reaches strut at instead
 * (`sandboxBase`): loopback there is the sandbox itself.
 */

/** A turn's door, as the agent is handed it. */
export interface TurnDoor {
  url: string;
  /** What opens it: the turn's token, as a bearer. */
  headers: Record<string, string>;
  /** End the turn: the door and its token open nothing after. */
  close(): void;
}

/** `ctx.services.turnDoors`: open a door to `tools` for one turn, or
 *  undefined when this server has no address an agent can reach. */
export interface TurnDoorsCapability {
  /** `sandbox`: the agent runs in a run's sandbox, so the URL is on the
   *  address a sandbox reaches strut at. */
  open(o: { tools: ToolSet; instructions: string; sandbox?: boolean }): TurnDoor | undefined;
}

/** The path of a turn's door, its id the one capture. */
export const TURN_DOOR_PATH = /^\/mcp\/turns\/([^/]+)$/;

export function createTurnDoors(base: () => string | undefined, sandboxBase: () => string | undefined = () => undefined) {
  const open = new Map<string, { tools: ToolSet; instructions: string }>();
  return {
    capability: {
      open({ sandbox, ...o }) {
        const at = sandbox ? sandboxBase() : base();
        if (!at) return undefined;
        const id = randomUUID();
        open.set(id, o);
        return {
          url: `${at}/mcp/turns/${id}`,
          headers: { authorization: `Bearer ${turnToken(id)}` },
          close: () => void open.delete(id),
        };
      },
    } satisfies TurnDoorsCapability,
    /** The open door a request names by its path and opens with that turn's
     *  token; undefined for any other path, a turn that ended, or a token
     *  that is not this turn's. */
    doorOf(path: string, authorization: string | undefined): { tools: ToolSet; instructions: string } | undefined {
      const id = TURN_DOOR_PATH.exec(path)?.[1];
      const door = id ? open.get(id) : undefined;
      if (!id || !door) return undefined;
      const token = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? "")?.[1];
      return isTurnToken(id, token) ? door : undefined;
    },
  };
}

/** The base a sandbox reaches a server listening on `port` at, on this
 *  machine: Docker Desktop's name for the host (`STRUT_SANDBOX_STRUT_URL`
 *  says otherwise). */
export const sandboxListenBase = (port: number) => `http://host.docker.internal:${port}`;

/** The base a turn's door is reached at on a server listening on
 *  `hostname:port`: loopback for every interface. */
export function listenBase(hostname: string | undefined, port: number): string {
  const host = !hostname || hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname;
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
}
