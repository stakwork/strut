/**
 * The launcher container's program (plans/agent-containers.md §3): strut's
 * image run a second time, with Docker's socket, which strut's own container
 * never has. It makes the sandboxes strut asks for over a Unix socket in a
 * volume the two share. docs/agent-launcher.md "The launcher container".
 *
 *   node --import tsx build/agent-launcher.js
 */

import { containerSettings } from "./agent-launcher/container.js";
import { createLauncher } from "./agent-launcher/launcher.js";
import { serveLauncher } from "./agent-launcher/socket.js";
import { bootEnv } from "./env.js";

// Process 1 of its container gets no default for these.
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));

const { path, settings } = await containerSettings(bootEnv());
await serveLauncher(createLauncher(settings), path, settings.dataDir);
console.log(`[agent-launcher] listening on ${path}: image ${settings.image}, network ${settings.network}, strut at ${settings.strut!.host}:${settings.strut!.port}, data ${settings.dataVolume ? `volume ${settings.dataVolume.name}` : "folder"} ${settings.dataDir}`);
