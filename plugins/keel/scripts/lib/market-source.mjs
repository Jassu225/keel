// market-source.mjs — where a plugin marketplace comes from (docs/app-neutral-setup-plan.md, "Step 5b"):
// a stored source ({ source: 'github', repo } or { source: 'git', url }, Claude Code's own shape) as what
// `claude plugin marketplace add` gets, and as the URLs Keel's own clone tries. Only git and GitHub
// sources: a folder is a path on another Mac. The value may come from the shared store, and becomes a git
// argument: nothing that starts with `-`, no other transport (ext::, file://, a local path).
// Pure, Node built-ins only (keel-copies.mjs runs before any npm ci).

const REPO_RE = /^[A-Za-z0-9_][\w.-]*\/\.?[A-Za-z0-9_][\w.-]*$/;
const HTTPS_RE = /^https:\/\/[A-Za-z0-9][^\s]*$/;
const GITHUB_SSH_RE = /^(?:ssh:\/\/)?git@github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;
const SSH_RE = /^(?:ssh:\/\/)?[A-Za-z0-9_][\w.-]*@[A-Za-z0-9][\w.-]*[:/][^\s-][^\s]*$/;
const GITHUB_HTTPS_RE = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The argument for `claude plugin marketplace add`, and an HTTPS form to try when an SSH one fails; null for
 * a source Keel doesn't use without a person.
 * @param {unknown} source @returns {{ arg: string, https: string | null } | null}
 */
export function marketplaceArg(source) {
  if (!isObj(source)) return null;
  if (source.source === 'github' && typeof source.repo === 'string' && REPO_RE.test(source.repo)) return { arg: source.repo, https: null };
  if (source.source === 'git' && typeof source.url === 'string') {
    const url = source.url;
    if (HTTPS_RE.test(url)) return { arg: url, https: null };
    const ssh = GITHUB_SSH_RE.exec(url);
    if (ssh) return { arg: url, https: `https://github.com/${ssh[1]}/${ssh[2]}.git` };
    if (SSH_RE.test(url)) return { arg: url, https: null };
  }
  return null;
}

/** The URL Keel's own clone has as its `origin` (HTTPS where there is one), or null. @param {unknown} source @returns {string | null} */
export function cloneUrl(source) {
  const a = marketplaceArg(source);
  if (!a) return null;
  return a.https ?? (REPO_RE.test(a.arg) ? `https://github.com/${a.arg}.git` : a.arg);
}

/** A text with the sign-in of any https URL in it left out. @param {string} text */
export const withoutSignIn = (text) => text.replace(/(https?:\/\/)[^/\s@]+@/g, '$1');

/** What a person typed (`owner/repo` or a git URL) as a source, or null. A URL with a sign-in in it is refused: the
 * source goes to every Mac through the shared store. @param {string} text @returns {Record<string, string> | null} */
export function sourceFromText(text) {
  const s = REPO_RE.test(text) ? { source: 'github', repo: text } : { source: 'git', url: text };
  return marketplaceArg(s) && withoutSignIn(text) === text ? s : null;
}

/** One name for one repository, whatever way its URL is written. @param {string} url */
export function repoKey(url) {
  const m = GITHUB_HTTPS_RE.exec(url) ?? GITHUB_SSH_RE.exec(url);
  return m ? `github.com/${m[1]}/${m[2]}`.toLowerCase() : url.replace(/\/+$/, '').replace(/\.git$/, '');
}

/**
 * The ways to reach `url`, in order: as this Mac's git config has it; for github.com, with gh's sign-in alone
 * (the person's other helpers left out: git stores a sign-in through every helper, so gh's token would land
 * in the Keychain), then SSH. `args` go before the git command.
 * @param {string} url @param {string | null} gh the gh command's path
 * @returns {{ how: string, url: string, args: string[] }[]}
 */
export function urlTries(url, gh) {
  const out = [{ how: /^https:/.test(url) ? 'HTTPS' : 'git', url, args: /** @type {string[]} */ ([]) }];
  const m = GITHUB_HTTPS_RE.exec(url);
  if (!m) return out;
  if (gh) {
    const helper = `!'${gh.replace(/'/g, `'\\''`)}' auth git-credential`;
    out.push({ how: 'HTTPS with gh', url, args: ['-c', 'credential.helper=', '-c', 'credential.https://github.com.helper=', '-c', `credential.https://github.com.helper=${helper}`] });
  }
  out.push({ how: 'SSH', url: `git@github.com:${m[1]}/${m[2]}.git`, args: [] });
  return out;
}
