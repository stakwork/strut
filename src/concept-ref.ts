/**
 * A test's change taken from a pull request (plans/job-evals.md item 6):
 * "test PR #1396" is one `knowledge/test { pr }`. The change is the text of
 * the pages the pull request's `src/concepts/` files hold at its head: each
 * one it adds or edits becomes that page's new text (its parent for a new
 * one), and each it removes becomes a removal. Nothing else in the pull
 * request is tested: a change to strut's code is not a page's words.
 */
import { parseConceptFile } from "./concept-seed.js";

/** Where strut's repository keeps its pages. */
const CONCEPTS_DIR = /^src\/concepts\/(.+\.md)$/;

export interface PrRef {
  owner: string;
  repo: string;
  number: number;
}

/** One file the pull request changes, with its text at the head (and at the base, for a removed one). */
export interface PrFile {
  path: string;
  status: string;
  text?: string;
  before?: string;
}

export interface PageChange {
  concept: string;
  docs: string | null;
  description?: string;
  parent?: string;
}

/** Pure: a pull request named by its URL (`https://github.com/o/r/pull/N`) or `o/r#N`. */
export function parsePrRef(ref: string): PrRef | null {
  const m = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(ref.trim()) ?? /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(ref.trim());
  return m ? { owner: m[1]!, repo: m[2]!, number: Number(m[3]) } : null;
}

/** Pure: the page changes a pull request's files make. */
export function pageChangesOf(files: readonly PrFile[]): PageChange[] {
  const out: PageChange[] = [];
  for (const f of files) {
    const at = CONCEPTS_DIR.exec(f.path);
    if (!at) continue;
    const file = at[1]!.split("/").pop()!;
    if (f.status === "removed") {
      out.push({ concept: f.before ? parseConceptFile(file, f.before, "").name : file.replace(/\.md$/i, ""), docs: null });
      continue;
    }
    if (f.text === undefined) continue;
    const page = parseConceptFile(file, f.text, "");
    out.push({
      concept: page.name,
      docs: page.docs ?? "",
      ...(page.description ? { description: page.description } : {}),
      ...(page.parents[0] ? { parent: page.parents[0] } : {}),
    });
  }
  return out;
}

/** Read a pull request's files on GitHub, with their text: through Octokit, as github/fetch-pr does. */
export async function pageChangesOfPr(ref: PrRef, token: string | undefined): Promise<PageChange[]> {
  const { Octokit } = await import("@octokit/rest");
  const octokit = new Octokit(token ? { auth: token } : {});
  const { data: pr } = await octokit.pulls.get({ owner: ref.owner, repo: ref.repo, pull_number: ref.number });
  const listed = await octokit.paginate(octokit.pulls.listFiles, { owner: ref.owner, repo: ref.repo, pull_number: ref.number, per_page: 100 });
  const textAt = async (path: string, sha: string): Promise<string | undefined> => {
    const { data } = await octokit.repos.getContent({ owner: pr.head.repo?.owner.login ?? ref.owner, repo: pr.head.repo?.name ?? ref.repo, path, ref: sha });
    return !Array.isArray(data) && "content" in data && typeof data.content === "string" ? Buffer.from(data.content, "base64").toString("utf8") : undefined;
  };
  const files: PrFile[] = [];
  for (const f of listed) {
    if (!CONCEPTS_DIR.test(f.filename)) continue;
    if (f.status === "removed") {
      const before = await octokit.repos
        .getContent({ owner: ref.owner, repo: ref.repo, path: f.filename, ref: pr.base.sha })
        .then(({ data }) => (!Array.isArray(data) && "content" in data && typeof data.content === "string" ? Buffer.from(data.content, "base64").toString("utf8") : undefined))
        .catch(() => undefined);
      files.push({ path: f.filename, status: f.status, ...(before !== undefined ? { before } : {}) });
    } else {
      const text = await textAt(f.filename, pr.head.sha);
      files.push({ path: f.filename, status: f.status, ...(text !== undefined ? { text } : {}) });
    }
  }
  return pageChangesOf(files);
}
