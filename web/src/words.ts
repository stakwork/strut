// ── The words strut draws around a visitor's app (plans/i18n.md) ───────────
//
// The page's locale is the language the person picked (a page's picker asks
// with `strut/locale/set`; this browser keeps it), else the link's `lang=` (an
// invite's link, Peel's web view, a screenshot), else the browser's. strut
// hands it to every app it
// frames as the host context's `locale`, so an app and the sheets strut draws
// over it — sign in, the camera, the account widget, the Back bar — speak one
// language. Only those are here: the rest of strut's UI is an admin's, in
// English. English is the type, as in strut/views' words (kit/src/folds/words.ts).

import { type Lang } from "@strut/kit/folds";

export const LOCALE_STORAGE_KEY = "strut:locale";

function canonicalTag(tag?: string | null): string | undefined {
  const trimmed = (tag ?? "").trim().replace(/_/g, "-");
  if (!trimmed) return undefined;
  try {
    return Intl.getCanonicalLocales(trimmed)[0] ?? undefined;
  } catch {
    return undefined;
  }
}

interface LocaleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserStorage(): LocaleStorage | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

/** A page's locale: the language the person picked here (`setHostLocale`,
 *  kept in `localStorage["strut:locale"]`), else its link's `lang=`, else the
 *  browser's, else `"en-US"`. A link's `lang=` is never kept: Peel opens a
 *  worker's app by the link its invite gave, `lang=` and all, and a pick has
 *  to outlast it. */
export function pageLocale(href?: string, browser?: string, storage?: LocaleStorage): string {
  let picked: string | null | undefined;
  try {
    picked = storage?.getItem(LOCALE_STORAGE_KEY);
  } catch {
    // Storage unavailable.
  }
  let fromLink: string | null | undefined;
  try {
    fromLink = href ? new URL(href).searchParams.get("lang") : undefined;
  } catch {
    // Not a URL.
  }
  return canonicalTag(picked) ?? canonicalTag(fromLink) ?? (browser || "en-US");
}

let currentLocale = pageLocale(
  typeof location !== "undefined" ? location.href : undefined,
  typeof navigator !== "undefined" ? navigator.language : undefined,
  browserStorage(),
);
const localeListeners = new Set<() => void>();

/** The active host locale (reactive store). */
export function getHostLocale(): string {
  return currentLocale;
}

/** Update the active host locale, persist to `localStorage["strut:locale"]`,
 *  and notify all subscribers. Throws on an invalid BCP 47 tag. */
export function setHostLocale(locale: string, storage: LocaleStorage | undefined = browserStorage()): string {
  const canonical = canonicalTag(locale);
  if (!canonical) throw new Error(`locale: invalid BCP 47 tag "${locale}"`);
  try {
    storage?.setItem(LOCALE_STORAGE_KEY, canonical);
  } catch {
    // Storage unavailable.
  }
  if (canonical !== currentLocale) {
    currentLocale = canonical;
    for (const l of [...localeListeners]) l();
  }
  return currentLocale;
}

/** Subscribe to host locale changes; returns the unsubscribe callback. */
export function subscribeHostLocale(listener: () => void): () => void {
  localeListeners.add(listener);
  return () => {
    localeListeners.delete(listener);
  };
}

const en = {
  // The sign-in sheet.
  signIn: "Sign in",
  signInTo: (seller: string) => `Sign in to ${seller}`,
  continueHere: "Continue on this device",
  withNostr: "Sign in with Nostr",
  withLnurl: "Sign in with a Lightning wallet",
  withWallet: (name: string) => `Sign in with ${name}`,
  confirmIn: (name: string) => `Confirm in ${name}…`,
  signingIn: "Signing in…",
  scan: "Scan with a Lightning wallet that signs in (LNURL-auth).",
  qrLabel: "LNURL-auth QR code",
  waitingForWallet: "Waiting for the wallet",
  knownByKey: "You are known here by a key only you hold. Nothing else about you is shared.",
  codeExpired: "The code expired before a wallet signed it.",
  close: "Close",
  yourWallet: "your wallet",
  declinedIn: (name: string) => `You declined in ${name}.`,
  didNotSignIn: (name: string, why: string) => `${name} did not sign you in (${why}).`,
  pressToConfirm: (name: string) => ` Press Sign in with ${name} to confirm there.`,
  // No method this browser can do.
  noSignInHere: "This browser can't sign in here.",
  signInInPeel: "Sign-in here is with the Peel app.",
  openInPeel: "Open in Peel",

  // The withdraw sheet (a sign-in with this browser's own key).
  withdrawTitle: "Withdraw",
  withdrawUpTo: (sats: string) => `Up to ${sats}`,
  withdrawTo: "Lightning address or invoice",
  withdrawToExample: "name@wallet.com",
  withdrawFee: (sats: string) => `Fee up to ${sats}`,
  withdrawing: "Withdrawing…",
  withdrawOver: (sats: string) => `The most you can withdraw now is ${sats}.`,
  withdrawUnder: (sats: string) => `The least you can withdraw is ${sats}.`,
  invoiceNoAmount: "This invoice has no amount. Make one with an amount.",
  invoiceExpired: "This invoice has expired. Make a new one.",
  notAnAddress: "Not a Lightning address or an invoice.",
  browserAccount: "Your account is kept in this browser.",

  // The camera.
  asksForPhoto: "asks for a photo",
  thePhoto: "The photo",
  cancel: "Cancel",
  camera: "Camera",
  noCamera: "This browser offers no camera here.",
  retake: "Retake",
  usePhoto: "Use photo",
  takePhoto: "Take photo",
  asksForCode: "asks you to scan a code",
  scanHint: (what: "barcode" | "qr" | "any"): string => (what === "barcode" ? "Point at the barcode" : what === "qr" ? "Point at the QR code" : "Point at a barcode or QR code"),
  scanFound: "Found",
  autoShutter: "Auto-shutter",
  autoOff: "Off",
  autoPaused: "Paused",
  pauseAutoShutter: "Pause auto-shutter",
  resumeAutoShutter: "Resume auto-shutter",
  previewLastPhoto: "Preview last photo",
  lastPhotoPreview: "Last photo preview",
  keepPhoto: "Keep",
  deletePhoto: "Delete",

  // The account widget.
  account: "Account",
  openAccount: "Open account",
  accountSignedIn: "Account: signed in",
  signedIn: "Signed in",
  signOut: "Sign out",
  notSignedIn: "Not signed in",
  credit: "Credit",
  noCredit: "No credit",
  held: "Held",
  withdrawable: "Withdrawable",
  withdraw: (sats: string) => `Withdraw ${sats}`,
  withdrawHint: (wallet?: string) => `Withdraws to your ${wallet || "Peel"} balance.`,
  withdrawFailed: "The withdrawal failed.",
  withdrawPending: (wallet?: string) => `On its way to your ${wallet || "Peel"} balance.`,
  withdrawn: (wallet?: string) => `Sent to your ${wallet || "Peel"} balance.`,
  // The same, to a Lightning wallet of their own.
  withdrawLightningHint: "To any Lightning wallet.",
  withdrawPendingLightning: "On its way.",
  withdrawnLightning: "Sent.",
  // Why there is no Withdraw (account-widget.ts workerOf).
  onTheWay: (sats: string, wallet?: string) =>
    `${sats} on the way to your ${wallet || "Peel"} balance. You can withdraw again once it arrives.`,
  onTheWayLightning: (sats: string) => `${sats} on the way. You can withdraw again once it arrives.`,
  noAddress: "Sign in with Peel to withdraw: your sign-in gave no Sphinx address to pay.",
  payoutsOff: "Withdrawals are off on this server for now.",
  cannotPay: "This server can't pay out right now.",
  noPayouts: "This server doesn't pay out earnings.",
  dayLimit: "You've reached today's withdrawal limit. Try again tomorrow.",
  belowMin: (total: string) => `You can withdraw once you have ${total}.`,
  paused: "Withdrawals are paused on this server until tomorrow.",
  collapse: "Collapse to a dot",

  // First-visit link-safety card & Account panel recovery (web visitors only).
  linkSafetyInviteTitle: "Keep your link safe",
  linkSafetyInviteKeepTitle: "Save your link",
  linkSafetyInviteKeepBody: "Reopen the link or QR we sent you anytime on any phone to return to your work and balance.",
  linkSafetyInvitePrivateTitle: "Don't share it",
  linkSafetyInvitePrivateBody: "Anyone with the link can open your account and withdraw your balance.",
  linkSafetyBrowserTitle: "Saved on this browser only",
  linkSafetyBrowserKeepTitle: "Stays here",
  linkSafetyBrowserKeepBody: "Your work and balance stay in this browser on this phone.",
  linkSafetyBrowserWarnTitle: "Don't clear browser data",
  linkSafetyBrowserWarnBody: "Clearing browser data or switching devices loses access before you withdraw.",
  linkSafetyGotIt: "Got it",
  accountLinkTitle: "Your account link",
  accountLinkBody: "Keep your link private — anyone with it can access your balance.",
  browserOnlyTitle: "Browser-only account",
  browserOnlyBody: "Saved only in this browser. Clearing browser data loses access.",
  copyLink: "Copy link",
  copied: "Copied",
  showQr: "Show QR",
  hideQr: "Hide QR",
  accountLinkQrLabel: "Account link QR code",
  accountLinkQrCaption: "Screenshot to save · Never share",

  // An app alone.
  back: "Back",
  thisServer: "this server",
  notPublic: (app: string, server: string) => `"${app}" is not in ${server}'s public view`,
  loadingApp: "Loading the app…",
  couldNotLoad: (why: string) => `The app could not be loaded: ${why}`,
  noApp: (app: string) => `No app "${app}"`,
  loadingApps: "Loading apps…",
};

export type HostWords = typeof en;

const es: HostWords = {
  signIn: "Iniciar sesión",
  signInTo: (seller) => `Iniciar sesión en ${seller}`,
  continueHere: "Continuar en este dispositivo",
  withNostr: "Iniciar sesión con Nostr",
  withLnurl: "Iniciar sesión con una billetera Lightning",
  withWallet: (name) => `Iniciar sesión con ${name}`,
  confirmIn: (name) => `Confirma en ${name}…`,
  signingIn: "Iniciando sesión…",
  scan: "Escanea con una billetera Lightning que inicie sesión (LNURL-auth).",
  qrLabel: "Código QR de LNURL-auth",
  waitingForWallet: "Esperando a la billetera",
  knownByKey: "Aquí te reconocen por una llave que solo tú tienes. No se comparte nada más sobre ti.",
  codeExpired: "El código venció antes de que una billetera lo firmara.",
  close: "Cerrar",
  yourWallet: "tu billetera",
  declinedIn: (name) => `Lo rechazaste en ${name}.`,
  didNotSignIn: (name, why) => `${name} no inició tu sesión (${why}).`,
  pressToConfirm: (name) => ` Toca Iniciar sesión con ${name} para confirmarlo allí.`,
  noSignInHere: "Este navegador no puede iniciar sesión aquí.",
  signInInPeel: "Aquí se inicia sesión con la app Peel.",
  openInPeel: "Abrir en Peel",

  withdrawTitle: "Retirar",
  withdrawUpTo: (sats) => `Hasta ${sats}`,
  withdrawTo: "Dirección Lightning o factura",
  withdrawToExample: "nombre@billetera.com",
  withdrawFee: (sats) => `Comisión de hasta ${sats}`,
  withdrawing: "Retirando…",
  withdrawOver: (sats) => `Lo máximo que puedes retirar ahora es ${sats}.`,
  withdrawUnder: (sats) => `Lo mínimo que puedes retirar es ${sats}.`,
  invoiceNoAmount: "Esta factura no tiene monto. Crea una con monto.",
  invoiceExpired: "Esta factura venció. Crea una nueva.",
  notAnAddress: "No es una dirección Lightning ni una factura.",
  browserAccount: "Tu cuenta se guarda en este navegador.",

  asksForPhoto: "pide una foto",
  thePhoto: "La foto",
  cancel: "Cancelar",
  camera: "Cámara",
  noCamera: "Este navegador no ofrece una cámara aquí.",
  retake: "Repetir",
  usePhoto: "Usar foto",
  takePhoto: "Tomar foto",
  asksForCode: "pide escanear un código",
  scanHint: (what) => (what === "barcode" ? "Apunta al código de barras" : what === "qr" ? "Apunta al código QR" : "Apunta a un código de barras o QR"),
  scanFound: "Encontrado",
  autoShutter: "Disparo automático",
  autoOff: "No",
  autoPaused: "En pausa",
  pauseAutoShutter: "Pausar disparo automático",
  resumeAutoShutter: "Reanudar disparo automático",
  previewLastPhoto: "Ver última foto",
  lastPhotoPreview: "Vista previa de la última foto",
  keepPhoto: "Conservar",
  deletePhoto: "Eliminar",

  account: "Cuenta",
  openAccount: "Abrir cuenta",
  accountSignedIn: "Cuenta: sesión iniciada",
  signedIn: "Sesión iniciada",
  signOut: "Cerrar sesión",
  notSignedIn: "Sin sesión",
  credit: "Crédito",
  noCredit: "Sin crédito",
  held: "Retenido",
  withdrawable: "Para retirar",
  withdraw: (sats) => `Retirar ${sats}`,
  withdrawHint: (wallet) => `Se retira a tu saldo de ${wallet || "Peel"}.`,
  withdrawFailed: "El retiro falló.",
  withdrawPending: (wallet) => `Va en camino a tu saldo de ${wallet || "Peel"}.`,
  withdrawn: (wallet) => `Enviado a tu saldo de ${wallet || "Peel"}.`,
  withdrawLightningHint: "A cualquier billetera Lightning.",
  withdrawPendingLightning: "Va en camino.",
  withdrawnLightning: "Enviado.",
  onTheWay: (sats, wallet) =>
    `Tu retiro de ${sats} va en camino a tu saldo de ${wallet || "Peel"}. Podrás retirar de nuevo cuando llegue.`,
  onTheWayLightning: (sats) => `Tu retiro de ${sats} va en camino. Podrás retirar de nuevo cuando llegue.`,
  noAddress: "Inicia sesión con Peel para retirar: tu sesión no dio una dirección de Sphinx a la que pagar.",
  payoutsOff: "Los retiros están desactivados en este servidor por ahora.",
  cannotPay: "Este servidor no puede pagar en este momento.",
  noPayouts: "Este servidor no paga ganancias.",
  dayLimit: "Llegaste al límite de retiros de hoy. Intenta de nuevo mañana.",
  belowMin: (total) => `Podrás retirar cuando tengas ${total}.`,
  paused: "Los retiros están en pausa en este servidor hasta mañana.",
  collapse: "Reducir a un punto",

  linkSafetyInviteTitle: "Mantén tu enlace seguro",
  linkSafetyInviteKeepTitle: "Guarda este enlace",
  linkSafetyInviteKeepBody: "Abre el enlace o QR que te enviamos cuando quieras, desde cualquier teléfono, para volver a tu trabajo y saldo.",
  linkSafetyInvitePrivateTitle: "No lo compartas",
  linkSafetyInvitePrivateBody: "Cualquier persona con el enlace puede entrar a tu cuenta y retirar tu saldo.",
  linkSafetyBrowserTitle: "Guardado solo en este navegador",
  linkSafetyBrowserKeepTitle: "Se queda aquí",
  linkSafetyBrowserKeepBody: "Tu trabajo y saldo se guardan solo en este navegador de este teléfono.",
  linkSafetyBrowserWarnTitle: "No borres los datos",
  linkSafetyBrowserWarnBody: "Borrar los datos del navegador o cambiar de teléfono hace perder el acceso antes de retirar.",
  linkSafetyGotIt: "Entendido",
  accountLinkTitle: "El enlace de tu cuenta",
  accountLinkBody: "Mantenlo en privado: cualquiera con este enlace puede acceder a tu saldo.",
  browserOnlyTitle: "Cuenta solo en este navegador",
  browserOnlyBody: "Guardada solo aquí. Borrar los datos del navegador hace perder el acceso.",
  copyLink: "Copiar enlace",
  copied: "Copiado",
  showQr: "Ver QR",
  hideQr: "Ocultar QR",
  accountLinkQrLabel: "Código QR del enlace de tu cuenta",
  accountLinkQrCaption: "Toma captura para guardarlo · No lo compartas",

  back: "Atrás",
  thisServer: "este servidor",
  notPublic: (app, server) => `"${app}" no está en la vista pública de ${server}`,
  loadingApp: "Cargando la app…",
  couldNotLoad: (why) => `No se pudo cargar la app: ${why}`,
  noApp: (app) => `No hay una app "${app}"`,
  loadingApps: "Cargando apps…",
};

const zhHans: HostWords = {
  signIn: "登录",
  signInTo: (seller) => `登录 ${seller}`,
  continueHere: "在此设备上继续",
  withNostr: "使用 Nostr 登录",
  withLnurl: "使用闪电钱包登录",
  withWallet: (name) => `使用 ${name} 登录`,
  confirmIn: (name) => `请在 ${name} 中确认…`,
  signingIn: "正在登录…",
  scan: "使用支持登录（LNURL-auth）的闪电钱包扫码。",
  qrLabel: "LNURL-auth 二维码",
  waitingForWallet: "正在等待钱包响应",
  knownByKey: "此处仅通过你独有的密钥识别你的身份，不会分享你的其他任何信息。",
  codeExpired: "二维码在钱包签名之前已过期。",
  close: "关闭",
  yourWallet: "你的钱包",
  declinedIn: (name) => `你已在 ${name} 中拒绝。`,
  didNotSignIn: (name, why) => `${name} 未能为你登录（${why}）。`,
  pressToConfirm: (name) => ` 点击“使用 ${name} 登录”以在其中确认。`,
  noSignInHere: "此浏览器无法在此登录。",
  signInInPeel: "此处需要使用 Peel 应用登录。",
  openInPeel: "在 Peel 中打开",

  withdrawTitle: "提现",
  withdrawUpTo: (sats) => `最多 ${sats}`,
  withdrawTo: "闪电地址或账单",
  withdrawToExample: "name@wallet.com",
  withdrawFee: (sats) => `手续费最高 ${sats}`,
  withdrawing: "正在提现…",
  withdrawOver: (sats) => `当前最多可提现 ${sats}。`,
  withdrawUnder: (sats) => `最低提现金额为 ${sats}。`,
  invoiceNoAmount: "此账单未指定金额，请创建一个含金额的账单。",
  invoiceExpired: "此账单已过期，请重新创建。",
  notAnAddress: "不是有效的闪电地址或账单。",
  browserAccount: "你的账号保存在此浏览器中。",

  asksForPhoto: "请求拍摄一张照片",
  thePhoto: "照片",
  cancel: "取消",
  camera: "相机",
  noCamera: "此浏览器在此处未提供相机。",
  retake: "重拍",
  usePhoto: "使用照片",
  takePhoto: "拍照",
  asksForCode: "请求扫描条码或二维码",
  scanHint: (what) => (what === "barcode" ? "请对准条形码" : what === "qr" ? "请对准二维码" : "请对准条形码或二维码"),
  scanFound: "已识别",
  autoShutter: "自动连拍",
  autoOff: "关",
  autoPaused: "已暂停",
  pauseAutoShutter: "暂停自动连拍",
  resumeAutoShutter: "继续自动连拍",
  previewLastPhoto: "预览上一张照片",
  lastPhotoPreview: "上一张照片预览",
  keepPhoto: "保留",
  deletePhoto: "删除",

  account: "账号",
  openAccount: "打开账号",
  accountSignedIn: "账号：已登录",
  signedIn: "已登录",
  signOut: "退出登录",
  notSignedIn: "未登录",
  credit: "额度",
  noCredit: "无额度",
  held: "审核中",
  withdrawable: "可提现",
  withdraw: (sats) => `提现 ${sats}`,
  withdrawHint: (wallet) => `将提现到你的 ${wallet || "Peel"} 余额。`,
  withdrawFailed: "提现失败。",
  withdrawPending: (wallet) => `正在转入你的 ${wallet || "Peel"} 余额。`,
  withdrawn: (wallet) => `已转入你的 ${wallet || "Peel"} 余额。`,
  withdrawLightningHint: "提现到任意闪电钱包。",
  withdrawPendingLightning: "正在转出。",
  withdrawnLightning: "已转出。",
  onTheWay: (sats, wallet) => `${sats} 正在转入你的 ${wallet || "Peel"} 余额，到账后可再次提现。`,
  onTheWayLightning: (sats) => `${sats} 正在转出，到账后可再次提现。`,
  noAddress: "请使用 Peel 登录以提现：当前登录未提供可收款的 Sphinx 地址。",
  payoutsOff: "此服务器暂未开启提现功能。",
  cannotPay: "此服务器目前无法打款。",
  noPayouts: "此服务器不提供收益提现。",
  dayLimit: "已达到今日提现上限，请明天再试。",
  belowMin: (total) => `累计达到 ${total} 后即可提现。`,
  paused: "此服务器的提现已暂停至明天。",
  collapse: "收起为圆点",

  linkSafetyInviteTitle: "请妥善保管你的链接",
  linkSafetyInviteKeepTitle: "保存你的链接",
  linkSafetyInviteKeepBody: "随时在任意手机上重新打开我们发给你的链接或二维码，即可回到你的工作和余额。",
  linkSafetyInvitePrivateTitle: "请勿分享",
  linkSafetyInvitePrivateBody: "任何拥有此链接的人都可以打开你的账号并提现你的余额。",
  linkSafetyBrowserTitle: "仅保存在此浏览器中",
  linkSafetyBrowserKeepTitle: "保留在此处",
  linkSafetyBrowserKeepBody: "你的工作和余额都保存在此设备的当前浏览器中。",
  linkSafetyBrowserWarnTitle: "请勿清除浏览器数据",
  linkSafetyBrowserWarnBody: "在提现前清除浏览器数据或更换设备将导致无法访问。",
  linkSafetyGotIt: "知道了",
  accountLinkTitle: "你的账号链接",
  accountLinkBody: "请妥善保密你的链接——任何拥有它的人都可以访问你的余额。",
  browserOnlyTitle: "仅限此浏览器的账号",
  browserOnlyBody: "仅保存在此浏览器中。清除浏览器数据将导致无法访问。",
  copyLink: "复制链接",
  copied: "已复制",
  showQr: "显示二维码",
  hideQr: "隐藏二维码",
  accountLinkQrLabel: "账号链接二维码",
  accountLinkQrCaption: "截图保存 · 切勿分享",

  back: "返回",
  thisServer: "此服务器",
  notPublic: (app, server) => `“${app}”不在 ${server} 的公开视图中`,
  loadingApp: "正在加载应用…",
  couldNotLoad: (why) => `无法加载应用：${why}`,
  noApp: (app) => `未找到应用“${app}”`,
  loadingApps: "正在加载应用列表…",
};

const zhHant: HostWords = {
  signIn: "登入",
  signInTo: (seller) => `登入 ${seller}`,
  continueHere: "在此裝置上繼續",
  withNostr: "使用 Nostr 登入",
  withLnurl: "使用閃電錢包登入",
  withWallet: (name) => `使用 ${name} 登入`,
  confirmIn: (name) => `請在 ${name} 中確認…`,
  signingIn: "正在登入…",
  scan: "使用支援登入（LNURL-auth）的閃電錢包掃碼。",
  qrLabel: "LNURL-auth QR 碼",
  waitingForWallet: "正在等待錢包回應",
  knownByKey: "此處僅透過你獨有的金鑰識別你的身分，不會分享你的其他任何資訊。",
  codeExpired: "QR 碼在錢包簽署之前已過期。",
  close: "關閉",
  yourWallet: "你的錢包",
  declinedIn: (name) => `你已在 ${name} 中拒絕。`,
  didNotSignIn: (name, why) => `${name} 未能為你登入（${why}）。`,
  pressToConfirm: (name) => ` 點擊「使用 ${name} 登入」以在其中確認。`,
  noSignInHere: "此瀏覽器無法在此登入。",
  signInInPeel: "此處需要使用 Peel 應用程式登入。",
  openInPeel: "在 Peel 中開啟",

  withdrawTitle: "提領",
  withdrawUpTo: (sats) => `最多 ${sats}`,
  withdrawTo: "閃電地址或發票",
  withdrawToExample: "name@wallet.com",
  withdrawFee: (sats) => `手續費最高 ${sats}`,
  withdrawing: "正在提領…",
  withdrawOver: (sats) => `目前最多可提領 ${sats}。`,
  withdrawUnder: (sats) => `最低提領金額為 ${sats}。`,
  invoiceNoAmount: "此發票未指定金額，請建立一個含金額的發票。",
  invoiceExpired: "此發票已過期，請重新建立。",
  notAnAddress: "不是有效的閃電地址或發票。",
  browserAccount: "你的帳號保存在此瀏覽器中。",

  asksForPhoto: "請求拍攝一張照片",
  thePhoto: "照片",
  cancel: "取消",
  camera: "相機",
  noCamera: "此瀏覽器在此處未提供相機。",
  retake: "重拍",
  usePhoto: "使用照片",
  takePhoto: "拍照",
  asksForCode: "請求掃描條碼或 QR 碼",
  scanHint: (what) => (what === "barcode" ? "請對準條碼" : what === "qr" ? "請對準 QR 碼" : "請對準條碼或 QR 碼"),
  scanFound: "已識別",
  autoShutter: "自動連拍",
  autoOff: "關",
  autoPaused: "已暫停",
  pauseAutoShutter: "暫停自動連拍",
  resumeAutoShutter: "繼續自動連拍",
  previewLastPhoto: "預覽上一張照片",
  lastPhotoPreview: "上一張照片預覽",
  keepPhoto: "保留",
  deletePhoto: "刪除",

  account: "帳號",
  openAccount: "開啟帳號",
  accountSignedIn: "帳號：已登入",
  signedIn: "已登入",
  signOut: "登出",
  notSignedIn: "未登入",
  credit: "額度",
  noCredit: "無額度",
  held: "審核中",
  withdrawable: "可提領",
  withdraw: (sats) => `提領 ${sats}`,
  withdrawHint: (wallet) => `將提領到你的 ${wallet || "Peel"} 餘額。`,
  withdrawFailed: "提領失敗。",
  withdrawPending: (wallet) => `正在轉入你的 ${wallet || "Peel"} 餘額。`,
  withdrawn: (wallet) => `已轉入你的 ${wallet || "Peel"} 餘額。`,
  withdrawLightningHint: "提領到任意閃電錢包。",
  withdrawPendingLightning: "正在轉出。",
  withdrawnLightning: "已轉出。",
  onTheWay: (sats, wallet) => `${sats} 正在轉入你的 ${wallet || "Peel"} 餘額，到帳後可再次提領。`,
  onTheWayLightning: (sats) => `${sats} 正在轉出，到帳後可再次提領。`,
  noAddress: "請使用 Peel 登入以提領：目前登入未提供可收款的 Sphinx 地址。",
  payoutsOff: "此伺服器暫未開啟提領功能。",
  cannotPay: "此伺服器目前無法付款。",
  noPayouts: "此伺服器不提供收益提領。",
  dayLimit: "已達到今日提領上限，請明天再試。",
  belowMin: (total) => `累計達到 ${total} 後即可提領。`,
  paused: "此伺服器的提領已暫停至明天。",
  collapse: "收合為圓點",

  linkSafetyInviteTitle: "請妥善保管你的連結",
  linkSafetyInviteKeepTitle: "儲存你的連結",
  linkSafetyInviteKeepBody: "隨時在任意手機上重新開啟我們傳給你的連結或 QR 碼，即可回到你的工作和餘額。",
  linkSafetyInvitePrivateTitle: "請勿分享",
  linkSafetyInvitePrivateBody: "任何擁有此連結的人都可以開啟你的帳號並提領你的餘額。",
  linkSafetyBrowserTitle: "僅儲存在此瀏覽器中",
  linkSafetyBrowserKeepTitle: "保留在此處",
  linkSafetyBrowserKeepBody: "你的工作和餘額都儲存在此裝置的目前瀏覽器中。",
  linkSafetyBrowserWarnTitle: "請勿清除瀏覽器資料",
  linkSafetyBrowserWarnBody: "在提領前清除瀏覽器資料或更換裝置將導致無法存取。",
  linkSafetyGotIt: "知道了",
  accountLinkTitle: "你的帳號連結",
  accountLinkBody: "請妥善保密你的連結——任何擁有它的人都可以存取你的餘額。",
  browserOnlyTitle: "僅限此瀏覽器的帳號",
  browserOnlyBody: "僅儲存在此瀏覽器中。清除瀏覽器資料將導致無法存取。",
  copyLink: "複製連結",
  copied: "已複製",
  showQr: "顯示 QR 碼",
  hideQr: "隱藏 QR 碼",
  accountLinkQrLabel: "帳號連結 QR 碼",
  accountLinkQrCaption: "截圖保存 · 切勿分享",

  back: "返回",
  thisServer: "此伺服器",
  notPublic: (app, server) => `「${app}」不在 ${server} 的公開檢視中`,
  loadingApp: "正在載入應用程式…",
  couldNotLoad: (why) => `無法載入應用程式：${why}`,
  noApp: (app) => `找不到應用程式「${app}」`,
  loadingApps: "正在載入應用程式清單…",
};

const de: HostWords = {
  signIn: "Anmelden",
  signInTo: (seller) => `Bei ${seller} anmelden`,
  continueHere: "Auf diesem Gerät fortfahren",
  withNostr: "Mit Nostr anmelden",
  withLnurl: "Mit einer Lightning-Wallet anmelden",
  withWallet: (name) => `Mit ${name} anmelden`,
  confirmIn: (name) => `In ${name} bestätigen…`,
  signingIn: "Wird angemeldet…",
  scan: "Mit einer Lightning-Wallet scannen, die Anmeldung unterstützt (LNURL-auth).",
  qrLabel: "LNURL-auth-QR-Code",
  waitingForWallet: "Warte auf Wallet",
  knownByKey: "Du wirst hier nur über einen Schlüssel erkannt, den nur du besitzt. Sonst wird nichts über dich geteilt.",
  codeExpired: "Der Code ist abgelaufen, bevor eine Wallet ihn signiert hat.",
  close: "Schließen",
  yourWallet: "deine Wallet",
  declinedIn: (name) => `Du hast in ${name} abgelehnt.`,
  didNotSignIn: (name, why) => `${name} hat dich nicht angemeldet (${why}).`,
  pressToConfirm: (name) => ` Tippe auf „Mit ${name} anmelden“, um dort zu bestätigen.`,
  noSignInHere: "Dieser Browser kann sich hier nicht anmelden.",
  signInInPeel: "Die Anmeldung hier erfolgt über die Peel-App.",
  openInPeel: "In Peel öffnen",

  withdrawTitle: "Auszahlen",
  withdrawUpTo: (sats) => `Bis zu ${sats}`,
  withdrawTo: "Lightning-Adresse oder Rechnung",
  withdrawToExample: "name@wallet.com",
  withdrawFee: (sats) => `Gebühr bis zu ${sats}`,
  withdrawing: "Wird ausgezahlt…",
  withdrawOver: (sats) => `Du kannst jetzt höchstens ${sats} auszahlen.`,
  withdrawUnder: (sats) => `Der Mindestbetrag für eine Auszahlung ist ${sats}.`,
  invoiceNoAmount: "Diese Rechnung enthält keinen Betrag. Erstelle eine mit Betrag.",
  invoiceExpired: "Diese Rechnung ist abgelaufen. Erstelle eine neue.",
  notAnAddress: "Keine gültige Lightning-Adresse oder Rechnung.",
  browserAccount: "Dein Konto wird in diesem Browser gespeichert.",

  asksForPhoto: "fordert ein Foto an",
  thePhoto: "Das Foto",
  cancel: "Abbrechen",
  camera: "Kamera",
  noCamera: "Dieser Browser bietet hier keine Kamera an.",
  retake: "Neu aufnehmen",
  usePhoto: "Foto verwenden",
  takePhoto: "Foto aufnehmen",
  asksForCode: "fordert dich auf, einen Code zu scannen",
  scanHint: (what) => (what === "barcode" ? "Auf den Barcode richten" : what === "qr" ? "Auf den QR-Code richten" : "Auf einen Barcode oder QR-Code richten"),
  scanFound: "Gefunden",
  autoShutter: "Selbstauslöser",
  autoOff: "Aus",
  autoPaused: "Pausiert",
  pauseAutoShutter: "Selbstauslöser pausieren",
  resumeAutoShutter: "Selbstauslöser fortsetzen",
  previewLastPhoto: "Letztes Foto ansehen",
  lastPhotoPreview: "Vorschau des letzten Fotos",
  keepPhoto: "Behalten",
  deletePhoto: "Löschen",

  account: "Konto",
  openAccount: "Konto öffnen",
  accountSignedIn: "Konto: angemeldet",
  signedIn: "Angemeldet",
  signOut: "Abmelden",
  notSignedIn: "Nicht angemeldet",
  credit: "Guthaben",
  noCredit: "Kein Guthaben",
  held: "In Prüfung",
  withdrawable: "Auszahlbar",
  withdraw: (sats) => `${sats} auszahlen`,
  withdrawHint: (wallet) => `Wird auf dein ${wallet || "Peel"}-Guthaben ausgezahlt.`,
  withdrawFailed: "Die Auszahlung ist fehlgeschlagen.",
  withdrawPending: (wallet) => `Unterwegs zu deinem ${wallet || "Peel"}-Guthaben.`,
  withdrawn: (wallet) => `An dein ${wallet || "Peel"}-Guthaben gesendet.`,
  withdrawLightningHint: "An jede Lightning-Wallet.",
  withdrawPendingLightning: "Unterwegs.",
  withdrawnLightning: "Gesendet.",
  onTheWay: (sats, wallet) =>
    `${sats} sind auf dem Weg zu deinem ${wallet || "Peel"}-Guthaben. Sobald sie angekommen sind, kannst du erneut auszahlen.`,
  onTheWayLightning: (sats) => `${sats} sind unterwegs. Sobald sie angekommen sind, kannst du erneut auszahlen.`,
  noAddress: "Melde dich mit Peel an, um auszuzahlen: Deine Anmeldung hat keine Sphinx-Adresse übermittelt.",
  payoutsOff: "Auszahlungen sind auf diesem Server derzeit deaktiviert.",
  cannotPay: "Dieser Server kann derzeit nicht auszahlen.",
  noPayouts: "Dieser Server zahlt keine Einnahmen aus.",
  dayLimit: "Du hast das heutige Auszahlungslimit erreicht. Versuche es morgen erneut.",
  belowMin: (total) => `Du kannst auszahlen, sobald du ${total} hast.`,
  paused: "Auszahlungen sind auf diesem Server bis morgen pausiert.",
  collapse: "Zu einem Punkt einklappen",

  linkSafetyInviteTitle: "Bewahre deinen Link sicher auf",
  linkSafetyInviteKeepTitle: "Link speichern",
  linkSafetyInviteKeepBody: "Öffne den Link oder QR-Code, den wir dir geschickt haben, jederzeit auf jedem Handy, um zu deiner Arbeit und deinem Guthaben zurückzukehren.",
  linkSafetyInvitePrivateTitle: "Nicht teilen",
  linkSafetyInvitePrivateBody: "Jeder mit diesem Link kann dein Konto öffnen und dein Guthaben auszahlen.",
  linkSafetyBrowserTitle: "Nur in diesem Browser gespeichert",
  linkSafetyBrowserKeepTitle: "Bleibt hier",
  linkSafetyBrowserKeepBody: "Deine Arbeit und dein Guthaben bleiben in diesem Browser auf diesem Gerät.",
  linkSafetyBrowserWarnTitle: "Browserdaten nicht löschen",
  linkSafetyBrowserWarnBody: "Wenn du Browserdaten löschst oder das Gerät wechselst, verlierst du den Zugriff vor der Auszahlung.",
  linkSafetyGotIt: "Verstanden",
  accountLinkTitle: "Dein Konto-Link",
  accountLinkBody: "Halte deinen Link privat – jeder damit kann auf dein Guthaben zugreifen.",
  browserOnlyTitle: "Nur-Browser-Konto",
  browserOnlyBody: "Nur in diesem Browser gespeichert. Das Löschen der Browserdaten beendet den Zugriff.",
  copyLink: "Link kopieren",
  copied: "Kopiert",
  showQr: "QR anzeigen",
  hideQr: "QR ausblenden",
  accountLinkQrLabel: "QR-Code für deinen Konto-Link",
  accountLinkQrCaption: "Screenshot zum Speichern · Nie teilen",

  back: "Zurück",
  thisServer: "dieser Server",
  notPublic: (app, server) => `„${app}“ ist nicht in der öffentlichen Ansicht von ${server}`,
  loadingApp: "App wird geladen…",
  couldNotLoad: (why) => `Die App konnte nicht geladen werden: ${why}`,
  noApp: (app) => `Keine App „${app}“`,
  loadingApps: "Apps werden geladen…",
};

/** Every language strut speaks, each whole: one left out fails tsc. */
export const HOST_WORDS = { en, es, de, "zh-Hans": zhHans, "zh-Hant": zhHant } satisfies Record<Lang, HostWords>;
