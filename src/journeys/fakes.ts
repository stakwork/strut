/**
 * The HOST's fakes for a journey (plans/app-journeys.md "How it runs" 2):
 * one script run in strut's UI page before its own (BrowserService
 * `hostApp`'s `init`), so the app under test meets the host it always meets
 * — strut's camera sheet, its wallet relay — with nothing real behind it:
 *
 * - CAMERA: `getUserMedia` answers with a canvas's stream. The canvas shows
 *   the photo the runner put there last (`__journeyCamera.show`), so the
 *   host's own shutter takes that photo. `deny` refuses as a person
 *   refusing the camera does.
 * - WALLET: a native wallet (Peel's handler), answering from the journey's
 *   `fakes.wallet` and keeping every call it got in `__journeyWallet.calls`.
 *   Only when the journey names one: a native wallet changes how the host
 *   behaves (it is Peel's web view then).
 * - LOCATION is fixed; HAPTICS (`navigator.vibrate`) do nothing.
 *
 * Nothing here knows any app.
 */
import type { Journey } from "./journey.js";

/** The page global the runner drives the camera through. */
export const CAMERA_GLOBAL = "__journeyCamera";
export const WALLET_GLOBAL = "__journeyWallet";
/** Where a journey is, when it names nowhere: Null Island's neighbour. */
export const DEFAULT_LOCATION = { latitude: 0.0001, longitude: 0.0001 };

/** The init script for a journey's fakes. */
export function hostFakesScript(fakes: Journey["fakes"] = {}): string {
  const config = {
    camera: fakes?.camera === "deny" ? "deny" : "photos",
    wallet: fakes?.wallet ?? null,
    location: fakes?.location ?? DEFAULT_LOCATION,
  };
  return `(${INSTALL_FAKES})(${JSON.stringify(config)}, ${JSON.stringify(CAMERA_GLOBAL)}, ${JSON.stringify(WALLET_GLOBAL)});`;
}

/** Runs IN THE PAGE, as written: plain JavaScript in a string, so no
 *  compiler's helpers (a `__name` wrapper) reach a page that has none. */
const INSTALL_FAKES = String.raw`function (config, cameraGlobal, walletGlobal) {
  const w = window;
  // ── Camera ──
  const canvas = document.createElement("canvas");
  canvas.width = 1200;
  canvas.height = 1600;
  let image = null;
  const draw = () => {
    const g = canvas.getContext("2d");
    if (!g) return;
    g.fillStyle = "#777";
    g.fillRect(0, 0, canvas.width, canvas.height);
    if (image) g.drawImage(image, 0, 0, canvas.width, canvas.height);
  };
  setInterval(draw, 50);
  const camera = { opened: 0, shown: 0 };
  w[cameraGlobal] = {
    state: camera,
    // Show this photo (a data URL) until the next. Resolves once drawn.
    async show(dataUrl) {
      const img = new Image();
      img.src = dataUrl;
      await img.decode();
      const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
      canvas.width = Math.max(2, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(2, Math.round(img.naturalHeight * scale));
      image = img;
      draw();
      camera.shown++;
    },
  };
  let media = navigator.mediaDevices;
  if (!media) {
    media = {};
    Object.defineProperty(navigator, "mediaDevices", { value: media, configurable: true });
  }
  media.getUserMedia = async () => {
    if (config.camera === "deny") throw new DOMException("Permission denied", "NotAllowedError");
    camera.opened++;
    draw();
    return canvas.captureStream(20);
  };
  // ── Location, haptics ──
  const position = () => ({ coords: Object.assign({ accuracy: 5, altitude: null, altitudeAccuracy: null, heading: null, speed: null }, config.location), timestamp: Date.now() });
  const geo = {
    getCurrentPosition: (ok) => setTimeout(() => ok(position()), 0),
    watchPosition: (ok) => (setTimeout(() => ok(position()), 0), 1),
    clearWatch: () => undefined,
  };
  Object.defineProperty(navigator, "geolocation", { value: geo, configurable: true });
  Object.defineProperty(navigator, "vibrate", { value: () => true, configurable: true });
  // ── Wallet: a native host's handler (kit/src/wallet/relay.ts nativeWalletOf) ──
  const wallet = config.wallet;
  if (!wallet) return;
  const calls = [];
  let balance = (wallet.balance ?? 100000) * 1000;
  const refuse = (code, message) => ({ error: { code: -32000, message, data: { code } } });
  const answer = (m) => {
    if (m.op === "capability") {
      return { result: { version: 1, methods: ["connect", "get_info", "get_balance", "pay_invoice", "get_budget"], notifications: [], wallet: "Journey wallet", connected: true } };
    }
    if (m.op !== "call") return refuse("NOT_IMPLEMENTED", "the journey's wallet does not do " + m.op);
    switch (m.method) {
      case "connect":
      case "get_info":
        return { result: { alias: "Journey wallet", network: "regtest", methods: ["get_balance", "pay_invoice"] } };
      case "get_balance":
        return { result: { balance } };
      case "get_budget":
        return { result: {} };
      case "pay_invoice": {
        if (wallet.refuse) return refuse("USER_REJECTED", "the journey's wallet refuses to pay");
        const amount = (m.params && m.params.amount) || 0;
        if (amount > balance) return refuse("INSUFFICIENT_BALANCE", "the journey's wallet has too little");
        balance -= amount;
        const now = Math.floor(Date.now() / 1000);
        return { result: { transaction_id: "journey-" + calls.length, state: "settled", payment_hash: "00".repeat(32), amount, fees_paid: 0, preimage: "11".repeat(32), created_at: now, settled_at: now } };
      }
      default:
        return refuse("NOT_IMPLEMENTED", "the journey's wallet does not do " + m.method);
    }
  };
  w[walletGlobal] = { calls };
  const webkit = w.webkit || (w.webkit = {});
  webkit.messageHandlers = webkit.messageHandlers || {};
  webkit.messageHandlers.strutWallet = {
    postMessage: (m) => {
      calls.push(m);
      return Promise.resolve(answer(m));
    },
  };
}`;
