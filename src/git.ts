import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { withoutProviderEnv } from "./environment.ts";

export const DEFAULT_MAX_DIFF_BYTES = 1024 * 1024;

export class RepositoryError extends Error {}

interface GitContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface StagedSnapshot {
  head: string | null;
  headRef: string | null;
  tree: string;
  diff: string;
  diffBytes: number;
  files: Buffer[];
}

interface GitOptions {
  allowExitOne?: boolean;
  maxBuffer?: number;
  overflowMessage?: string;
}

function inspectionContext(cwd: string, env: NodeJS.ProcessEnv): GitContext {
  const gitEnv = withoutProviderEnv(env);
  gitEnv.GIT_OPTIONAL_LOCKS = "0";
  gitEnv.GIT_TERMINAL_PROMPT = "0";
  return { cwd, env: gitEnv };
}

function runGit(args: string[], context: GitContext, options: GitOptions = {}) {
  return new Promise<{ code: number; stdout: Buffer }>((resolve, reject) => {
    execFile(
      "git",
      ["--no-pager", ...args],
      {
        cwd: context.cwd,
        env: context.env,
        encoding: "buffer",
        maxBuffer: options.maxBuffer ?? 64 * 1024,
        timeout: 30_000,
      },
      (error, stdout) => {
        if (error === null || (options.allowExitOne && error.code === 1 && !error.killed)) {
          resolve({ code: error === null ? 0 : 1, stdout });
          return;
        }

        let message = `Git ${args[0]} failed. Run git status to inspect the repository.`;
        if (error.code === "ENOENT") {
          message = "Git was not found on PATH.";
        } else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          message = options.overflowMessage ?? "Git output exceeded the inspection limit.";
        } else if (error.killed) {
          message = "Git did not finish within 30 seconds.";
        }
        // Git's stderr can contain file contents and terminal control characters.
        reject(new RepositoryError(message));
      },
    );
  });
}

async function readIndexTree(context: GitContext) {
  try {
    // write-tree requires a fully merged index. Only read the index again to
    // distinguish conflicts from other failures, never to accept a failed write.
    const { stdout } = await runGit(["write-tree"], context);
    return stdout.toString("utf8").trim();
  } catch (error) {
    const message = "Resolve all unmerged paths before generating a commit message.";
    const unmerged = await runGit(["ls-files", "--unmerged", "-z", "--", ":/"], context, {
      overflowMessage: message,
    });
    if (unmerged.stdout.length !== 0) throw new RepositoryError(message);
    throw error;
  }
}

async function readState(context: GitContext) {
  // rev-parse prints the work-tree flag first, even when HEAD is unborn.
  const [resolved, symbolic] = await Promise.allSettled([
    runGit(
      ["rev-parse", "--is-inside-work-tree", "--verify", "--quiet", "HEAD^{commit}"],
      context,
      { allowExitOne: true },
    ),
    runGit(["symbolic-ref", "--quiet", "HEAD"], context, { allowExitOne: true }),
  ]);
  if (resolved.status === "rejected") throw resolved.reason;
  const [inside, commit] = resolved.value.stdout.toString("utf8").trimEnd().split("\n");
  if (inside !== "true") {
    throw new RepositoryError("Run git scrivener inside a Git working tree.");
  }
  if (symbolic.status === "rejected") throw symbolic.reason;
  const headRef = symbolic.value.code === 0 ? symbolic.value.stdout.toString("utf8").trim() : null;
  const head = resolved.value.code === 0 ? commit : null;
  if (head === undefined) throw new RepositoryError("Git did not return a HEAD commit.");
  if (head === null) {
    // Only a missing branch ref is an unborn HEAD; do not conceal a broken HEAD.
    if (headRef === null) {
      throw new RepositoryError("HEAD does not resolve to a commit or an unborn branch.");
    }
    const branch = await runGit(["show-ref", "--verify", "--quiet", headRef], context, {
      allowExitOne: true,
    });
    if (branch.code !== 1) {
      throw new RepositoryError("HEAD does not resolve to a commit or an unborn branch.");
    }
  }

  const tree = await readIndexTree(context);
  return { head, headRef, tree };
}

type SnapshotOptions = Partial<GitContext> & { maxDiffBytes?: number };

export async function readStagedDiffBytes(options: SnapshotOptions = {}): Promise<number> {
  const { diff } = await inspectStagedDiff(options, false);
  return diff.length;
}

export async function readStagedSnapshot(options: SnapshotOptions = {}): Promise<StagedSnapshot> {
  const { diff, ...state } = await inspectStagedDiff(options, true);
  return { ...state, diff: diff.toString("utf8"), diffBytes: diff.length };
}

async function inspectStagedDiff(
  {
    cwd = process.cwd(),
    env = process.env,
    maxDiffBytes = DEFAULT_MAX_DIFF_BYTES,
  }: SnapshotOptions,
  includeFiles: boolean,
) {
  if (!Number.isSafeInteger(maxDiffBytes) || maxDiffBytes <= 0) {
    throw new RepositoryError("The diff limit must be a positive integer number of bytes.");
  }

  const context = inspectionContext(cwd, env);
  const before = await readState(context);
  const diffArgs = [
    "diff",
    "--cached",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-relative",
    "--ignore-submodules=none",
    // Never expand another repository's history or files into the outgoing patch.
    "--submodule=short",
  ];
  const revisions = before.head === null ? ["--"] : [before.head, "--"];
  const [patch, paths] = await Promise.allSettled([
    runGit(
      [...diffArgs, "--src-prefix=a/", "--dst-prefix=b/", "--unified=3", ...revisions],
      context,
      {
        maxBuffer: maxDiffBytes,
        overflowMessage: `The staged diff exceeds the ${maxDiffBytes}-byte limit. Stage a smaller change or explicitly increase --max-diff-bytes.`,
      },
    ),
    includeFiles
      ? runGit([...diffArgs, "--name-only", "-z", ...revisions], context, {
          maxBuffer: maxDiffBytes,
        })
      : undefined,
  ]);
  // Wait for both readers and preserve patch errors (including the size limit) first.
  if (patch.status === "rejected") throw patch.reason;
  if (paths.status === "rejected") throw paths.reason;
  const diff = patch.value.stdout;
  const after = await readState(context);
  if (
    before.head !== after.head ||
    before.headRef !== after.headRef ||
    before.tree !== after.tree
  ) {
    throw new RepositoryError("HEAD or staged contents changed while reading the diff. Try again.");
  }
  if (diff.length === 0) {
    throw new RepositoryError("No staged changes. Stage the intended changes with git add first.");
  }
  if (!isUtf8(diff)) {
    throw new RepositoryError("The staged diff contains non-UTF-8 text and cannot be processed.");
  }

  return { ...before, diff, files: paths.value ? parseStagedPaths(paths.value.stdout) : [] };
}

function parseStagedPaths(names: Buffer) {
  // Git paths are byte sequences. Keep them intact until the UI escapes them.
  const files: Buffer[] = [];
  let start = 0;
  for (let end = names.indexOf(0); end !== -1; end = names.indexOf(0, start)) {
    files.push(names.subarray(start, end));
    start = end + 1;
  }
  return files;
}

export async function assertSnapshotUnchanged(
  snapshot: Pick<StagedSnapshot, "head" | "headRef" | "tree">,
  { cwd = process.cwd(), env = process.env }: Partial<GitContext> = {},
): Promise<void> {
  const current = await readState(inspectionContext(cwd, env));
  if (
    snapshot.head !== current.head ||
    snapshot.headRef !== current.headRef ||
    snapshot.tree !== current.tree
  ) {
    throw new RepositoryError(
      "HEAD, branch, or staged contents changed. Run git scrivener again to review the new diff.",
    );
  }
}
