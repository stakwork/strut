// ── The shots taken, in sight (components/CameraSheet.tsx) ────────────────
//
// With `review: false` the shutter hands each photo over at once and the page
// asks for the next: one tap a photo, the pages of a book. The sheet used to
// close at each answer and open again at the next ask, so a shot only
// blinked the viewfinder and went nowhere a person could see: a first-timer
// thought it had failed. Now the sheet stays up between such asks (the
// camera on, no blink), and each shot shrinks into a page-shaped card that
// flies to the bar's right-hand corner, where the last few lie in a pile.
//
// The shutter never waits for a photo to reach the page. A shot's JPEG is
// still being made when the next page is under the camera (seconds, on an
// Android phone), and the page asks for the next photo only once it has the
// last; the shutter used to stay grey through all of it. Now each shot waits
// in `handover` and goes to the page's next ask, oldest first.
//
// The pure parts, here so they are tested without Preact: when the sheet
// stays up, the shots on their way, the card's crop, and the flight's start.

/** A box on screen, as `getBoundingClientRect` gives it. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** How long the sheet waits, up and still, for the page's next ask after a
 *  photo it handed over at once. A page that asks again as each comes back
 *  (src/concepts/App.md) asks within milliseconds; one that does not gets
 *  the sheet closed, as before. */
export const CAMERA_KEEP_OPEN_MS = 1000;

/** The cards the pile shows: the newest on top, two behind it askew. */
export const PILE_MAX = 3;

/** A card's shape, width over height: a page held upright. */
export const CARD_ASPECT = 3 / 4;

/** A card's pixels: enough to stay sharp while it is still large. */
export const CARD_WIDTH = 300;
export const CARD_HEIGHT = 400;

/** Whether the sheet stays up after this answer: a photo the shutter handed
 *  over at once (`review: false`), or an undo-last signal (`{ undoLast: true }`),
 *  the next ask coming right after. Never after a cancel, an action's tap, a
 *  code read, or a reviewed photo. */
export function staysOpen(capture: { review: boolean }, answer: unknown): boolean {
  if (capture.review || typeof answer !== "object" || answer === null) return false;
  const a = answer as { data?: unknown; undoLast?: unknown };
  return typeof a.data === "string" || a.undoLast === true;
}

/** One card in the bottom-right pile: newest last, `fly` while landing. */
export interface PileCard {
  id: number;
  src: string;
  fly: { x: number; y: number; s: number } | null;
}

/** Pure state for tapping the pile to preview & optionally delete the single
 *  most recent shot (`pileReview: true`). */
export interface PilePreviewState {
  /** The card currently shown in the full-screen preview overlay, or null. */
  previewing: PileCard | null;
  /** True after a new shot lands on the pile; becomes false once that last shot
   *  is deleted so earlier shots in the pile cannot be deleted until another
   *  shot is taken. */
  canUndoLast: boolean;
}

export function initialPilePreview(): PilePreviewState {
  return { previewing: null, canUndoLast: false };
}

/** A new shot was added to the pile: the newest card can now be previewed/deleted. */
export function onPileShotAdded(state: PilePreviewState): PilePreviewState {
  return state.canUndoLast ? state : { ...state, canUndoLast: true };
}

/** Whether the bottom-right pile is tappable right now. */
export function canOpenPilePreview(enabled: boolean, pile: readonly PileCard[], state: PilePreviewState): boolean {
  return enabled && pile.length > 0 && state.canUndoLast && !state.previewing;
}

/** Tap the pile: open the full-screen preview of the single most recent shot. */
export function openPilePreview(pile: readonly PileCard[], state: PilePreviewState): PilePreviewState {
  if (!pile.length || !state.canUndoLast || state.previewing) return state;
  return { ...state, previewing: pile[pile.length - 1]! };
}

/** Tap Keep (or Escape / disable): close the preview, keeping `canUndoLast` intact. */
export function keepPilePreview(state: PilePreviewState): PilePreviewState {
  return state.previewing ? { ...state, previewing: null } : state;
}

/** Tap Delete: close the preview, pop the last card off the pile, and disallow
 *  deleting earlier shots until another shot is taken. */
export function deletePilePreview(pile: readonly PileCard[], state: PilePreviewState): { pile: PileCard[]; state: PilePreviewState; deleted: boolean } {
  if (!state.previewing || !state.canUndoLast || !pile.length) {
    return { pile: [...pile], state, deleted: false };
  }
  return {
    pile: pile.slice(0, -1),
    state: { previewing: null, canUndoLast: false },
    deleted: true,
  };
}

/** How many shots may be on their way to the page at once. Past it the
 *  shutter waits too: a phone slower than the person never holds more than
 *  a few full-size frames. */
export const CAMERA_SHOTS_AHEAD = 4;

/** What the sheet hands the page, one per ask, oldest first. */
export interface Handover<T> {
  /** Taken (or tapped): handed to the page's open ask, else to its next. */
  add(item: T): void;
  /** The page asked (again): the oldest waiting goes to it. */
  asked(): void;
  /** Answers the open ask some other way (a code read): false when it is
   *  answered already or something is waiting to go to it. */
  claim(): boolean;
  /** The ask is open and nothing waits for it. */
  readonly idle: boolean;
  /** Taken and not yet handed over, the one going now included. */
  readonly waiting: number;
}

/**
 * The shots on their way: `hand` gives the page one item (a photo once its
 * JPEG is made, an action) and the page's next ask, `asked`, opens the way
 * for the next. One that cannot be handed (`hand` threw) is dropped, told to
 * `failed`, and the next goes to the same ask. `changed` hears `waiting`.
 */
export function handover<T>(hand: (item: T) => Promise<void>, failed: (err: unknown) => void, changed: (waiting: number) => void = () => undefined): Handover<T> {
  const items: T[] = [];
  let answered = false;
  let going = 0;
  const count = () => items.length + going;
  const next = () => {
    if (answered || !items.length) return;
    answered = true;
    going = 1;
    const item = items.shift()!;
    Promise.resolve(item).then(hand).then(
      () => {
        going = 0;
        changed(count());
      },
      (err: unknown) => {
        going = 0;
        answered = false;
        failed(err);
        changed(count());
        next();
      },
    );
  };
  return {
    add(item) {
      items.push(item);
      changed(count());
      next();
    },
    asked() {
      answered = false;
      next();
    },
    claim() {
      if (answered || items.length) return false;
      answered = true;
      return true;
    },
    get idle() {
      return !answered && !items.length;
    },
    get waiting() {
      return count();
    },
  };
}

/** The part of a `width` × `height` shot a card shows: the middle, cut to
 *  the card's shape, as `object-fit: cover` would. */
export function cardCrop(width: number, height: number, aspect = CARD_ASPECT): { sx: number; sy: number; sw: number; sh: number } {
  if (width / height > aspect) {
    const sw = Math.round(height * aspect);
    return { sx: Math.round((width - sw) / 2), sy: 0, sw, sh: height };
  }
  const sh = Math.round(width / aspect);
  return { sx: 0, sy: Math.round((height - sh) / 2), sw: width, sh };
}

/**
 * Where a card's flight starts, as the transform that takes it from its
 * place in the pile (`slot`) to a large card in the middle of the
 * viewfinder (`view`): `translate(x, y) scale(s)` about the card's centre.
 * The card is laid out in the pile and animates from there to no transform
 * (components.css `camera-pile-fly`), so it lands where it lies.
 *
 * The large card is the page's shape at most 84% of the viewfinder's width
 * and 62% of its height, clear of the bars above and below.
 */
export function flyFrom(view: Box, slot: Box): { x: number; y: number; s: number } {
  if (!(slot.width > 0) || !(slot.height > 0) || !(view.width > 0) || !(view.height > 0)) return { x: 0, y: 0, s: 1 };
  const aspect = slot.width / slot.height;
  const height = Math.min(view.height * 0.62, (view.width * 0.84) / aspect);
  const s = height / slot.height;
  const x = view.left + view.width / 2 - (slot.left + slot.width / 2);
  const y = view.top + view.height / 2 - (slot.top + slot.height / 2);
  return { x: Math.round(x), y: Math.round(y), s: Math.round(s * 1000) / 1000 };
}
