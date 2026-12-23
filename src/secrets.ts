import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containsApiKey, withoutProviderEnv } from "./environment.ts";

export class SecretScanError extends Error {}
export class SecretFindingError extends SecretScanError {}

export interface SecretAllowance {
  rule: string;
  path: string;
}

export function parseSecretAllowances(values: readonly string[]): SecretAllowance[] {
  return values.map((value) => {
    const separator = value.indexOf(":");
    const rule = value.slice(0, separator);
    const path = value.slice(separator + 1);
    if (
      separator < 1 ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(rule) ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) ||
      path.split("/").some((part) => part === "" || part === "." || part === "..")
    ) {
      throw new SecretScanError(
        "--allow-secret requires RULE:PATH with an exact repository-relative file path.",
      );
    }
    return { rule, path };
  });
}

interface Finding {
  rule: string;
  start: number;
  end: number;
}

interface Location {
  path: string;
  file: Buffer | undefined;
  line: number;
  kind: string;
}

const detectionMessage = "Potential secrets detected in the data to send. No request was made.";
const reportLimit = 256 * 1024;
const displayLimit = 20;
// Bound scanner launches even if a patch introduces many different file types.
// Unchecked findings keep their original verdict.
const passwordRecheckLimit = 8;

function parseFindings(report: string, lineCount: number): Finding[] | undefined {
  // The fixed template terminates every record; a missing terminator may indicate truncation.
  if (!report.endsWith("\n")) return undefined;
  const findings: Finding[] = [];
  for (const line of report.slice(0, -1).split("\n")) {
    const match = /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})\t([0-9]+)\t([0-9]+)$/.exec(line);
    if (!match) return undefined;
    const start = Number(match[2]);
    const end = Number(match[3]);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 1 ||
      end < start ||
      end > lineCount
    ) {
      return undefined;
    }
    findings.push({ rule: match[1]!, start, end });
  }
  return findings;
}

function patchPath(
  header: string,
  prefix: "a/" | "b/",
): { path: string; file: Buffer } | undefined {
  let path = header.replace(/\t$/, "");
  let file: Buffer;
  if (path.startsWith(prefix)) {
    path = path.slice(prefix.length);
    file = Buffer.from(path);
  } else if (path.startsWith(`"${prefix}`) && path.endsWith('"')) {
    path = `"${path.slice(3)}`;
    // Decode Git's byte-oriented C quoting for exact matching, while keeping it for display.
    const quoted = path.slice(1, -1);
    const parts = quoted.match(/\\(?:[0-3][0-7]{2}|[abfnrtv\\"])|[^\\]+/g) ?? [];
    if (parts.join("") !== quoted) return undefined;
    const escapes: Record<string, string> = {
      a: "\x07",
      b: "\b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
      v: "\v",
      "\\": "\\",
      '"': '"',
    };
    file = Buffer.concat(
      parts.map((part) => {
        if (!part.startsWith("\\")) return Buffer.from(part);
        if (part.length === 4) return Buffer.from([Number.parseInt(part.slice(1), 8)]);
        return Buffer.from(escapes[part[1]!]!);
      }),
    );
  } else return undefined;
  const display = path.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`,
  );
  return { path: display, file };
}

// Betterleaks reads the original patch, the previous candidate and a second
// copy without diff prefixes. Only LF starts a new line, including after CRLF.
function scanInput(diff: string, previousCandidate: string) {
  const patchBytes = Buffer.byteLength(diff);
  const bytes = Buffer.alloc(2 * patchBytes + Buffer.byteLength(previousCandidate) + 2);
  let end = bytes.write(diff);
  bytes[end++] = 0x0a;
  end += bytes.write(previousCandidate, end);
  bytes[end++] = 0x0a;

  let patchLines = 1;
  let lineStart = true;
  for (let i = 0; i < patchBytes; i++) {
    const byte = bytes[i]!;
    // Drop exactly one ASCII space, plus or minus. Keep all line breaks and UTF-8 bytes.
    if (!lineStart || (byte !== 0x20 && byte !== 0x2b && byte !== 0x2d)) bytes[end++] = byte;
    lineStart = byte === 0x0a;
    if (lineStart) patchLines++;
  }
  return { input: bytes.subarray(0, end), patchLines };
}

function lineCount(text: string) {
  let count = 1;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) count++;
  return count;
}

// Advance the hunk counters on every line, allocating locations only for reported lines.
function createPatchReader() {
  let oldPath: ReturnType<typeof patchPath>;
  let newPath: ReturnType<typeof patchPath>;
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;

  return (line: string, capture: boolean): Location | undefined => {
    if (line.startsWith("diff --git ")) {
      oldPath = newPath = undefined;
      oldRemaining = newRemaining = 0;
    } else if (oldRemaining > 0 || newRemaining > 0) {
      // Inspect hunk prefixes before headers: a deleted line may itself begin with --.
      if (line.startsWith("-") && oldRemaining > 0) {
        oldRemaining--;
        oldLine++;
        return capture && oldPath
          ? { ...oldPath, line: oldLine - 1, kind: "removed, HEAD" }
          : undefined;
      }
      if (line.startsWith("+") && newRemaining > 0) {
        newRemaining--;
        newLine++;
        return capture && newPath
          ? { ...newPath, line: newLine - 1, kind: "added, staged" }
          : undefined;
      }
      if (line.startsWith(" ") && oldRemaining > 0 && newRemaining > 0) {
        oldRemaining--;
        newRemaining--;
        oldLine++;
        newLine++;
        return capture && newPath
          ? { ...newPath, line: newLine - 1, kind: "context, staged" }
          : undefined;
      }
      if (line.startsWith("\\")) return; // No newline at end of file.
      oldRemaining = newRemaining = 0;
    } else if (line.startsWith("--- ")) {
      oldPath = patchPath(line.slice(4), "a/");
    } else if (line.startsWith("+++ ")) {
      newPath = patchPath(line.slice(4), "b/");
    } else {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        oldLine = Number(hunk[1]);
        oldRemaining = Number(hunk[2] ?? 1);
        newLine = Number(hunk[3]);
        newRemaining = Number(hunk[4] ?? 1);
      }
    }
  };
}

type Lookup = (line: number) => Location;

function scanLocations(
  diff: string,
  patchLines: number,
  candidateLines: number,
  findings: Finding[],
): Lookup {
  // Scanner positions are one-based. Both copies of the patch share the same locations.
  const offset = patchLines + candidateLines;
  const locations = new Map<number, Location | undefined>();
  for (const { start, end } of findings) {
    for (let line = start; line <= end; line++) {
      if (line <= patchLines) locations.set(line, undefined);
      else if (line > offset) locations.set(line - offset, undefined);
    }
  }

  const advance = createPatchReader();
  let remaining = locations.size;
  let start = 0;
  for (let number = 1; remaining > 0; number++) {
    const end = diff.indexOf("\n", start);
    const capture = locations.has(number);
    const location = advance(diff.slice(start, end === -1 ? diff.length : end), capture);
    if (capture) {
      remaining--;
      locations.set(
        number,
        location ?? {
          path: "staged diff",
          file: undefined,
          line: number,
          kind: "patch line",
        },
      );
    }
    if (end === -1) break;
    start = end + 1;
  }

  return (line) => {
    if (line > patchLines && line <= offset) {
      return {
        path: "previous candidate",
        file: undefined,
        line: line - patchLines,
        kind: "message line",
      };
    }
    return locations.get(line > offset ? line - offset : line)!;
  };
}

function matchesFile(finding: Finding, lookup: Lookup, file: Buffer): boolean {
  for (let line = finding.start; line <= finding.end; line++) {
    if (!lookup(line).file?.equals(file)) return false;
  }
  return true;
}

function passwordSuffix({ rule, start, end }: Finding, lookup: Lookup): string | undefined {
  if (rule !== "generic-password" || start !== end) return;
  // Betterleaks decides which extensions denote code. Keep paths and arbitrary
  // filename bytes out of process arguments, including for Git-quoted names.
  const file = lookup(start).file;
  return file
    ?.toString("utf8")
    .match(/\.[a-z0-9]{1,16}(?:\.(?:example|sample|template))?$/i)?.[0]
    .toLowerCase();
}

function findingMessage(findings: Finding[], lookup: Lookup): string {
  const groups = new Map<string, { rule: string; location: Location; lines: Set<number> }>();
  for (const finding of findings) {
    for (let line = finding.start; line <= finding.end; line++) {
      const location = lookup(line);
      // Rule IDs and escaped display paths cannot contain NUL.
      const key = `${finding.rule}\0${location.path}\0${location.kind}`;
      let group = groups.get(key);
      if (!group) {
        group = { rule: finding.rule, location, lines: new Set() };
        groups.set(key, group);
      }
      group.lines.add(location.line);
    }
  }
  const visible: string[] = [];
  let omitted = 0;
  for (const { rule, location, lines } of groups.values()) {
    const sorted = [...lines].sort((a, b) => a - b);
    for (let index = 0; index < sorted.length; index++) {
      const start = sorted[index]!;
      let end = start;
      while (sorted[index + 1] === end + 1) end = sorted[++index]!;
      if (visible.length === displayLimit) {
        omitted++;
        continue;
      }
      const range = start === end ? String(start) : `${start}-${end}`;
      visible.push(`${rule} — ${location.path}:${range} (${location.kind})`);
    }
  }
  if (omitted) visible.push(`${omitted} more locations omitted.`);
  return [
    detectionMessage,
    ...visible,
    "Locations use staged-file, HEAD, or previous-candidate line numbers.",
  ].join("\n");
}

export async function assertNoSecrets(
  diff: string,
  {
    env = process.env,
    temporaryDirectory = tmpdir(),
    previousCandidate = "",
    allowSecrets = [],
  }: {
    env?: NodeJS.ProcessEnv;
    temporaryDirectory?: string;
    previousCandidate?: string;
    allowSecrets?: readonly SecretAllowance[];
  } = {},
): Promise<void> {
  const { input, patchLines } = scanInput(diff, previousCandidate);
  const candidateLines = lineCount(previousCandidate);
  const scanPatch = (suffix?: string) =>
    scan(input, patchLines * 2 + candidateLines, env, temporaryDirectory, "send", suffix);
  const findings = await scanPatch();
  if (!findings.length) return;
  const lookup = scanLocations(diff, patchLines, candidateLines, findings);
  const allowances = allowSecrets.map(({ rule, path }) => ({
    rule,
    file: Buffer.from(path),
  }));
  const remaining: Finding[] = [];
  const rechecks = new Map<string, Set<number>>();
  for (const finding of findings) {
    if (
      allowances.some(
        (allowance) =>
          allowance.rule === finding.rule && matchesFile(finding, lookup, allowance.file),
      )
    )
      continue;

    // stdin has one path for the entire stream. Reuse the same bytes and line
    // numbers, applying the contextual verdict only to matching file types.
    const suffix = passwordSuffix(finding, lookup);
    if (suffix) {
      let lines = rechecks.get(suffix);
      if (!lines && rechecks.size < passwordRecheckLimit) {
        lines = new Set<number>();
        for (const { rule, start, end } of await scanPatch(suffix)) {
          if (rule !== "generic-password") continue;
          for (let line = start; line <= end; line++) lines.add(line);
        }
        rechecks.set(suffix, lines);
      }
      if (lines && !lines.has(finding.start)) continue;
    }
    remaining.push(finding);
  }
  if (remaining.length === 0) return;
  throw new SecretFindingError(findingMessage(remaining, lookup));
}

// A confirmed message is a separate destination. No patch allowances or send
// approvals apply, and the scanner receives exactly the bytes written to Git.
export function assertNoMessageKey(message: string, env: NodeJS.ProcessEnv) {
  if (containsApiKey(message, env)) {
    throw new SecretScanError("The commit message contains an API key. No commit was created.");
  }
}

export async function assertSafeCommitMessage(
  message: string,
  env: NodeJS.ProcessEnv,
  temporaryDirectory: string,
) {
  assertNoMessageKey(message, env);
  const contents = message + "\n";
  const findings = await scan(
    Buffer.from(contents),
    lineCount(contents),
    env,
    temporaryDirectory,
    "commit",
  );
  if (findings.length) {
    throw new SecretFindingError(
      "Potential secrets in the commit message. No commit was created.\n" +
        findings
          .slice(0, displayLimit)
          .map(
            ({ rule, start, end }) =>
              `${rule} — commit message:${start}${end === start ? "" : "-" + end}`,
          )
          .join("\n"),
    );
  }
}

async function scan(
  input: Buffer,
  lines: number,
  env: NodeJS.ProcessEnv,
  temporaryDirectory: string,
  purpose: "send" | "commit",
  suffix?: string,
): Promise<Finding[]> {
  const stopped = purpose === "send" ? "No request was made." : "No commit was created.";
  const directory = await mkdtemp(join(temporaryDirectory, "git-scrivener-scan-"));
  try {
    const template = join(directory, "locations.tmpl");
    // Only these metadata fields cross the pipe. Source lines, matches, and secrets are excluded.
    await writeFile(
      template,
      '{{range .}}{{printf "%s\\t%d\\t%d\\n" .RuleID .StartLine .EndLine}}{{end}}',
      { mode: 0o600 },
    );
    // Ignore target-repository policy and never give the scanner our API credentials.
    const scanEnv = Object.fromEntries(
      Object.entries(withoutProviderEnv(env)).filter(
        ([key]) => !/^(?:BETTERLEAKS_|GITLEAKS_)/.test(key),
      ),
    );
    // A path must inform the password rule without skipping the whole input
    // via Betterleaks' default file prefilter (e.g. for .svg).
    scanEnv.BETTERLEAKS_CONFIG_TOML =
      (suffix ? 'prefilter = "false"\n' : "") + "[extend]\nuseDefault = true\n";

    return await new Promise<Finding[]>((resolve, reject) => {
      const child = spawn(
        "betterleaks",
        [
          "stdin",
          ...(suffix ? [`--set-attr=path=source${suffix}`] : []),
          "--no-banner",
          "--no-color",
          "--redact=100",
          "--report-format=template",
          `--report-template=${template}`,
          "--report-path=-",
          "--log-level=error",
          "--exit-code=42",
          "--ignore-gitleaks-allow",
          "--gitleaks-ignore-path=/dev/null",
          "--validation=false",
          "--max-target-megabytes=0",
          "--timeout=30",
        ],
        {
          cwd: directory,
          env: scanEnv,
          stdio: ["pipe", "pipe", "ignore"],
          // Unlike spawn's timeout, this does not keep Node alive after an ENOENT error.
          signal: AbortSignal.timeout(35_000),
          killSignal: "SIGKILL",
        },
      );
      let inputFailed = false;
      let reportBytes = 0;
      const chunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => {
        reportBytes += chunk.length;
        if (reportBytes <= reportLimit) chunks.push(chunk);
      });
      child.stdin.on("error", () => {
        inputFailed = true;
      });
      child.once("error", () => {
        reject(new SecretScanError(`Could not run Betterleaks. ${stopped}`));
      });
      child.once("close", (code, signal) => {
        if (code === 42) {
          const findings =
            reportBytes <= reportLimit && signal === null && !inputFailed
              ? parseFindings(Buffer.concat(chunks).toString("utf8"), lines)
              : undefined;
          if (!findings) {
            reject(
              new SecretScanError(
                `${purpose === "send" ? detectionMessage : stopped}\nFinding locations are unavailable because the scanner report was incomplete or invalid.`,
              ),
            );
            return;
          }
          resolve(findings);
        } else if (code !== 0 || signal !== null || inputFailed || reportBytes > 0) {
          reject(new SecretScanError(`The secret scan did not complete successfully. ${stopped}`));
        } else {
          resolve([]);
        }
      });
      child.stdin.end(input);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
