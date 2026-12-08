import type { AnswerIssue, Lang } from "@strut/kit/folds";

// The words of a WORKER app's pieces (components/WorkerTask.tsx,
// components/TaskForm.tsx; plans/i18n.md), in every language strut speaks.
// English is the type: Spanish must have every message, of the same shape,
// or tsc fails. A function owns its word order and its plurals (English and
// Spanish have one and other alone). Neutral Latin American Spanish, `tú`.
// What a task type says — its ask, its fields' titles, its choices — is the
// admin's, in the language they wrote it in, and never here.

const en = {
  // The page.
  title: "Tasks",
  language: "Language",
  oneMoment: "One moment…",
  signInHeading: "Get paid for small tasks",
  signInText: "Sign in, then answer the tasks that show up here. Each one pays what it says.",
  signIn: "Sign in to start",
  signInClosed: "Signing in isn't open on this page.",
  signedIn: "You're signed in",
  noWorkYet: "There's no work for you here yet.",
  checksAgain: "This page checks again on its own.",
  cantReach: "Can't reach the work",
  somethingWrong: "Something went wrong.",
  tryingAgain: "Trying again…",
  looking: "Looking for work…",
  noTasksNow: "No tasks right now. The next one shows up here.",
  backToWork: "Back to your work",

  // The dashboard.
  paused: "Your work here is paused",
  pausedText: "An admin has paused your account here. What you earned is still yours.",
  workYouCanDo: "Work you can do",
  nothingRightNow: "Nothing right now",
  showsWhenWork: "We'll show it here when there's work",
  noWorkText: "There's no work for you here yet. An admin decides who does which work; this page checks again on its own.",
  startWorking: "Start working",
  // Their reputation level (plans/worker-progress.md).
  level: (n: number) => `Reputation Level ${n}`,
  topLevel: "The top level",
  withdraw: "Withdraw",
  withdrawing: "Withdrawing…",
  cancel: "Cancel",
  withdrawConfirmTitle: (sats: string) => `Withdraw ${sats}?`,
  withdrawConfirmBody: (sats: string, wallet?: string) =>
    `This will withdraw ${sats} directly to your ${wallet || "Peel"} balance.`,
  withdrawSent: (wallet?: string) => `Sent to your ${wallet || "Peel"} balance.`,
  withdrawPending: (wallet?: string) => `On its way to your ${wallet || "Peel"} balance.`,
  withdrawSentLightning: "Sent.",
  withdrawPendingLightning: "On its way.",
  withdrawOutLightning: (sats: string) => `${sats} on the way. You can withdraw again once it arrives.`,
  withdrawFailed: "The withdrawal failed. Your sats are back in your balance.",
  withdrawOut: (sats: string, wallet?: string) =>
    `${sats} on the way to your ${wallet || "Peel"} balance. You can withdraw again once it arrives.`,
  withdrawNoAddress: "Sign in with Peel to withdraw: your sign-in gave no Sphinx address to pay.",
  withdrawOff: "Withdrawals are off on this server for now.",
  withdrawCannotPay: "This server can't pay out right now.",
  withdrawNotHere: "This server doesn't pay out earnings.",
  withdrawDayLimit: "You've reached today's withdrawal limit. Try again tomorrow.",
  withdrawBelowMin: (total: string) => `You can withdraw once you have ${total}.`,
  withdrawPaused: "Withdrawals are paused on this server until tomorrow.",
  held: "In review",
  yourWork: "Your work",
  nothingYet: "Nothing yet. Tasks you do show up here.",
  inProgress: "In progress",
  completed: "Completed",
  nApproved: (n: number) => `${n} approved`,
  nUnderReview: (n: number) => `${n} under review`,
  nSentBack: (n: number) => `${n} sent back`,
  /** Open a group in the app that draws its tasks. */
  openIn: "Open",
  letGo: "Let go",
  continue: "Continue",
  letGoAsk: "Let go of this task? Someone else can take it, and you can pick other work.",
  keepIt: "Keep it",
  finishFirst: "Finish or let go of the task in your hand first",
  waiting: (n: number) => `${n} waiting`,
  noneNow: "None right now",
  sent: "Sent",
  notPaid: "Not paid",
  sentBack: "Sent back",
  // When a task of theirs happened, said with what happened then.
  takenAt: (when: string) => `Started ${when}`,
  sentAt: (when: string) => `Sent ${when}`,
  heldClears: (when: string) => `Paid · can withdraw ${when}`,
  cleared: "Paid",
  reply: "Message",
  seePictures: (n: number) => (n === 1 ? "See the photo" : `See the ${n} photos`),
  seeFiles: (n: number) => (n === 1 ? "See the file" : `See the ${n} files`),
  hide: "Hide",

  // A task.
  earn: (sats: string) => `Earn ${sats}`,
  payInfoLabel: "Earnings info",
  payPerUnit: (pay: string, unit: string) => `Pays ${pay} per ${unit}.`,
  defaultPayUnit: "answer",
  aTask: "A task for you",
  send: "Send",
  addToSend: (short: number, min: number) => `Add ${short === 1 ? (min === 1 ? "a photo" : "1 more photo") : `${short} more photos`} to send.`,

  // Its photos.
  photo: (n: number) => `Photo ${n}`,
  added: (images: boolean, at: number, of: number) => `${images ? "Photo" : "File"} ${of > 1 ? `${at} of ${of}` : "added"}`,
  retake: "Retake",
  remove: (images: boolean, n: number) => `Remove ${images ? "photo" : "file"} ${n}`,
  show: (images: boolean, n: number) => `Show ${images ? "photo" : "file"} ${n}`,
  add: (images: boolean): string => (images ? "Add a photo" : "Add a file"),
  fillFrame: "Fill the frame. Flat, sharp and in good light.",
  addFile: "Add the file your answer needs.",
  takePhoto: "Take a photo",
  choose: (images: boolean): string => (images ? "Choose a photo" : "Choose a file"),
  orChoose: "or choose one from this device",
  /** How many files the answer takes, and how many are there: "1 photo with your answer", "Up to 3 photos, if you like, with your answer · 2 added". */
  rule: (r: { min: number; max: number }, images: boolean, added: number) => {
    const noun = (n: number) => `${images ? "photo" : "file"}${n === 1 ? "" : "s"}`;
    const many = r.min === 0 ? `Up to ${r.max} ${noun(r.max)}, if you like` : r.min === r.max ? `${r.min} ${noun(r.min)}` : `${r.min} to ${r.max} ${noun(r.max)}`;
    return `${many} with your answer${added > 0 && r.max > 1 ? ` · ${added} added` : ""}`;
  },

  // After an answer.
  thanks: "Sent. Thank you!",
  earnedHeld: "Earned. It's in review.",
  earnedOnOk: "It's paid once it's checked and OK'd. If it's sent back, you'll see why, and that one isn't paid.",
  answerIn: "Your answer is in.",
  nextTask: "Next task",
  // A starter task (a qualifying test), sent. It reads as a task: no grade
  // or pay is shown for it, only what each right one pays.
  testSent: (n: number, of: number) => (n < of ? `${n} of ${of} sent` : `${of} tasks sent`),
  testPay: (sats: string) => `${sats} for each right answer`,
  done: "Done",
  yourAnswer: "Your answer",

  // First-time onboarding, learn, practice, qualify & feedback.
  onboardingHeadlinePrefix: "Freedom to",
  onboardingHeadlineAccent: "earn.",
  onboardingSubline: "Earn by learning.",
  onboardingCta: "Try your first challenge",
  onboardingFootnote: "Practice first. No commitment.",
  practiceLabel: "Practice",
  testLabel: "Starter",
  stepLearn: "Learn",
  stepPractice: (done: number, need: number) => `Practice ${done}/${need}`,
  stepPracticeOpen: "Practice",
  stepTest: (done: number, need: number) => `Starter ${done}/${need}`,
  stepTesting: "Starter",
  stepLocked: (name: string) => `Locked: qualify on ${name} first`,
  introHeading: "How to do this well",
  introStartPractice: "Start practice",
  introStartWork: "Got it, start",
  introPracticeFirst: "Practice first",
  practiceProgress: (current: number, total: number) => `Practice · ${current} of ${total}`,
  qualifyingProgress: (current: number, total: number) => `Starter task ${current} of ${total}`,
  qualifyingGeneric: "Starter task",
  practiceCorrect: "Nice work!",
  practiceWrong: "Not this time",
  practicePending: "Practice submitted",
  practicePendingNote: "Your practice answer is being graded. You'll see the result in your history.",
  rightAnswer: "Right answer",
  whatWeLookFor: "What we look for",
  whyLabel: "Why",
  tryAnother: "Try another",
  takeTheTest: "Start earning",
  continueToDashboard: "Continue",
  goToDashboard: "Go to dashboard",
  practicePassedBadge: "Practice · right",
  practiceFailedBadge: "Practice · missed",
  missedCheckBadge: "Not right",
  historyRightAnswer: (ans: string) => `Right answer: ${ans}`,

  // The form.
  yes: "Yes",
  no: "No",
  submit: "Submit",
  skip: "Skip",
  chooseOne: "Choose…",
  writeHere: "Write here…",
  needsOwnUi: (problem: string) => `This task type needs its own UI: ${problem}.`,
  issue: (i: AnswerIssue) =>
    i.kind === "required" ? `${i.fields.join(", ")} ${i.fields.length === 1 ? "is" : "are"} required` : `${i.field} is ${i.kind === "integer" ? "a whole number" : "a number"}`,

  /** A task refusal (its code, and optionally its server detail message) in words;
   *  English says the server's own sentence, which names the type. */
  refusal: (_code: string, _message?: string): string | undefined => undefined,
};

export type WorkerWords = typeof en;

type ValueKind = "boolean" | "string" | "number" | "integer" | "list" | "object" | "null";

interface BadAnswerWords {
  required: string;
  notJson: string;
  tooLarge: string;
  tooDeep: string;
  checkUnavailable: string;
  noFiles: string;
  needsFiles: (min: number) => string;
  maxFiles: (max: number) => string;
  wrongFileType: (file: string, expected: string) => string;
  fileTooLarge: (file: string, limit: string) => string;
  fieldRequired: (field: string) => string;
  unknownField: (field: string) => string;
  expectedType: (field: string | undefined, kind: ValueKind) => string;
  minChars: (field: string | undefined, n: number) => string;
  maxChars: (field: string | undefined, n: number) => string;
  minValue: (field: string | undefined, n: string) => string;
  maxValue: (field: string | undefined, n: string) => string;
  minItems: (field: string | undefined, n: number) => string;
  maxItems: (field: string | undefined, n: number) => string;
  oneOf: (field: string | undefined, values: string) => string;
}

/** Localize common server-generated `bad_answer` validation messages; returns
 *  undefined for custom grader/check messages so they pass through as written. */
function formatBadAnswer(raw: string | undefined, b: BadAnswerWords): string | undefined {
  const m = raw?.trim();
  if (!m) return undefined;
  if (m === "an answer is required") return b.required;
  if (m === "the answer is not JSON") return b.notJson;
  if (/^the answer is \d+ bytes as JSON; at most \d+$/.test(m)) return b.tooLarge;
  if (/^the answer nests deeper than \d+ levels$/.test(m)) return b.tooDeep;
  if (m === "this answer could not be checked just now: send it again in a moment") return b.checkUnavailable;
  if (/^task type .+ takes no files/.test(m)) return b.noFiles;
  let match: RegExpExecArray | null;
  if ((match = /^task type .+ needs (?:a file|at least (\d+) files) with each answer/.exec(m))) {
    return b.needsFiles(match[1] ? Number(match[1]) : 1);
  }
  if ((match = /^task type .+ takes at most (?:one file|(\d+) files) with an answer/.exec(m))) {
    return b.maxFiles(match[1] ? Number(match[1]) : 1);
  }
  if ((match = /^task type .+ takes ([^;]+); (.+) is .+$/.exec(m))) {
    return b.wrongFileType(match[2]!, match[1]!);
  }
  if ((match = /^(.+) is [\d.]+ MB; the limit is ([\d.]+ MB)$/.exec(m))) {
    return b.fileTooLarge(match[1]!, match[2]!);
  }
  if ((match = /^answer(?:\.([^:]+))?: "([^"]+)" is required$/.exec(m))) {
    return b.fieldRequired(match[2]!);
  }
  if ((match = /^answer(?:\.([^:]+))?: "([^"]+)" is not a field of this answer$/.exec(m))) {
    return b.unknownField(match[2]!);
  }
  if ((match = /^answer(?:\.([^:]+))?: expected (null|a boolean|a string|a number|a whole number|a list|an object), got /.exec(m))) {
    const kindMap: Record<string, ValueKind> = {
      null: "null",
      "a boolean": "boolean",
      "a string": "string",
      "a number": "number",
      "a whole number": "integer",
      "a list": "list",
      "an object": "object",
    };
    return b.expectedType(match[1], kindMap[match[2]!]!);
  }
  if ((match = /^answer(?:\.([^:]+))?: at least (\d+) characters, got /.exec(m))) {
    return b.minChars(match[1], Number(match[2]));
  }
  if ((match = /^answer(?:\.([^:]+))?: at most (\d+) characters, got /.exec(m))) {
    return b.maxChars(match[1], Number(match[2]));
  }
  if ((match = /^answer(?:\.([^:]+))?: at least (\d+) items, got /.exec(m))) {
    return b.minItems(match[1], Number(match[2]));
  }
  if ((match = /^answer(?:\.([^:]+))?: at most (\d+) items, got /.exec(m))) {
    return b.maxItems(match[1], Number(match[2]));
  }
  if ((match = /^answer(?:\.([^:]+))?: at least ([^,]+), got /.exec(m))) {
    return b.minValue(match[1], match[2]!);
  }
  if ((match = /^answer(?:\.([^:]+))?: at most ([^,]+), got /.exec(m))) {
    return b.maxValue(match[1], match[2]!);
  }
  if ((match = /^answer(?:\.([^:]+))?: must be one of (.+)$/.exec(m))) {
    return b.oneOf(match[1], match[2]!);
  }
  return undefined;
}

function makeRefusal(codes: Record<string, string>, badAnswer: BadAnswerWords): (code: string, message?: string) => string | undefined {
  return (code, message) => (code === "bad_answer" ? formatBadAnswer(message, badAnswer) : codes[code]);
}

/** Spanish: what the server refuses for, by its code. */
const REFUSED_ES: Record<string, string> = {
  not_active: "Un administrador decide quién hace las tareas aquí.",
  not_granted: "No tienes este tipo de trabajo. Un administrador decide quién lo hace.",
  limit_reached: "Llegaste al límite de este trabajo por ahora. Vuelve más tarde.",
  type_disabled: "Este tipo de trabajo está apagado por ahora.",
  unknown_type: "Este tipo de trabajo ya no existe aquí.",
  unknown_task: "Esta tarea ya no existe.",
  wrong_app: "Esta tarea se hace en otra app.",
  lease_held: "Ya tienes una tarea en tus manos: termínala o suéltala primero.",
  no_lease: "Esta tarea ya no está en tus manos.",
  lease_closed: "Esta tarea ya se respondió u omitió.",
  lease_expired: "Se acabó el tiempo para responder esta tarea.",
  task_closed: "Esta tarea ya no está abierta.",
  too_many: "Demasiadas solicitudes. Espera un minuto.",
  no_file: "Ese archivo ya no está.",
  not_listed: "Esta tarea no está disponible para elegir aquí.",
  insufficient_funds: "Este trabajo no tiene saldo suficiente por ahora.",
  group_done: "Este grupo ya fue enviado.",
  bad_request: "La solicitud no fue válida. Intenta de nuevo.",
};

const BAD_ANSWER_ES: BadAnswerWords = {
  required: "Se necesita una respuesta.",
  notJson: "La respuesta no es válida.",
  tooLarge: "La respuesta es demasiado grande.",
  tooDeep: "La respuesta tiene demasiados niveles.",
  checkUnavailable: "No se pudo revisar esta respuesta ahora mismo: envíala de nuevo en un momento.",
  noFiles: "Este tipo de tarea no acepta archivos.",
  needsFiles: (min) => (min === 1 ? "Se necesita un archivo con tu respuesta." : `Se necesitan al menos ${min} archivos con tu respuesta.`),
  maxFiles: (max) => (max === 1 ? "Solo se permite 1 archivo con tu respuesta." : `Se permiten como máximo ${max} archivos con tu respuesta.`),
  wrongFileType: (file, expected) => `El archivo ${file} no es un formato permitido (${expected}).`,
  fileTooLarge: (file, limit) => `El archivo ${file} supera el límite de ${limit}.`,
  fieldRequired: (field) => `Falta: ${field}.`,
  unknownField: (field) => `«${field}» no es un campo válido de esta respuesta.`,
  expectedType: (field, kind) => {
    const names: Record<ValueKind, string> = {
      boolean: "sí o no",
      string: "texto",
      number: "un número",
      integer: "un número entero",
      list: "una lista",
      object: "un objeto",
      null: "vacío",
    };
    return field ? `${field} debe ser ${names[kind]}.` : `La respuesta debe ser ${names[kind]}.`;
  },
  minChars: (field, n) => (field ? `${field} debe tener al menos ${n} caracteres.` : `Debe tener al menos ${n} caracteres.`),
  maxChars: (field, n) => (field ? `${field} puede tener como máximo ${n} caracteres.` : `Puede tener como máximo ${n} caracteres.`),
  minValue: (field, n) => (field ? `${field} debe ser al menos ${n}.` : `Debe ser al menos ${n}.`),
  maxValue: (field, n) => (field ? `${field} debe ser como máximo ${n}.` : `Debe ser como máximo ${n}.`),
  minItems: (field, n) => (field ? `${field} debe tener al menos ${n} elementos.` : `Debe tener al menos ${n} elementos.`),
  maxItems: (field, n) => (field ? `${field} puede tener como máximo ${n} elementos.` : `Puede tener como máximo ${n} elementos.`),
  oneOf: (field, values) => (field ? `${field} debe ser uno de: ${values}.` : `Debe ser uno de: ${values}.`),
};

const es: WorkerWords = {
  title: "Tareas",
  language: "Idioma",
  oneMoment: "Un momento…",
  signInHeading: "Gana dinero con tareas cortas",
  signInText: "Inicia sesión y responde las tareas que aparezcan aquí. Cada una paga lo que dice.",
  signIn: "Inicia sesión para empezar",
  signInClosed: "En esta página no se puede iniciar sesión.",
  signedIn: "Ya iniciaste sesión",
  noWorkYet: "Todavía no hay trabajo para ti aquí.",
  checksAgain: "Esta página vuelve a revisar sola.",
  cantReach: "No pudimos cargar el trabajo",
  somethingWrong: "Algo salió mal.",
  tryingAgain: "Intentando de nuevo…",
  looking: "Buscando trabajo…",
  noTasksNow: "No hay tareas por ahora. La próxima aparecerá aquí.",
  backToWork: "Volver a tu trabajo",

  paused: "Tu trabajo aquí está en pausa",
  pausedText: "Un administrador pausó tu cuenta aquí. Lo que ganaste sigue siendo tuyo.",
  workYouCanDo: "Trabajo que puedes hacer",
  nothingRightNow: "Nada por ahora",
  showsWhenWork: "Aparecerá aquí cuando haya trabajo",
  noWorkText: "Todavía no hay trabajo para ti aquí. Un administrador decide quién hace cada trabajo; esta página vuelve a revisar sola.",
  startWorking: "Empezar a trabajar",
  level: (n) => `Nivel de reputación ${n}`,
  topLevel: "El nivel más alto",
  withdraw: "Retirar",
  withdrawing: "Retirando…",
  cancel: "Cancelar",
  withdrawConfirmTitle: (sats) => `¿Retirar ${sats}?`,
  withdrawConfirmBody: (sats, wallet) =>
    `Esto retirará ${sats} directamente a tu saldo de ${wallet || "Peel"}.`,
  withdrawSent: (wallet) => `Enviado a tu saldo de ${wallet || "Peel"}.`,
  withdrawPending: (wallet) => `Va en camino a tu saldo de ${wallet || "Peel"}.`,
  withdrawSentLightning: "Enviado.",
  withdrawPendingLightning: "Va en camino.",
  withdrawOutLightning: (sats) => `Tu retiro de ${sats} va en camino. Podrás retirar de nuevo cuando llegue.`,
  withdrawFailed: "El retiro falló. Tus sats volvieron a tu saldo.",
  withdrawOut: (sats, wallet) =>
    `Tu retiro de ${sats} va en camino a tu saldo de ${wallet || "Peel"}. Podrás retirar de nuevo cuando llegue.`,
  withdrawNoAddress: "Inicia sesión con Peel para retirar: tu sesión no dio una dirección de Sphinx a la que pagar.",
  withdrawOff: "Los retiros están desactivados en este servidor por ahora.",
  withdrawCannotPay: "Este servidor no puede pagar en este momento.",
  withdrawNotHere: "Este servidor no paga ganancias.",
  withdrawDayLimit: "Llegaste al límite de retiros de hoy. Intenta de nuevo mañana.",
  withdrawBelowMin: (total) => `Podrás retirar cuando tengas ${total}.`,
  withdrawPaused: "Los retiros están en pausa en este servidor hasta mañana.",
  held: "En revisión",
  yourWork: "Tu trabajo",
  nothingYet: "Nada todavía. Las tareas que hagas aparecerán aquí.",
  inProgress: "En curso",
  completed: "Completadas",
  nApproved: (n) => `${n} aprobadas`,
  nUnderReview: (n) => `${n} en revisión`,
  nSentBack: (n) => `${n} devueltas`,
  openIn: "Abrir",
  letGo: "Soltar",
  continue: "Continuar",
  letGoAsk: "¿Soltar esta tarea? Otra persona podrá tomarla y tú podrás elegir otro trabajo.",
  keepIt: "Quedármela",
  finishFirst: "Primero termina o suelta la tarea que tienes",
  waiting: (n) => `${n} en espera`,
  noneNow: "Ninguna por ahora",
  sent: "Enviada",
  notPaid: "No pagada",
  sentBack: "Devuelta",
  takenAt: (when) => `Empezada ${when}`,
  sentAt: (when) => `Enviada ${when}`,
  heldClears: (when) => `Pagado · retirable el ${when}`,
  cleared: "Pagado",
  reply: "Mensaje",
  seePictures: (n) => (n === 1 ? "Ver la foto" : `Ver las ${n} fotos`),
  seeFiles: (n) => (n === 1 ? "Ver el archivo" : `Ver los ${n} archivos`),
  hide: "Ocultar",

  earn: (sats) => `Gana ${sats}`,
  payInfoLabel: "Información de ganancias",
  payPerUnit: (pay, unit) => `Paga ${pay} por ${unit}.`,
  defaultPayUnit: "respuesta",
  aTask: "Una tarea para ti",
  send: "Enviar",
  addToSend: (short, min) => `Agrega ${short === 1 ? (min === 1 ? "una foto" : "1 foto más") : `${short} fotos más`} para enviar.`,

  photo: (n) => `Foto ${n}`,
  added: (images, at, of) => (of > 1 ? `${images ? "Foto" : "Archivo"} ${at} de ${of}` : images ? "Foto agregada" : "Archivo agregado"),
  retake: "Repetir",
  remove: (images, n) => `Quitar ${images ? "foto" : "archivo"} ${n}`,
  show: (images, n) => `Ver ${images ? "foto" : "archivo"} ${n}`,
  add: (images) => (images ? "Agregar una foto" : "Agregar un archivo"),
  fillFrame: "Llena el encuadre. De frente, nítida y con buena luz.",
  addFile: "Agrega el archivo que necesita tu respuesta.",
  takePhoto: "Toma una foto",
  choose: (images) => (images ? "Elige una foto" : "Elige un archivo"),
  orChoose: "o elige una de este dispositivo",
  rule: (r, images, added) => {
    const noun = (n: number) => (images ? (n === 1 ? "foto" : "fotos") : n === 1 ? "archivo" : "archivos");
    const many = r.min === 0 ? `Hasta ${r.max} ${noun(r.max)}, si quieres,` : r.min === r.max ? `${r.min} ${noun(r.min)}` : `De ${r.min} a ${r.max} ${noun(r.max)}`;
    const count = images ? (added === 1 ? "agregada" : "agregadas") : added === 1 ? "agregado" : "agregados";
    return `${many} con tu respuesta${added > 0 && r.max > 1 ? ` · ${added} ${count}` : ""}`;
  },

  thanks: "Enviado. ¡Gracias!",
  earnedHeld: "Ganado. Está en revisión.",
  earnedOnOk: "Se paga cuando se revise y se apruebe. Si se devuelve, verás por qué, y esa no se paga.",
  answerIn: "Recibimos tu respuesta.",
  nextTask: "Siguiente tarea",
  testSent: (n, of) => (n < of ? `${n} de ${of} enviadas` : `${of} tareas enviadas`),
  testPay: (sats) => `${sats} por cada respuesta correcta`,
  done: "Listo",
  yourAnswer: "Tu respuesta",

  onboardingHeadlinePrefix: "Libertad para",
  onboardingHeadlineAccent: "ganar.",
  onboardingSubline: "Gana aprendiendo.",
  onboardingCta: "Prueba tu primer reto",
  onboardingFootnote: "Practica primero. Sin compromiso.",
  practiceLabel: "Práctica",
  testLabel: "Inicial",
  stepLearn: "Aprende",
  stepPractice: (done, need) => `Práctica ${done}/${need}`,
  stepPracticeOpen: "Práctica",
  stepTest: (done, need) => `Inicial ${done}/${need}`,
  stepTesting: "Inicial",
  stepLocked: (name) => `Bloqueado: califica primero en ${name}`,
  introHeading: "Cómo hacerlo bien",
  introStartPractice: "Empezar práctica",
  introStartWork: "Entendido, empezar",
  introPracticeFirst: "Practicar primero",
  practiceProgress: (current, total) => `Práctica · ${current} de ${total}`,
  qualifyingProgress: (current, total) => `Tarea inicial ${current} de ${total}`,
  qualifyingGeneric: "Tarea inicial",
  practiceCorrect: "¡Bien hecho!",
  practiceWrong: "Esta vez no",
  practicePending: "Práctica enviada",
  practicePendingNote: "Tu respuesta de práctica se está revisando. Verás el resultado en tu historial.",
  rightAnswer: "Respuesta correcta",
  whatWeLookFor: "Qué buscamos",
  whyLabel: "Por qué",
  tryAnother: "Intentar otra",
  takeTheTest: "Empezar a ganar",
  continueToDashboard: "Continuar",
  goToDashboard: "Ir al inicio",
  practicePassedBadge: "Práctica · correcta",
  practiceFailedBadge: "Práctica · fallida",
  missedCheckBadge: "No era correcta",
  historyRightAnswer: (ans) => `Respuesta correcta: ${ans}`,

  yes: "Sí",
  no: "No",
  submit: "Enviar",
  skip: "Omitir",
  chooseOne: "Elige…",
  writeHere: "Escribe aquí…",
  needsOwnUi: (problem) => `Este tipo de tarea necesita su propia pantalla: ${problem}.`,
  issue: (i) =>
    i.kind === "required"
      ? `${i.fields.length === 1 ? "Falta" : "Faltan"}: ${i.fields.join(", ")}`
      : `${i.field} debe ser ${i.kind === "integer" ? "un número entero" : "un número"}`,

  refusal: makeRefusal(REFUSED_ES, BAD_ANSWER_ES),
};

const REFUSED_DE: Record<string, string> = {
  not_active: "Ein Administrator entscheidet, wer hier Aufgaben bearbeitet.",
  not_granted: "Du hast keinen Zugriff auf diese Art von Arbeit. Ein Administrator entscheidet über die Zuteilung.",
  limit_reached: "Du hast das Limit für diese Arbeit vorerst erreicht. Schau später wieder vorbei.",
  type_disabled: "Diese Art von Arbeit ist derzeit pausiert.",
  unknown_type: "Diese Art von Arbeit gibt es hier nicht mehr.",
  unknown_task: "Diese Aufgabe existiert nicht mehr.",
  wrong_app: "Diese Aufgabe wird in einer anderen App bearbeitet.",
  lease_held: "Du hast bereits eine Aufgabe in Arbeit: Schließe sie zuerst ab oder gib sie frei.",
  no_lease: "Diese Aufgabe ist dir nicht mehr zugewiesen.",
  lease_closed: "Diese Aufgabe wurde bereits beantwortet oder übersprungen.",
  lease_expired: "Die Zeit für diese Aufgabe ist abgelaufen.",
  task_closed: "Diese Aufgabe ist nicht mehr offen.",
  too_many: "Zu viele Anfragen. Bitte warte eine Minute.",
  no_file: "Diese Datei ist nicht mehr vorhanden.",
  not_listed: "Diese Aufgabe kann hier nicht ausgewählt werden.",
  insufficient_funds: "Für diese Arbeit ist derzeit nicht genügend Guthaben vorhanden.",
  group_done: "Diese Gruppe wurde bereits eingereicht.",
  bad_request: "Die Anfrage war ungültig. Bitte versuche es erneut.",
};

const BAD_ANSWER_DE: BadAnswerWords = {
  required: "Eine Antwort ist erforderlich.",
  notJson: "Die Antwort ist ungültig.",
  tooLarge: "Die Antwort ist zu groß.",
  tooDeep: "Die Antwort ist zu tief verschachtelt.",
  checkUnavailable: "Diese Antwort konnte gerade nicht geprüft werden: Bitte sende sie gleich noch einmal.",
  noFiles: "Dieser Aufgabentyp akzeptiert keine Dateien.",
  needsFiles: (min) => (min === 1 ? "Für deine Antwort ist eine Datei erforderlich." : `Für deine Antwort sind mindestens ${min} Dateien erforderlich.`),
  maxFiles: (max) => (max === 1 ? "Mit deiner Antwort ist höchstens 1 Datei erlaubt." : `Mit deiner Antwort sind höchstens ${max} Dateien erlaubt.`),
  wrongFileType: (file, expected) => `Die Datei ${file} hat kein zulässiges Format (${expected}).`,
  fileTooLarge: (file, limit) => `Die Datei ${file} überschreitet das Limit von ${limit}.`,
  fieldRequired: (field) => `Erforderlich: ${field}.`,
  unknownField: (field) => `„${field}“ ist kein gültiges Feld dieser Antwort.`,
  expectedType: (field, kind) => {
    const names: Record<ValueKind, string> = {
      boolean: "Ja oder Nein",
      string: "Text",
      number: "eine Zahl",
      integer: "eine ganze Zahl",
      list: "eine Liste",
      object: "ein Objekt",
      null: "leer",
    };
    return field ? `${field} muss ${names[kind]} sein.` : `Die Antwort muss ${names[kind]} sein.`;
  },
  minChars: (field, n) => (field ? `${field} muss mindestens ${n} Zeichen enthalten.` : `Muss mindestens ${n} Zeichen enthalten.`),
  maxChars: (field, n) => (field ? `${field} darf höchstens ${n} Zeichen enthalten.` : `Darf höchstens ${n} Zeichen enthalten.`),
  minValue: (field, n) => (field ? `${field} muss mindestens ${n} sein.` : `Muss mindestens ${n} sein.`),
  maxValue: (field, n) => (field ? `${field} darf höchstens ${n} sein.` : `Darf höchstens ${n} sein.`),
  minItems: (field, n) => (field ? `${field} muss mindestens ${n} Einträge enthalten.` : `Muss mindestens ${n} Einträge enthalten.`),
  maxItems: (field, n) => (field ? `${field} darf höchstens ${n} Einträge enthalten.` : `Darf höchstens ${n} Einträge enthalten.`),
  oneOf: (field, values) => (field ? `${field} muss einer dieser Werte sein: ${values}.` : `Muss einer dieser Werte sein: ${values}.`),
};

const de: WorkerWords = {
  title: "Aufgaben",
  language: "Sprache",
  oneMoment: "Einen Moment…",
  signInHeading: "Verdiene mit kleinen Aufgaben",
  signInText: "Melde dich an und beantworte die Aufgaben, die hier erscheinen. Jede Aufgabe zahlt den angegebenen Betrag.",
  signIn: "Anmelden und loslegen",
  signInClosed: "Die Anmeldung ist auf dieser Seite nicht geöffnet.",
  signedIn: "Du bist angemeldet",
  noWorkYet: "Es gibt hier noch keine Arbeit für dich.",
  checksAgain: "Diese Seite prüft automatisch weiter.",
  cantReach: "Arbeit nicht erreichbar",
  somethingWrong: "Etwas ist schiefgelaufen.",
  tryingAgain: "Erneuter Versuch…",
  looking: "Suche nach Arbeit…",
  noTasksNow: "Gerade keine Aufgaben verfügbar. Die nächste erscheint hier.",
  backToWork: "Zurück zu deiner Arbeit",

  paused: "Deine Arbeit hier ist pausiert",
  pausedText: "Ein Administrator hat dein Konto hier pausiert. Was du verdient hast, gehört weiterhin dir.",
  workYouCanDo: "Verfügbare Arbeit",
  nothingRightNow: "Gerade nichts verfügbar",
  showsWhenWork: "Wir zeigen es hier an, sobald es Arbeit gibt",
  noWorkText: "Es gibt hier noch keine Arbeit für dich. Ein Administrator entscheidet, wer welche Arbeit übernimmt; diese Seite prüft automatisch weiter.",
  startWorking: "Arbeit starten",
  level: (n) => `Reputationsstufe ${n}`,
  topLevel: "Höchste Stufe",
  withdraw: "Auszahlen",
  withdrawing: "Wird ausgezahlt…",
  cancel: "Abbrechen",
  withdrawConfirmTitle: (sats) => `${sats} auszahlen?`,
  withdrawConfirmBody: (sats, wallet) =>
    `Dadurch werden ${sats} direkt auf dein ${wallet || "Peel"}-Guthaben ausgezahlt.`,
  withdrawSent: (wallet) => `An dein ${wallet || "Peel"}-Guthaben gesendet.`,
  withdrawPending: (wallet) => `Unterwegs zu deinem ${wallet || "Peel"}-Guthaben.`,
  withdrawSentLightning: "Gesendet.",
  withdrawPendingLightning: "Unterwegs.",
  withdrawOutLightning: (sats) => `${sats} sind unterwegs. Sobald sie angekommen sind, kannst du erneut auszahlen.`,
  withdrawFailed: "Die Auszahlung ist fehlgeschlagen. Deine sats sind wieder in deinem Guthaben.",
  withdrawOut: (sats, wallet) =>
    `${sats} sind auf dem Weg zu deinem ${wallet || "Peel"}-Guthaben. Sobald sie angekommen sind, kannst du erneut auszahlen.`,
  withdrawNoAddress: "Melde dich mit Peel an, um auszuzahlen: Deine Anmeldung hat keine Sphinx-Adresse übermittelt.",
  withdrawOff: "Auszahlungen sind auf diesem Server derzeit deaktiviert.",
  withdrawCannotPay: "Dieser Server kann derzeit nicht auszahlen.",
  withdrawNotHere: "Dieser Server zahlt keine Einnahmen aus.",
  withdrawDayLimit: "Du hast das heutige Auszahlungslimit erreicht. Versuche es morgen erneut.",
  withdrawBelowMin: (total) => `Du kannst auszahlen, sobald du ${total} hast.`,
  withdrawPaused: "Auszahlungen sind auf diesem Server bis morgen pausiert.",
  held: "In Prüfung",
  yourWork: "Deine Arbeit",
  nothingYet: "Noch nichts. Erledigte Aufgaben erscheinen hier.",
  inProgress: "In Arbeit",
  completed: "Abgeschlossen",
  nApproved: (n) => `${n} freigegeben`,
  nUnderReview: (n) => `${n} in Prüfung`,
  nSentBack: (n) => `${n} zurückgesendet`,
  openIn: "Öffnen",
  letGo: "Freigeben",
  continue: "Fortsetzen",
  letGoAsk: "Diese Aufgabe freigeben? Jemand anderes kann sie übernehmen, und du kannst andere Arbeit wählen.",
  keepIt: "Behalten",
  finishFirst: "Schließe zuerst deine aktuelle Aufgabe ab oder gib sie frei",
  waiting: (n) => `${n} offen`,
  noneNow: "Gerade keine",
  sent: "Gesendet",
  notPaid: "Nicht bezahlt",
  sentBack: "Zurückgesendet",
  takenAt: (when) => `Gestartet ${when}`,
  sentAt: (when) => `Gesendet ${when}`,
  heldClears: (when) => `Bezahlt · auszahlbar ${when}`,
  cleared: "Bezahlt",
  reply: "Nachricht",
  seePictures: (n) => (n === 1 ? "Foto ansehen" : `Alle ${n} Fotos ansehen`),
  seeFiles: (n) => (n === 1 ? "Datei ansehen" : `Alle ${n} Dateien ansehen`),
  hide: "Ausblenden",

  earn: (sats) => `${sats} verdienen`,
  payInfoLabel: "Verdienstinfo",
  payPerUnit: (pay, unit) => `Zahlt ${pay} pro ${unit}.`,
  defaultPayUnit: "Antwort",
  aTask: "Eine Aufgabe für dich",
  send: "Senden",
  addToSend: (short, min) => `Füge ${short === 1 ? (min === 1 ? "ein Foto" : "1 weiteres Foto") : `${short} weitere Fotos`} zum Senden hinzu.`,

  photo: (n) => `Foto ${n}`,
  added: (images, at, of) => (of > 1 ? `${images ? "Foto" : "Datei"} ${at} von ${of}` : images ? "Foto hinzugefügt" : "Datei hinzugefügt"),
  retake: "Neu aufnehmen",
  remove: (images, n) => `${images ? "Foto" : "Datei"} ${n} entfernen`,
  show: (images, n) => `${images ? "Foto" : "Datei"} ${n} anzeigen`,
  add: (images) => (images ? "Foto hinzufügen" : "Datei hinzufügen"),
  fillFrame: "Fülle das Bild gut aus. Flach, scharf und bei gutem Licht.",
  addFile: "Füge die Datei hinzu, die für deine Antwort benötigt wird.",
  takePhoto: "Foto aufnehmen",
  choose: (images) => (images ? "Foto auswählen" : "Datei auswählen"),
  orChoose: "oder von diesem Gerät auswählen",
  rule: (r, images, added) => {
    const noun = (n: number) => (images ? (n === 1 ? "Foto" : "Fotos") : n === 1 ? "Datei" : "Dateien");
    const many = r.min === 0 ? `Bis zu ${r.max} ${noun(r.max)}, optional` : r.min === r.max ? `${r.min} ${noun(r.min)}` : `${r.min} bis ${r.max} ${noun(r.max)}`;
    return `${many} mit deiner Antwort${added > 0 && r.max > 1 ? ` · ${added} hinzugefügt` : ""}`;
  },

  thanks: "Gesendet. Danke!",
  earnedHeld: "Verdient. Wird geprüft.",
  earnedOnOk: "Wird bezahlt, sobald es geprüft und freigegeben wurde. Falls es zurückgesendet wird, siehst du warum, und diese Antwort wird nicht bezahlt.",
  answerIn: "Deine Antwort ist eingegangen.",
  nextTask: "Nächste Aufgabe",
  testSent: (n, of) => (n < of ? `${n} von ${of} gesendet` : `${of} Aufgaben gesendet`),
  testPay: (sats) => `${sats} für jede richtige Antwort`,
  done: "Fertig",
  yourAnswer: "Deine Antwort",

  onboardingHeadlinePrefix: "Freiheit zu",
  onboardingHeadlineAccent: "verdienen.",
  onboardingSubline: "Verdiene beim Lernen.",
  onboardingCta: "Starte deine erste Aufgabe",
  onboardingFootnote: "Erst üben. Ganz unverbindlich.",
  practiceLabel: "Übung",
  testLabel: "Start",
  stepLearn: "Lernen",
  stepPractice: (done, need) => `Übung ${done}/${need}`,
  stepPracticeOpen: "Übung",
  stepTest: (done, need) => `Start ${done}/${need}`,
  stepTesting: "Start",
  stepLocked: (name) => `Gesperrt: Qualifiziere dich zuerst für ${name}`,
  introHeading: "So machst du es richtig",
  introStartPractice: "Übung starten",
  introStartWork: "Verstanden, los geht's",
  introPracticeFirst: "Erst üben",
  practiceProgress: (current, total) => `Übung · ${current} von ${total}`,
  qualifyingProgress: (current, total) => `Startaufgabe ${current} von ${total}`,
  qualifyingGeneric: "Startaufgabe",
  practiceCorrect: "Gut gemacht!",
  practiceWrong: "Diesmal nicht",
  practicePending: "Übung eingereicht",
  practicePendingNote: "Deine Übungsantwort wird bewertet. Das Ergebnis siehst du in deinem Verlauf.",
  rightAnswer: "Richtige Antwort",
  whatWeLookFor: "Worauf wir achten",
  whyLabel: "Warum",
  tryAnother: "Noch eine versuchen",
  takeTheTest: "Jetzt verdienen",
  continueToDashboard: "Weiter",
  goToDashboard: "Zur Übersicht",
  practicePassedBadge: "Übung · richtig",
  practiceFailedBadge: "Übung · verfehlt",
  missedCheckBadge: "Nicht richtig",
  historyRightAnswer: (ans) => `Richtige Antwort: ${ans}`,

  yes: "Ja",
  no: "Nein",
  submit: "Absenden",
  skip: "Überspringen",
  chooseOne: "Auswählen…",
  writeHere: "Hier schreiben…",
  needsOwnUi: (problem) => `Dieser Aufgabentyp benötigt eine eigene Ansicht: ${problem}.`,
  issue: (i) =>
    i.kind === "required"
      ? `Erforderlich: ${i.fields.join(", ")}`
      : `${i.field} muss ${i.kind === "integer" ? "eine ganze Zahl" : "eine Zahl"} sein`,

  refusal: makeRefusal(REFUSED_DE, BAD_ANSWER_DE),
};

const REFUSED_ZH_HANS: Record<string, string> = {
  not_active: "管理员决定谁可以在此完成任务。",
  not_granted: "你目前没有此项任务的权限。由管理员决定分配。",
  limit_reached: "你已达到当前此项任务的上限，请稍后再试。",
  type_disabled: "此任务类型目前已暂停。",
  unknown_type: "此任务类型已不存在。",
  unknown_task: "此任务已不存在。",
  wrong_app: "此任务需要在另一个应用中完成。",
  lease_held: "你手头已有一项任务：请先完成或放弃它。",
  no_lease: "此任务已不在你的名下。",
  lease_closed: "此任务已完成或已跳过。",
  lease_expired: "此任务的作答时间已过。",
  task_closed: "此任务已关闭。",
  too_many: "请求过于频繁，请稍等一分钟。",
  no_file: "该文件已不存在。",
  not_listed: "此任务无法在此列表中选择。",
  insufficient_funds: "此项任务当前余额不足。",
  group_done: "该任务组已提交。",
  bad_request: "请求无效，请重试。",
};

const BAD_ANSWER_ZH_HANS: BadAnswerWords = {
  required: "请填写回答。",
  notJson: "回答格式无效。",
  tooLarge: "回答内容过大。",
  tooDeep: "回答嵌套层级过深。",
  checkUnavailable: "暂时无法校验此回答，请稍后重试。",
  noFiles: "此任务类型不接受文件。",
  needsFiles: (min) => (min === 1 ? "提交回答时需要附带 1 个文件。" : `提交回答时至少需要附带 ${min} 个文件。`),
  maxFiles: (max) => (max === 1 ? "每次回答最多只能附带 1 个文件。" : `每次回答最多只能附带 ${max} 个文件。`),
  wrongFileType: (file, expected) => `文件 ${file} 的格式不受支持（仅支持 ${expected}）。`,
  fileTooLarge: (file, limit) => `文件 ${file} 超过了 ${limit} 的大小限制。`,
  fieldRequired: (field) => `必填项：${field}。`,
  unknownField: (field) => `“${field}”不是此回答的有效字段。`,
  expectedType: (field, kind) => {
    const names: Record<ValueKind, string> = {
      boolean: "是或否",
      string: "文本",
      number: "数字",
      integer: "整数",
      list: "列表",
      object: "对象",
      null: "空值",
    };
    return field ? `${field} 必须是${names[kind]}。` : `回答必须是${names[kind]}。`;
  },
  minChars: (field, n) => (field ? `${field} 至少需要 ${n} 个字符。` : `至少需要 ${n} 个字符。`),
  maxChars: (field, n) => (field ? `${field} 最多只能有 ${n} 个字符。` : `最多只能有 ${n} 个字符。`),
  minValue: (field, n) => (field ? `${field} 不能小于 ${n}。` : `不能小于 ${n}。`),
  maxValue: (field, n) => (field ? `${field} 不能大于 ${n}。` : `不能大于 ${n}。`),
  minItems: (field, n) => (field ? `${field} 至少需要 ${n} 项。` : `至少需要 ${n} 项。`),
  maxItems: (field, n) => (field ? `${field} 最多只能有 ${n} 项。` : `最多只能有 ${n} 项。`),
  oneOf: (field, values) => (field ? `${field} 必须是以下选项之一：${values}。` : `必须是以下选项之一：${values}。`),
};

const zhHans: WorkerWords = {
  title: "任务",
  language: "语言",
  oneMoment: "请稍候…",
  signInHeading: "完成小任务赚取收益",
  signInText: "登录后回答这里出现的任务，每项任务按标明金额结算。",
  signIn: "登录以开始",
  signInClosed: "此页面未开放登录。",
  signedIn: "你已登录",
  noWorkYet: "目前还没有分配给你的任务。",
  checksAgain: "此页面会自动刷新检查。",
  cantReach: "无法加载任务",
  somethingWrong: "出错了。",
  tryingAgain: "正在重试…",
  looking: "正在查找任务…",
  noTasksNow: "当前暂无任务，有新任务时会显示在这里。",
  backToWork: "返回任务列表",

  paused: "你的工作已暂停",
  pausedText: "管理员已暂停你的账号。你已赚取的收益仍归你所有。",
  workYouCanDo: "可进行的任务",
  nothingRightNow: "当前暂无任务",
  showsWhenWork: "有可用任务时会显示在这里",
  noWorkText: "目前还没有分配给你的任务。由管理员决定任务分配，此页面会自动刷新检查。",
  startWorking: "开始工作",
  level: (n) => `信誉等级 ${n}`,
  topLevel: "最高等级",
  withdraw: "提现",
  withdrawing: "正在提现…",
  cancel: "取消",
  withdrawConfirmTitle: (sats) => `提现 ${sats}？`,
  withdrawConfirmBody: (sats, wallet) => `这将把 ${sats} 直接提现到你的 ${wallet || "Peel"} 余额。`,
  withdrawSent: (wallet) => `已转入你的 ${wallet || "Peel"} 余额。`,
  withdrawPending: (wallet) => `正在转入你的 ${wallet || "Peel"} 余额。`,
  withdrawSentLightning: "已转出。",
  withdrawPendingLightning: "正在转出。",
  withdrawOutLightning: (sats) => `${sats} 正在转出，到账后可再次提现。`,
  withdrawFailed: "提现失败，你的 sats 已退回余额。",
  withdrawOut: (sats, wallet) => `${sats} 正在转入你的 ${wallet || "Peel"} 余额，到账后可再次提现。`,
  withdrawNoAddress: "请使用 Peel 登录以提现：当前登录未提供可收款的 Sphinx 地址。",
  withdrawOff: "此服务器暂未开启提现功能。",
  withdrawCannotPay: "此服务器目前无法打款。",
  withdrawNotHere: "此服务器不提供收益提现。",
  withdrawDayLimit: "已达到今日提现上限，请明天再试。",
  withdrawBelowMin: (total) => `累计达到 ${total} 后即可提现。`,
  withdrawPaused: "此服务器的提现已暂停至明天。",
  held: "审核中",
  yourWork: "你的工作记录",
  nothingYet: "暂无记录。你完成的任务会显示在这里。",
  inProgress: "进行中",
  completed: "已完成",
  nApproved: (n) => `${n} 项已通过`,
  nUnderReview: (n) => `${n} 项审核中`,
  nSentBack: (n) => `${n} 项已退回`,
  openIn: "打开",
  letGo: "放弃",
  continue: "继续",
  letGoAsk: "要放弃此任务吗？其他人可以接手，你也可以选择其他任务。",
  keepIt: "保留",
  finishFirst: "请先完成或放弃手头的任务",
  waiting: (n) => `${n} 项待处理`,
  noneNow: "当前暂无",
  sent: "已提交",
  notPaid: "未结算",
  sentBack: "已退回",
  takenAt: (when) => `开始于 ${when}`,
  sentAt: (when) => `提交于 ${when}`,
  heldClears: (when) => `已结算 · ${when} 可提现`,
  cleared: "已结算",
  reply: "消息",
  seePictures: (n) => (n === 1 ? "查看照片" : `查看全部 ${n} 张照片`),
  seeFiles: (n) => (n === 1 ? "查看文件" : `查看全部 ${n} 个文件`),
  hide: "隐藏",

  earn: (sats) => `赚取 ${sats}`,
  payInfoLabel: "收益说明",
  payPerUnit: (pay, unit) => `每${unit}奖励 ${pay}。`,
  defaultPayUnit: "份回答",
  aTask: "为你准备的任务",
  send: "提交",
  addToSend: (short, min) => `还需添加 ${short === 1 ? (min === 1 ? "1 张照片" : "1 张照片") : `${short} 张照片`}才能提交。`,

  photo: (n) => `照片 ${n}`,
  added: (images, at, of) => (of > 1 ? `${images ? "照片" : "文件"} ${at}/${of}` : images ? "已添加照片" : "已添加文件"),
  retake: "重拍",
  remove: (images, n) => `移除${images ? "照片" : "文件"} ${n}`,
  show: (images, n) => `查看${images ? "照片" : "文件"} ${n}`,
  add: (images) => (images ? "添加照片" : "添加文件"),
  fillFrame: "请尽量填满画面，保持平整、清晰且光线充足。",
  addFile: "请添加回答所需的文件。",
  takePhoto: "拍照",
  choose: (images) => (images ? "选择照片" : "选择文件"),
  orChoose: "或从此设备选择",
  rule: (r, images, added) => {
    const noun = images ? "张照片" : "个文件";
    const many = r.min === 0 ? `最多可附 ${r.max} ${noun}（可选）` : r.min === r.max ? `需要 ${r.min} ${noun}` : `需要 ${r.min} 至 ${r.max} ${noun}`;
    return `${many}${added > 0 && r.max > 1 ? ` · 已添加 ${added}` : ""}`;
  },

  thanks: "已提交，谢谢！",
  earnedHeld: "已赚取，审核中。",
  earnedOnOk: "审核通过后即结算。如果被退回，你会看到原因，该次提交不计费。",
  answerIn: "你的回答已提交。",
  nextTask: "下一个任务",
  testSent: (n, of) => (n < of ? `已提交 ${n}/${of}` : `已提交全部 ${of} 项任务`),
  testPay: (sats) => `每答对一题奖励 ${sats}`,
  done: "完成",
  yourAnswer: "你的回答",

  onboardingHeadlinePrefix: "自由",
  onboardingHeadlineAccent: "赚取收益。",
  onboardingSubline: "边学边赚。",
  onboardingCta: "尝试你的第一个挑战",
  onboardingFootnote: "先练习，无任何承诺。",
  practiceLabel: "练习",
  testLabel: "入门任务",
  stepLearn: "学习",
  stepPractice: (done, need) => `练习 ${done}/${need}`,
  stepPracticeOpen: "练习",
  stepTest: (done, need) => `入门 ${done}/${need}`,
  stepTesting: "入门",
  stepLocked: (name) => `未解锁：请先通过“${name}”的资格审核`,
  introHeading: "如何做好此任务",
  introStartPractice: "开始练习",
  introStartWork: "明白了，开始",
  introPracticeFirst: "先做练习",
  practiceProgress: (current, total) => `练习 · 第 ${current}/${total} 题`,
  qualifyingProgress: (current, total) => `入门任务 ${current}/${total}`,
  qualifyingGeneric: "入门任务",
  practiceCorrect: "做得好！",
  practiceWrong: "这次不太对",
  practicePending: "练习已提交",
  practicePendingNote: "你的练习回答正在评分，稍后可在记录中查看结果。",
  rightAnswer: "正确答案",
  whatWeLookFor: "审核标准",
  whyLabel: "原因",
  tryAnother: "再试一题",
  takeTheTest: "开始赚取收益",
  continueToDashboard: "继续",
  goToDashboard: "前往首页",
  practicePassedBadge: "练习 · 正确",
  practiceFailedBadge: "练习 · 未通过",
  missedCheckBadge: "不正确",
  historyRightAnswer: (ans) => `正确答案：${ans}`,

  yes: "是",
  no: "否",
  submit: "提交",
  skip: "跳过",
  chooseOne: "请选择…",
  writeHere: "在此输入…",
  needsOwnUi: (problem) => `此任务类型需要专用界面：${problem}。`,
  issue: (i) =>
    i.kind === "required"
      ? `必填项：${i.fields.join("、")}`
      : `${i.field} 必须是${i.kind === "integer" ? "整数" : "数字"}`,

  refusal: makeRefusal(REFUSED_ZH_HANS, BAD_ANSWER_ZH_HANS),
};

const REFUSED_ZH_HANT: Record<string, string> = {
  not_active: "管理員決定誰可以在此完成任務。",
  not_granted: "你目前沒有此項任務的權限。由管理員決定分配。",
  limit_reached: "你已達到目前此項任務的上限，請稍後再試。",
  type_disabled: "此任務類型目前已暫停。",
  unknown_type: "此任務類型已不存在。",
  unknown_task: "此任務已不存在。",
  wrong_app: "此任務需要在另一個應用程式中完成。",
  lease_held: "你手邊已有一項任務：請先完成或放棄它。",
  no_lease: "此任務已不在你的名下。",
  lease_closed: "此任務已完成或已略過。",
  lease_expired: "此任務的作答時間已過。",
  task_closed: "此任務已關閉。",
  too_many: "請求過於頻繁，請稍等一分鐘。",
  no_file: "該檔案已不存在。",
  not_listed: "此任務無法在此清單中選擇。",
  insufficient_funds: "此項任務目前餘額不足。",
  group_done: "該任務組已提交。",
  bad_request: "請求無效，請重試。",
};

const BAD_ANSWER_ZH_HANT: BadAnswerWords = {
  required: "請填寫回答。",
  notJson: "回答格式無效。",
  tooLarge: "回答內容過大。",
  tooDeep: "回答巢狀層級過深。",
  checkUnavailable: "暫時無法驗證此回答，請稍後重試。",
  noFiles: "此任務類型不接受檔案。",
  needsFiles: (min) => (min === 1 ? "提交回答時需要附帶 1 個檔案。" : `提交回答時至少需要附帶 ${min} 個檔案。`),
  maxFiles: (max) => (max === 1 ? "每次回答最多只能附帶 1 個檔案。" : `每次回答最多只能附帶 ${max} 個檔案。`),
  wrongFileType: (file, expected) => `檔案 ${file} 的格式不受支援（僅支援 ${expected}）。`,
  fileTooLarge: (file, limit) => `檔案 ${file} 超過了 ${limit} 的大小限制。`,
  fieldRequired: (field) => `必填項：${field}。`,
  unknownField: (field) => `「${field}」不是此回答的有效欄位。`,
  expectedType: (field, kind) => {
    const names: Record<ValueKind, string> = {
      boolean: "是或否",
      string: "文字",
      number: "數字",
      integer: "整數",
      list: "清單",
      object: "物件",
      null: "空值",
    };
    return field ? `${field} 必須是${names[kind]}。` : `回答必須是${names[kind]}。`;
  },
  minChars: (field, n) => (field ? `${field} 至少需要 ${n} 個字元。` : `至少需要 ${n} 個字元。`),
  maxChars: (field, n) => (field ? `${field} 最多只能有 ${n} 個字元。` : `最多只能有 ${n} 個字元。`),
  minValue: (field, n) => (field ? `${field} 不能小於 ${n}。` : `不能小於 ${n}。`),
  maxValue: (field, n) => (field ? `${field} 不能大於 ${n}。` : `不能大於 ${n}。`),
  minItems: (field, n) => (field ? `${field} 至少需要 ${n} 項。` : `至少需要 ${n} 項。`),
  maxItems: (field, n) => (field ? `${field} 最多只能有 ${n} 項。` : `最多只能有 ${n} 項。`),
  oneOf: (field, values) => (field ? `${field} 必須是以下選項之一：${values}。` : `必須是以下選項之一：${values}。`),
};

const zhHant: WorkerWords = {
  title: "任務",
  language: "語言",
  oneMoment: "請稍候…",
  signInHeading: "完成小任務賺取收益",
  signInText: "登入後回答這裡出現的任務，每項任務按標明金額結算。",
  signIn: "登入以開始",
  signInClosed: "此頁面未開放登入。",
  signedIn: "你已登入",
  noWorkYet: "目前還沒有分配給你的任務。",
  checksAgain: "此頁面會自動重新整理檢查。",
  cantReach: "無法載入任務",
  somethingWrong: "發生錯誤。",
  tryingAgain: "正在重試…",
  looking: "正在尋找任務…",
  noTasksNow: "目前暫無任務，有新任務時會顯示在這裡。",
  backToWork: "返回任務清單",

  paused: "你的工作已暫停",
  pausedText: "管理員已暫停你的帳號。你已賺取的收益仍歸你所有。",
  workYouCanDo: "可進行的任務",
  nothingRightNow: "目前暫無任務",
  showsWhenWork: "有可用任務時會顯示在這裡",
  noWorkText: "目前還沒有分配給你的任務。由管理員決定任務分配，此頁面會自動重新整理檢查。",
  startWorking: "開始工作",
  level: (n) => `信譽等級 ${n}`,
  topLevel: "最高等級",
  withdraw: "提領",
  withdrawing: "正在提領…",
  cancel: "取消",
  withdrawConfirmTitle: (sats) => `提領 ${sats}？`,
  withdrawConfirmBody: (sats, wallet) => `這將把 ${sats} 直接提領到你的 ${wallet || "Peel"} 餘額。`,
  withdrawSent: (wallet) => `已轉入你的 ${wallet || "Peel"} 餘額。`,
  withdrawPending: (wallet) => `正在轉入你的 ${wallet || "Peel"} 餘額。`,
  withdrawSentLightning: "已轉出。",
  withdrawPendingLightning: "正在轉出。",
  withdrawOutLightning: (sats) => `${sats} 正在轉出，到帳後可再次提領。`,
  withdrawFailed: "提領失敗，你的 sats 已退回餘額。",
  withdrawOut: (sats, wallet) => `${sats} 正在轉入你的 ${wallet || "Peel"} 餘額，到帳後可再次提領。`,
  withdrawNoAddress: "請使用 Peel 登入以提領：目前登入未提供可收款的 Sphinx 地址。",
  withdrawOff: "此伺服器暫未開啟提領功能。",
  withdrawCannotPay: "此伺服器目前無法付款。",
  withdrawNotHere: "此伺服器不提供收益提領。",
  withdrawDayLimit: "已達到今日提領上限，請明天再試。",
  withdrawBelowMin: (total) => `累計達到 ${total} 後即可提領。`,
  withdrawPaused: "此伺服器的提領已暫停至明天。",
  held: "審核中",
  yourWork: "你的工作紀錄",
  nothingYet: "暫無紀錄。你完成的任務會顯示在這裡。",
  inProgress: "進行中",
  completed: "已完成",
  nApproved: (n) => `${n} 項已通過`,
  nUnderReview: (n) => `${n} 項審核中`,
  nSentBack: (n) => `${n} 項已退回`,
  openIn: "開啟",
  letGo: "放棄",
  continue: "繼續",
  letGoAsk: "要放棄此任務嗎？其他人可以接手，你也可以選擇其他任務。",
  keepIt: "保留",
  finishFirst: "請先完成或放棄手邊的任務",
  waiting: (n) => `${n} 項待處理`,
  noneNow: "目前暫無",
  sent: "已提交",
  notPaid: "未結算",
  sentBack: "已退回",
  takenAt: (when) => `開始於 ${when}`,
  sentAt: (when) => `提交於 ${when}`,
  heldClears: (when) => `已結算 · ${when} 可提領`,
  cleared: "已結算",
  reply: "訊息",
  seePictures: (n) => (n === 1 ? "檢視照片" : `檢視全部 ${n} 張照片`),
  seeFiles: (n) => (n === 1 ? "檢視檔案" : `檢視全部 ${n} 個檔案`),
  hide: "隱藏",

  earn: (sats) => `賺取 ${sats}`,
  payInfoLabel: "收益說明",
  payPerUnit: (pay, unit) => `每${unit}獎勵 ${pay}。`,
  defaultPayUnit: "份回答",
  aTask: "為你準備的任務",
  send: "提交",
  addToSend: (short, min) => `還需新增 ${short === 1 ? (min === 1 ? "1 張照片" : "1 張照片") : `${short} 張照片`}才能提交。`,

  photo: (n) => `照片 ${n}`,
  added: (images, at, of) => (of > 1 ? `${images ? "照片" : "檔案"} ${at}/${of}` : images ? "已新增照片" : "已新增檔案"),
  retake: "重拍",
  remove: (images, n) => `移除${images ? "照片" : "檔案"} ${n}`,
  show: (images, n) => `檢視${images ? "照片" : "檔案"} ${n}`,
  add: (images) => (images ? "新增照片" : "新增檔案"),
  fillFrame: "請盡量填滿畫面，保持平整、清晰且光線充足。",
  addFile: "請新增回答所需的檔案。",
  takePhoto: "拍照",
  choose: (images) => (images ? "選擇照片" : "選擇檔案"),
  orChoose: "或從此裝置選擇",
  rule: (r, images, added) => {
    const noun = images ? "張照片" : "個檔案";
    const many = r.min === 0 ? `最多可附 ${r.max} ${noun}（選填）` : r.min === r.max ? `需要 ${r.min} ${noun}` : `需要 ${r.min} 至 ${r.max} ${noun}`;
    return `${many}${added > 0 && r.max > 1 ? ` · 已新增 ${added}` : ""}`;
  },

  thanks: "已提交，謝謝！",
  earnedHeld: "已賺取，審核中。",
  earnedOnOk: "審核通過後即結算。如果被退回，你會看到原因，該次提交不計費。",
  answerIn: "你的回答已提交。",
  nextTask: "下一個任務",
  testSent: (n, of) => (n < of ? `已提交 ${n}/${of}` : `已提交全部 ${of} 項任務`),
  testPay: (sats) => `每答對一題獎勵 ${sats}`,
  done: "完成",
  yourAnswer: "你的回答",

  onboardingHeadlinePrefix: "自由",
  onboardingHeadlineAccent: "賺取收益。",
  onboardingSubline: "邊學邊賺。",
  onboardingCta: "嘗試你的第一個挑戰",
  onboardingFootnote: "先練習，無任何承諾。",
  practiceLabel: "練習",
  testLabel: "入門任務",
  stepLearn: "學習",
  stepPractice: (done, need) => `練習 ${done}/${need}`,
  stepPracticeOpen: "練習",
  stepTest: (done, need) => `入門 ${done}/${need}`,
  stepTesting: "入門",
  stepLocked: (name) => `未解鎖：請先通過「${name}」的資格審核`,
  introHeading: "如何做好此任務",
  introStartPractice: "開始練習",
  introStartWork: "明白了，開始",
  introPracticeFirst: "先做練習",
  practiceProgress: (current, total) => `練習 · 第 ${current}/${total} 題`,
  qualifyingProgress: (current, total) => `入門任務 ${current}/${total}`,
  qualifyingGeneric: "入門任務",
  practiceCorrect: "做得好！",
  practiceWrong: "這次不太對",
  practicePending: "練習已提交",
  practicePendingNote: "你的練習回答正在評分，稍後可在紀錄中查看結果。",
  rightAnswer: "正確答案",
  whatWeLookFor: "審核標準",
  whyLabel: "原因",
  tryAnother: "再試一題",
  takeTheTest: "開始賺取收益",
  continueToDashboard: "繼續",
  goToDashboard: "前往首頁",
  practicePassedBadge: "練習 · 正確",
  practiceFailedBadge: "練習 · 未通過",
  missedCheckBadge: "不正確",
  historyRightAnswer: (ans) => `正確答案：${ans}`,

  yes: "是",
  no: "否",
  submit: "提交",
  skip: "略過",
  chooseOne: "請選擇…",
  writeHere: "在此輸入…",
  needsOwnUi: (problem) => `此任務類型需要專用介面：${problem}。`,
  issue: (i) =>
    i.kind === "required"
      ? `必填項：${i.fields.join("、")}`
      : `${i.field} 必須是${i.kind === "integer" ? "整數" : "數字"}`,

  refusal: makeRefusal(REFUSED_ZH_HANT, BAD_ANSWER_ZH_HANT),
};

/** Every language strut speaks, each whole: one left out fails tsc. */
export const WORKER_WORDS = { en, es, de, "zh-Hans": zhHans, "zh-Hant": zhHant } satisfies Record<Lang, WorkerWords>;
