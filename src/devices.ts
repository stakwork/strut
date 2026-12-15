/**
 * PAIRED DEVICES: a device that is not a page — a robot — pairs with ONE
 * app the way a TV pairs (docs/security.md "Paired devices").
 *
 *   1. The device asks for a code (`POST /devices/pair`, open) and shows it
 *      on its own screen: `KQ7M-2PXD`, ten minutes.
 *   2. An admin types it into the app (`device/pair { code, name }`, the
 *      app's own page). That LINKS the account `device:<id>` to the actor
 *      `device:<id>` in people.db, named, the app as the one that vouched
 *      (`AccountLink.host`).
 *   3. The device's poll (`POST /devices/pair/token { poll }`, open) then
 *      answers its paired token (auth.ts `pairedToken`), once.
 *
 * The gate holds a paired token to its link on every request, so removing
 * the device (`device/remove`) ends it at once; its channel sockets close
 * with it. Past the gate it is a host's call (host `device`) on `POST /mcp`:
 * the steps the app's `hosts.device` lists, as the device's actor.
 *
 * A code waits in memory, so a code nobody asked for (a typo) is refused by
 * name; a restart forgets them, and the device asks for a new one.
 */
import { randomBytes } from "node:crypto";

import { DEVICE_HOST, pairPoll, pairedToken, readPairPoll, spendPairPoll } from "./auth.js";
import type { ChannelApp, Channels } from "./channels.js";
import type { Account, People } from "./people.js";

/** How long a code waits for an admin to type it. */
export const PAIR_CODE_MS = 10 * 60_000;
/** How often a device polls while its code waits (seconds). */
export const PAIR_POLL_SECONDS = 5;
/** The most codes that wait at once. */
const PENDING_MAX = 1000;
/** No I, O, 0 or 1: a code is read off a small screen and typed on a phone. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;

/** What a device gets when it asks to pair. */
export interface PairStart {
  /** What it shows, for an admin to type: `KQ7M-2PXD`. */
  code: string;
  /** What it polls with (`POST /devices/pair/token`). */
  poll: string;
  expiresAt: number;
  /** Seconds between polls. */
  interval: number;
}

/** What a poll answers: still waiting, nothing waits (ask again), or the
 *  device's token. */
export type PairAnswer =
  | { pending: true }
  | { gone: true }
  | { token: string; device: string; app: string; name?: string; exp: number };

/** A device paired with an app, as the app lists it. */
export interface PairedDevice {
  device: string;
  name?: string;
  at: number;
}

/** The `device/*` steps' door (`ctx.services.devices`), for the app the
 *  step runs in. */
export interface DevicesCapability {
  /** Pairs the device showing `code` with `app`, as `name`. */
  pair(app: string, code: string, name: string): Promise<PairedDevice>;
  /** The devices paired with `app`, the newest first. */
  list(app: string): Promise<PairedDevice[]>;
  /** Unpairs `device` from `app` and closes its sockets in the app's
   *  channels now. False when it was not the app's. */
  remove(app: ChannelApp, device: string): Promise<boolean>;
}

export interface Devices {
  /** A code for a device to show, or undefined when too many wait. */
  start(now?: number): PairStart | undefined;
  /** A device's poll: undefined for a handle strut cannot vouch for, or one
   *  already answered with a token. */
  poll(handle: unknown, now?: number): Promise<PairAnswer | undefined>;
  /** The steps' door; `channels` is asked when a device is removed. */
  capability(channels: () => Channels | undefined): DevicesCapability;
}

/** The account a paired device is. */
export const deviceAccount = (device: string): Account => ({ kind: DEVICE_HOST, key: device });
/** The actor a paired device acts as: its account, spelled out. */
export const deviceActor = (device: string): string => `${DEVICE_HOST}:${device}`;

/** `KQ7M2PXD` as typed — any case, spaces and dashes — or undefined. */
export function normalCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const code = raw.toUpperCase().replace(/[\s-]/g, "");
  return code.length === CODE_LENGTH && [...code].every((ch) => CODE_ALPHABET.includes(ch)) ? code : undefined;
}

const shown = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

function randomCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

export function createDevices(people: People): Devices {
  /** The codes that wait: code → the device id it pairs, and its end. */
  const pending = new Map<string, { device: string; exp: number }>();
  const sweep = (now: number) => {
    for (const [code, p] of pending) if (p.exp <= now) pending.delete(code);
  };
  const waitsFor = (device: string, now: number) => [...pending.values()].some((p) => p.device === device && p.exp > now);

  return {
    start(now = Date.now()) {
      sweep(now);
      if (pending.size >= PENDING_MAX) return undefined;
      let code = randomCode();
      while (pending.has(code)) code = randomCode();
      const device = randomBytes(8).toString("hex");
      const exp = now + PAIR_CODE_MS;
      pending.set(code, { device, exp });
      return { code: shown(code), poll: pairPoll(device, exp), expiresAt: exp, interval: PAIR_POLL_SECONDS };
    },
    async poll(handle, now = Date.now()) {
      const poll = readPairPoll(handle, now);
      if (!poll) return undefined;
      const link = await people.linkOf(deviceAccount(poll.device));
      if (link && link.actor === deviceActor(poll.device) && link.host) {
        if (!spendPairPoll(poll, now)) return undefined;
        const { token, exp } = pairedToken({ device: poll.device, app: link.host });
        return { token, device: poll.device, app: link.host, ...(link.name ? { name: link.name } : {}), exp };
      }
      sweep(now);
      return waitsFor(poll.device, now) ? { pending: true } : { gone: true };
    },
    capability(channels) {
      return Object.freeze({
        async pair(app: string, raw: string, name: string) {
          const code = normalCode(raw);
          const now = Date.now();
          sweep(now);
          const waiting = code ? pending.get(code) : undefined;
          if (!code || !waiting) {
            throw new Error(`no device is showing ${typeof raw === "string" && raw.trim() ? `"${raw.trim()}"` : "that code"} here: check the code on its screen (a code lasts ten minutes, then it shows a new one)`);
          }
          pending.delete(code);
          const link = await people.link(deviceAccount(waiting.device), deviceActor(waiting.device), { name, host: app });
          return { device: waiting.device, ...(link.name ? { name: link.name } : {}), at: link.at };
        },
        async list(app: string) {
          return (await people.accountsOn(DEVICE_HOST, app)).map((l) => ({ device: l.key, ...(l.name ? { name: l.name } : {}), at: l.at }));
        },
        async remove(app: ChannelApp, device: string) {
          const link = await people.linkOf(deviceAccount(device));
          if (!link || link.host !== app.name) return false;
          const removed = await people.unlink(deviceAccount(device), link.actor);
          channels()?.revokeDevice(app, device, "this device was removed from the app");
          return removed;
        },
      });
    },
  };
}
