// What a waiting run waits on, as links (plans/human-steps.md §9.1): the run
// overview's "Waiting on" line and a parked step's flyout turn `task:<id>`
// into the box's Workers app opened on that task (`?app=<it>&input=task%3D<id>`
// — strut/workers, or a package's app that took its place,
// src/apps/workers-app.ts), for a viewer the app is listed to — an admin;
// anyone else reads the text. Pure, so the root test run tests it.

import type { AppListEntry } from "./api";

/** The app a waiting run's task opens in: the listed app `GET /apps` marks
 *  as the box's Workers app (only an admin is listed it); undefined for
 *  anyone else. */
export function workersAppOf(apps: readonly Pick<AppListEntry, "name" | "workers" | "peer">[]): string | undefined {
  return apps.find((a) => a.workers && !a.peer)?.name;
}

export interface WaitingPart {
  text: string;
  /** The app and its input when the part opens one. */
  app?: { name: string; input: string };
}

export function waitingParts(on: readonly string[] | undefined, workersApp: string | undefined): WaitingPart[] {
  return (on ?? []).map((text) => {
    const m = /^task:(.+)$/.exec(text);
    return m && workersApp ? { text, app: { name: workersApp, input: new URLSearchParams({ task: m[1]! }).toString() } } : { text };
  });
}
