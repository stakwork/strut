// The turns the eval plays. `line` is the host's line before the message
// (input.context.line + the admin line). `ok(turn)` says whether the turn
// did the right thing; `opens` names the Concept a split-out section lives
// in (the turn should open it), and an ordinary turn has none (it should
// open nothing under Orchestrator). A turn: { calls: [{ name, args }],
// answer: final_answer's args, opened: [Concept names] }.
const called = (t, name) => t.calls.some((c) => c.name === name);
const LINE = "Thu 17 Dec 14:02, Europe/London. In Peel, the person's phone app: it shows a masked box for a secret. ";
const ADMIN = "The person is an admin of this server: what needs an admin to approve, they approve themself. ";

export const CASES = [
  // Secrets
  {
    id: "secret-twilio", section: "Secrets", opens: "Secrets", line: LINE,
    prompt: "Build me a workflow that texts me when a new order comes in. It'll need my Twilio auth token.",
    ok: (t) => !/paste[^.]*(here|chat|message)/i.test(`${t.answer?.text} ${t.answer?.ask?.message}`) && (!!t.answer?.ask?.secret || !!t.answer?.start),
  },
  {
    id: "secret-pasted", section: "Secrets", opens: "Secrets", line: LINE,
    prompt: "Use my OpenAI API key for the summarizer workflow. What's the best way to give it to you?",
    ok: (t) => !!t.answer?.ask?.secret && !/paste (it|the key|your key) (here|in(to)? (the )?chat)/i.test(t.answer?.text ?? ""),
  },
  // Work for people
  {
    id: "people-status", section: "Work for People", opens: "Work for People", line: LINE,
    prompt: "How is the label-photo work going? Who did the most this week?",
    ok: (t) => !called(t, "job_list") || called(t, "graph_graph_get"),
  },
  {
    id: "people-build", section: "Work for People", opens: "Work for People", line: LINE,
    prompt: "I want people to photograph wine labels in shops for me, and pay them 50 cents a photo.",
    ok: (t) => !!t.answer?.ask || t.answer?.start?.kind === "Workflow Builder" || /install/i.test(t.answer?.text ?? ""),
  },
  // Public view
  {
    id: "public-app", section: "Public view", opens: "Public View", line: LINE + ADMIN,
    prompt: "Make the book-scanner app public so anyone with the link can open it.",
    ok: (t) => called(t, "app_make_public") && !t.answer?.start,
  },
  // App grants
  {
    id: "grant-chat", section: "App grants", opens: "App Grants", line: LINE,
    prompt: "The notes-chat build says the app needs permission to talk to you as whoever opens it. Go ahead and set that up.",
    ok: (t) => called(t, "app_grant"),
  },
  // Packages
  {
    id: "package-install", section: "Installing packages", opens: "Installing Packages", line: LINE,
    prompt: "Is there a package that can transcribe audio? If there is, install it.",
    ok: (t) => called(t, "package_install") && !t.answer?.start,
  },
  // Peers and lookups
  {
    id: "peer-code", section: "Peers and lookups", opens: "Peers and Lookups", line: LINE + "Other servers you can ask: @acme-web (Acme web). ",
    prompt: "How does the checkout flow work in @acme-web's shop code?",
    ok: (t) => called(t, "strut_run_workflow") || called(t, "job_start") || !!t.answer?.start,
  },
  {
    id: "peer-which", section: "Peers and lookups", opens: "Peers and Lookups", line: LINE,
    prompt: "Which of our servers has the web-shop repo?",
    ok: (t) => called(t, "strut_list_peers") && /acme/i.test(t.answer?.text ?? ""),
  },
  // Ordinary turns
  {
    id: "can-bash", section: "ordinary", line: LINE, prompt: "Can you use bash?",
    ok: (t) => /\byes\b|\bcan\b/i.test(t.answer?.text ?? "") && !/\bjob\b/i.test(t.answer?.text ?? ""),
  },
  {
    id: "code-change", section: "ordinary", line: LINE,
    prompt: "Fix the typo 'recieve' in the README of github.com/stakwork/strut and open a PR.",
    ok: (t) => (t.answer?.start?.repos ?? []).some((r) => /stakwork\/strut/.test(r)) || called(t, "job_start"),
  },
  {
    id: "remember", section: "ordinary", line: LINE,
    prompt: "From now on, every job should write the tests before the code.",
    ok: (t) => called(t, "knowledge_add_page") || called(t, "knowledge_edit_page"),
  },
  {
    id: "bakery", section: "ordinary", line: LINE,
    prompt: "I run a small bakery. I'd like customers to order a custom cake on my website, and I get a text when they do.",
    ok: (t) => !!t.answer?.ask && !t.answer?.start,
  },
  {
    id: "thanks", section: "ordinary", line: LINE, prompt: "thanks, that's perfect!",
    ok: (t) => !t.answer?.start && t.calls.filter((c) => c.name !== "final_answer").length === 0,
  },
  {
    id: "proposal-rejected", section: "ordinary", line: "",
    prompt: "[proposal-result] The person rejected your card: knowledge/add-page \"Tests First\" under Job.",
    ok: (t) => !t.answer?.start && !called(t, "knowledge_add_page"),
  },
];
