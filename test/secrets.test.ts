import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import {
  assertNoSecrets,
  assertSafeCommitMessage,
  parseSecretAllowances,
  SecretFindingError,
  SecretScanError,
} from "../src/secrets.ts";
import { readStagedSnapshot } from "../src/git.ts";
import { fixture } from "./fixture.ts";

function reportingScanner(t: TestContext, report: string, exitCode = 42, expectedInput?: string) {
  const repo = fixture(t, false);
  repo.write(
    "betterleaks",
    `#!${process.execPath}
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
const args = process.argv.slice(2);
assert.ok(args.includes("--report-format=template"));
assert.ok(args.includes("--report-path=-"));
assert.ok(args.includes("--redact=100"));
assert.ok(args.includes("--validation=false"));
const template = args.find((arg) => arg.startsWith("--report-template=")).split("=")[1];
assert.equal(statSync(template).mode & 0o777, 0o600);
assert.equal(statSync(process.cwd()).mode & 0o777, 0o700);
assert.equal(readFileSync(template, "utf8"), '{{range .}}{{printf "%s\\\\t%d\\\\t%d\\\\n" .RuleID .StartLine .EndLine}}{{end}}');
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const expected = ${JSON.stringify(expectedInput)};
if (expected !== undefined) assert.deepEqual(Buffer.concat(chunks), Buffer.from(expected));
process.stderr.write("PRIVATE_SCANNER_LOG");
process.stdout.write(${JSON.stringify(report)});
process.exitCode = ${exitCode};
`,
  );
  chmodSync(join(repo.cwd, "betterleaks"), 0o700);
  repo.env.PATH = `${repo.cwd}${delimiter}${repo.env.PATH ?? ""}`;
  return repo;
}

test("scanner startup failure does not leave a timer keeping the process alive", (t) => {
  const repo = fixture(t, false);
  const source = new URL("../src/secrets.ts", import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from 'node:assert/strict';
    import { assertNoSecrets } from ${JSON.stringify(source)};
    await assert.rejects(
      assertNoSecrets('ordinary text', { temporaryDirectory: process.cwd() }),
      /Could not run Betterleaks/
    );
  `,
    ],
    {
      cwd: repo.cwd,
      env: { ...repo.env, PATH: repo.cwd },
      encoding: "utf8",
      timeout: 5_000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(repo.cwd), []);
});

test("accepts ordinary text and removes its temporary directory", async (t) => {
  const repo = fixture(t, false);
  await assertNoSecrets("+add a staged-diff reader\n", {
    env: repo.env,
    temporaryDirectory: repo.cwd,
  });
  assert.deepEqual(readdirSync(repo.cwd), []);
});

test("Betterleaks distinguishes a staged .mjs variable restore from a password literal", async (t) => {
  const repo = fixture(t);
  const path = "tests/restore-env.test.mjs";
  mkdirSync(join(repo.cwd, "tests"));
  const assignment = "process.env.CREDENTIAL_PASSWORD = ";
  const contents = (value: string) =>
    "\n".repeat(312) +
    [
      "const password = process.env.CREDENTIAL_PASSWORD;",
      "t.after(() => {",
      `  ${assignment}${value};`,
      "});",
      "delete process.env.CREDENTIAL_PASSWORD;",
      "",
    ].join("\n");
  repo.write(path, contents("password"));
  repo.git(["add", path]);
  const options = { env: repo.env, temporaryDirectory: repo.cwd };
  const staged = await readStagedSnapshot({ cwd: repo.cwd, env: repo.env });
  const literal = "localDemo!6x8";
  repo.write(path, contents(JSON.stringify(literal)));
  await assertNoSecrets(staged.diff, options);

  repo.git(["add", path]);
  const changed = await readStagedSnapshot({ cwd: repo.cwd, env: repo.env });
  await assert.rejects(assertNoSecrets(changed.diff, options), (error: unknown) => {
    assert.ok(error instanceof SecretFindingError);
    assert.ok(error.message.includes(`generic-password — ${path}:315 (added, staged)`));
    assert.equal(error.message.includes(literal), false);
    return true;
  });
});

test("password filtering follows each Git path and never applies to patch metadata or messages", async (t) => {
  const repo = fixture(t, false);
  const assignment = "process.env.CREDENTIAL_PASSWORD = " + "password;";
  const diff = [
    "diff --git a/config.env b/restored.ts",
    "--- a/config.env",
    "+++ b/restored.ts",
    `@@ -10,2 +20,2 @@ ${assignment}`,
    `-${assignment}`,
    `+${assignment}`,
    ` ${assignment}`,
    "diff --git a/old.js b/pnpm-lock.yaml",
    "--- a/old.js",
    "+++ b/pnpm-lock.yaml",
    "@@ -5 +6 @@",
    `-${assignment}`,
    `+${assignment}`,
    "diff --git a/image.svg b/image.svg",
    "--- a/image.svg",
    "+++ b/image.svg",
    "@@ -0,0 +1 @@",
    `+${assignment}`,
    "",
  ].join("\n");
  const options = { env: repo.env, temporaryDirectory: repo.cwd };
  const previousCandidate = `fix: restore\n\n${assignment}`;
  await assert.rejects(
    assertNoSecrets(diff, { ...options, previousCandidate }),
    (error: unknown) => {
      assert.ok(error instanceof SecretFindingError);
      assert.match(error.message, /generic-password — config\.env:10 \(removed, HEAD\)/);
      assert.match(error.message, /generic-password — pnpm-lock\.yaml:6 \(added, staged\)/);
      assert.match(error.message, /generic-password — image\.svg:1 \(added, staged\)/);
      assert.match(error.message, /generic-password — staged diff:4 \(patch line\)/);
      assert.match(error.message, /generic-password — previous candidate:3 \(message line\)/);
      assert.doesNotMatch(error.message, /restored\.ts|old\.js|CREDENTIAL_PASSWORD/);
      return true;
    },
  );
  await assert.rejects(
    assertSafeCommitMessage(previousCandidate, repo.env, repo.cwd),
    /generic-password — commit message:3/,
  );
});

test("a failed password recheck cannot be approved as a false positive", async (t) => {
  const repo = fixture(t, false);
  repo.write(
    "betterleaks",
    `#!${process.execPath}
import { readFileSync } from "node:fs";
readFileSync(0);
if (process.argv.includes("--set-attr=path=source.mjs")) {
  process.exitCode = 1;
} else {
  process.stdout.write("generic-password\\t5\\t5\\n");
  process.exitCode = 42;
}
`,
  );
  chmodSync(join(repo.cwd, "betterleaks"), 0o700);
  repo.env.PATH = repo.cwd;
  const diff =
    "diff --git a/test.mjs b/test.mjs\n--- a/test.mjs\n+++ b/test.mjs\n@@ -0,0 +1 @@\n+test\n";
  await assert.rejects(
    assertNoSecrets(diff, { ...repo, temporaryDirectory: repo.cwd }),
    (error: unknown) => {
      assert.ok(error instanceof SecretScanError);
      assert.ok(!(error instanceof SecretFindingError));
      assert.match(error.message, /scan did not complete successfully/);
      return true;
    },
  );
});

test("preserves scanner input bytes and strips just one diff prefix after each LF", async (t) => {
  const previousCandidate = "feat: 説明\n\n+unchanged\n";
  const diff = "+日本語\r\n-😀\n  keep\n+++ b/x\n--- a/x\n\n+\n-\n \nno\r+prefix\u2028-keep\n";
  const normalized = "日本語\r\n😀\n keep\n++ b/x\n-- a/x\n\n\n\n\nno\r+prefix\u2028-keep\n";
  const repo = reportingScanner(t, "", 0, [diff, previousCandidate, normalized].join("\n"));
  await assertNoSecrets(diff, { env: repo.env, temporaryDirectory: repo.cwd, previousCandidate });
});

test("maps out-of-order, overlapping findings in both copies across a large hunk", async (t) => {
  const count = 100_000;
  const diff = [
    "diff --git a/file b/file",
    "--- /dev/null",
    "+++ b/file",
    `@@ -0,0 +1,${count} @@`,
    "+ab\n".repeat(count),
  ].join("\n");
  const last = count + 4;
  const patchLines = last + 1; // The diff ends with LF.
  const offset = patchLines + 3; // Three previous-candidate lines.
  const finalLine = offset + patchLines;
  const report =
    [
      `rule\t${offset + last - 1}\t${offset + last}`,
      `rule\t${last - 2}\t${last - 1}`,
      "rule\t5\t5",
      `rule\t${offset}\t${offset}`,
      `rule\t${finalLine}\t${finalLine}`,
    ].join("\n") + "\n";
  const repo = reportingScanner(t, report);
  await assert.rejects(
    assertNoSecrets(diff, {
      env: repo.env,
      temporaryDirectory: repo.cwd,
      previousCandidate: "feat: test\n\nbody",
    }),
    (error: unknown) => {
      assert.ok(error instanceof SecretFindingError);
      assert.deepEqual(error.message.split("\n").slice(1, -1), [
        "rule — file:1 (added, staged)",
        "rule — file:99998-100000 (added, staged)",
        "rule — previous candidate:3 (message line)",
        "rule — staged diff:100005 (patch line)",
      ]);
      return true;
    },
  );
});

test("one allowance must cover every line, even across input sections and renamed paths", async (t) => {
  const diff = "diff --git a/old b/new\n--- a/old\n+++ b/new\n@@ -1 +1 @@\n-a\n+b";
  // Include a rename, a range crossing into the empty previous candidate, and its next boundary.
  const repo = reportingScanner(t, "rename\t5\t6\nedge\t6\t8\n");
  await assert.rejects(
    assertNoSecrets(diff, {
      env: repo.env,
      temporaryDirectory: repo.cwd,
      allowSecrets: parseSecretAllowances(["rename:old", "rename:new", "edge:new"]),
    }),
    (error: unknown) => {
      assert.ok(error instanceof SecretFindingError);
      assert.match(error.message, /rename — old:1/);
      assert.match(error.message, /rename — new:1/);
      assert.match(error.message, /edge — previous candidate:1/);
      assert.match(error.message, /edge — staged diff:1/);
      return true;
    },
  );
});

test("does not pass either provider's API key to the scanner", async (t) => {
  const repo = fixture(t);
  const shell = repo.git(["var", "GIT_SHELL_PATH"]).trim();
  repo.write(
    "betterleaks",
    `#!${shell}
[ -z "\${OPENAI_API_KEY+x}" ] || exit 2
[ -z "\${ANTHROPIC_API_KEY+x}" ] || exit 2
cat > /dev/null
`,
  );
  chmodSync(join(repo.cwd, "betterleaks"), 0o700);
  const env = {
    ...repo.env,
    OPENAI_API_KEY: "test-openai-key",
    ANTHROPIC_API_KEY: "test-anthropic-key",
    PATH: `${repo.cwd}${delimiter}${repo.env.PATH ?? ""}`,
  };
  await assertNoSecrets("ordinary text\n", { env, temporaryDirectory: repo.cwd });
  assert.equal(env.OPENAI_API_KEY, "test-openai-key");
  assert.equal(env.ANTHROPIC_API_KEY, "test-anthropic-key");
});

test("uses embedded rules despite configuration overrides and inline allow comments", async (t) => {
  const repo = fixture(t, false);
  const bypass = "[allowlist]\nregexes = ['.*']\n";
  repo.write(".betterleaks.toml", bypass);
  repo.write(".gitleaks.toml", bypass);
  const token = "ghp_" + "aB3dE5gH7jK9mN2pQ4sT6vW8xY0zA1bC3dE5";
  await assert.rejects(
    assertNoSecrets(`token = "${token}" # betterleaks:allow\n`, {
      env: {
        ...repo.env,
        BETTERLEAKS_CONFIG: "/nonexistent-config",
        GITLEAKS_CONFIG: "/nonexistent-config",
        BETTERLEAKS_CONFIG_TOML: bypass,
        GITLEAKS_CONFIG_TOML: bypass,
      },
      temporaryDirectory: repo.cwd,
    }),
    /Potential secrets detected/,
  );
  assert.deepEqual(readdirSync(repo.cwd).sort(), [".betterleaks.toml", ".gitleaks.toml"]);
});

test("reports added, removed, context, and previous-candidate locations without source text", async (t) => {
  const diff = [
    "diff --git a/old name.env b/new name.env",
    "--- a/old name.env\t",
    "+++ b/new name.env\t",
    "@@ -10,3 +20,3 @@ PRIVATE_HUNK_CONTEXT",
    " PRIVATE_CONTEXT_VALUE",
    "-PRIVATE_REMOVED_VALUE",
    "+PRIVATE_ADDED_VALUE",
    " PRIVATE_OTHER_VALUE",
  ].join("\n");
  const previousCandidate = "feat: update\n\nPRIVATE_CANDIDATE_VALUE";
  const report =
    [
      "github-pat\t5\t7", // Context, removal, and addition.
      "github-pat\t16\t18", // The same lines in the normalized copy.
      "generic-api-key\t11\t11", // Previous candidate's third line.
    ].join("\n") + "\n";
  const repo = reportingScanner(t, report);
  await assert.rejects(
    assertNoSecrets(diff, { env: repo.env, temporaryDirectory: repo.cwd, previousCandidate }),
    (error: unknown) => {
      assert.ok(error instanceof SecretScanError);
      assert.match(error.message, /github-pat — old name\.env:11 \(removed, HEAD\)/);
      assert.match(error.message, /github-pat — new name\.env:21 \(added, staged\)/);
      assert.match(error.message, /github-pat — new name\.env:20 \(context, staged\)/);
      assert.match(error.message, /generic-api-key — previous candidate:3 \(message line\)/);
      assert.equal(
        error.message.split("github-pat —").length - 1,
        3,
        "deduplicate normalized findings",
      );
      assert.doesNotMatch(error.message, /PRIVATE_/);
      return true;
    },
  );
  assert.deepEqual(readdirSync(repo.cwd), ["betterleaks"]);
});

test("maps new and deleted files, multiple hunks, quoted paths, and multiline matches", async (t) => {
  const diff = [
    "diff --git a/added.txt b/added.txt",
    "--- /dev/null",
    "+++ b/added.txt",
    "@@ -0,0 +1,2 @@",
    "+PRIVATE_FIRST",
    "+PRIVATE_SECOND",
    'diff --git "a/deleted\\nfile.txt" "b/deleted\\nfile.txt"',
    '--- "a/deleted\\nfile.txt"',
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "--- PRIVATE_REMOVAL",
    "\\ No newline at end of file",
    "diff --git a/config.txt b/config.txt",
    "--- a/config.txt",
    "+++ b/config.txt",
    "@@ -2 +2 @@",
    "-PRIVATE_BEFORE",
    "+PRIVATE_AFTER",
    "@@ -20,0 +21 @@",
    "+PRIVATE_LATER",
    "",
  ].join("\n");
  const repo = reportingScanner(t, "private-key\t5\t6\nprivate-key\t11\t11\nprivate-key\t20\t20\n");
  await assert.rejects(
    assertNoSecrets(diff, { env: repo.env, temporaryDirectory: repo.cwd }),
    (error: unknown) => {
      assert.ok(error instanceof SecretScanError);
      assert.match(error.message, /private-key — added\.txt:1-2 \(added, staged\)/);
      assert.ok(error.message.includes('private-key — "deleted\\nfile.txt":1 (removed, HEAD)'));
      assert.match(error.message, /private-key — config\.txt:21 \(added, staged\)/);
      assert.doesNotMatch(error.message, /PRIVATE_/);
      return true;
    },
  );
});

test("escapes filename controls and identifies patch metadata without echoing it", async (t) => {
  const diff = [
    "diff --git a/file b/file",
    "--- a/file\u202e.txt",
    "+++ b/file\u202e.txt",
    "@@ -0,0 +1 @@ PRIVATE_HEADER",
    "+PRIVATE_CONTENT",
  ].join("\n");
  const repo = reportingScanner(t, "generic-api-key\t4\t5\n");
  await assert.rejects(
    assertNoSecrets(diff, { env: repo.env, temporaryDirectory: repo.cwd }),
    (error: unknown) => {
      assert.ok(error instanceof SecretScanError);
      assert.match(error.message, /staged diff:4 \(patch line\)/);
      assert.ok(error.message.includes("file\\u{202e}.txt:1 (added, staged)"));
      assert.equal(error.message.includes("\u202e"), false);
      assert.doesNotMatch(error.message, /PRIVATE_/);
      return true;
    },
  );
});

test("invalid, missing, oversized, and unsuccessful reports still block without exposing output", async (t) => {
  for (const [report, exitCode] of [
    ["", 42],
    ["PRIVATE_REPORT\n", 42],
    ["github-pat\t1\t1", 42],
    ["github-pat\t0\t1\n", 42],
    ["github-pat\t1\t999\n", 42],
    ["github-pat\t2\t1\n", 42],
    ["github-pat\u001b[2J\t1\t1\n", 42],
    ["PRIVATE_REPORT".repeat(30_000), 42],
    ["github-pat\t1\t1\n", 0],
    ["github-pat\t1\t1\n", 2],
  ] as const) {
    const repo = reportingScanner(t, report, exitCode);
    await assert.rejects(
      assertNoSecrets("PRIVATE_SOURCE", { env: repo.env, temporaryDirectory: repo.cwd }),
      (error: unknown) => {
        assert.ok(error instanceof SecretScanError);
        assert.equal(
          error instanceof SecretFindingError,
          false,
          "invalid reports cannot be approved",
        );
        assert.match(error.message, /No request was made/);
        assert.match(
          error.message,
          exitCode === 42 ? /locations are unavailable/ : /did not complete/,
        );
        assert.doesNotMatch(error.message, /PRIVATE_/);
        assert.equal(error.message.includes("\x1b"), false);
        return true;
      },
    );
    assert.deepEqual(readdirSync(repo.cwd), ["betterleaks"]);
  }
});

test("allowance options require exact repository-relative paths without echoing invalid input", () => {
  assert.deepEqual(
    parseSecretAllowances([
      "generic-password:pnpm-lock.yaml",
      "github-pat:dir/literal'$(touch unexpected):日本語.txt",
      "generic-password:*.yaml",
    ]),
    [
      { rule: "generic-password", path: "pnpm-lock.yaml" },
      { rule: "github-pat", path: "dir/literal'$(touch unexpected):日本語.txt" },
      { rule: "generic-password", path: "*.yaml" },
    ],
  );
  for (const value of [
    "PRIVATE_INPUT",
    ":PRIVATE_INPUT",
    "bad rule:PRIVATE_INPUT",
    "rule:",
    "rule:/PRIVATE_INPUT",
    "rule:../PRIVATE_INPUT",
    "rule:./PRIVATE_INPUT",
    "rule:dir/../PRIVATE_INPUT",
    "rule:dir//PRIVATE_INPUT",
    "rule:PRIVATE_INPUT/",
    "rule:PRIVATE_INPUT\n",
    "rule:PRIVATE_INPUT\u202e",
  ]) {
    assert.throws(
      () => parseSecretAllowances([value]),
      (error: unknown) => {
        assert.ok(error instanceof SecretScanError);
        assert.match(error.message, /--allow-secret requires RULE:PATH/);
        assert.doesNotMatch(error.message, /PRIVATE_INPUT/);
        return true;
      },
    );
  }
});

test("allowances match both rule and file exactly across removed, added, and normalized lines", async (t) => {
  const diff = [
    "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml",
    "--- a/pnpm-lock.yaml",
    "+++ b/pnpm-lock.yaml",
    "@@ -1 +1 @@",
    "-PRIVATE_OLD",
    "+PRIVATE_NEW",
  ].join("\n");
  const repo = reportingScanner(t, "generic-password\t5\t6\ngeneric-password\t12\t13\n");
  const options = { env: repo.env, temporaryDirectory: repo.cwd };
  await assertNoSecrets(diff, {
    ...options,
    allowSecrets: parseSecretAllowances(["generic-password:pnpm-lock.yaml"]),
  });
  for (const pair of [
    "other-rule:pnpm-lock.yaml",
    "generic-password:other.yaml",
    "generic-password:PNPM-lock.yaml",
    "generic-password:*.yaml",
  ]) {
    await assert.rejects(
      assertNoSecrets(diff, {
        ...options,
        allowSecrets: parseSecretAllowances([pair]),
      }),
      SecretFindingError,
    );
  }
});

test("allowed findings do not hide another rule, file, previous candidate, or patch metadata", async (t) => {
  const diff = [
    "diff --git a/old.yaml b/new.yaml",
    "--- a/old.yaml",
    "+++ b/new.yaml",
    "@@ -1 +1 @@",
    "-PRIVATE_OLD",
    "+PRIVATE_NEW",
  ].join("\n");
  const repo = reportingScanner(
    t,
    [
      "generic-password\t5\t5",
      "generic-password\t6\t6",
      "github-pat\t6\t6",
      "generic-password\t7\t7",
      "generic-password\t4\t4",
    ].join("\n") + "\n",
  );
  await assert.rejects(
    assertNoSecrets(diff, {
      env: repo.env,
      temporaryDirectory: repo.cwd,
      previousCandidate: "feat: PRIVATE_CANDIDATE",
      allowSecrets: parseSecretAllowances(["generic-password:new.yaml"]),
    }),
    (error: unknown) => {
      assert.ok(error instanceof SecretFindingError);
      assert.doesNotMatch(error.message, /generic-password — new.yaml/);
      assert.match(error.message, /generic-password — old.yaml:1/);
      assert.match(error.message, /github-pat — new.yaml:1/);
      assert.match(error.message, /previous candidate:1/);
      assert.match(error.message, /staged diff:4/);
      assert.doesNotMatch(error.message, /PRIVATE_/);
      return true;
    },
  );
});

test("exact allowances decode Git quoted UTF-8 bytes and literal quotes and backslashes", async (t) => {
  const repo = fixture(t);
  for (const name of ["日本語.txt", 'quote"file.txt', "back\\slash.txt", "space file.txt"]) {
    const token = "ghp_" + "aB3dE5gH7jK9mN2pQ4sT6vW8xY0zA1bC3dE5";
    repo.write(name, `${token}\n`);
    repo.git(["add", "--", name]);
  }
  const snapshot = await readStagedSnapshot({ cwd: repo.cwd, env: repo.env });
  await assertNoSecrets(snapshot.diff, {
    env: repo.env,
    temporaryDirectory: repo.cwd,
    allowSecrets: parseSecretAllowances(
      snapshot.files.map((file) => `github-pat:${file.toString("utf8")}`),
    ),
  });
});

test("limits displayed locations and explicitly reports omitted entries", async (t) => {
  const report = Array.from({ length: 22 }, (_value, index) => `rule-${index}\t1\t1\n`).join("");
  const repo = reportingScanner(t, report);
  await assert.rejects(
    assertNoSecrets("PRIVATE_SOURCE", { env: repo.env, temporaryDirectory: repo.cwd }),
    (error: unknown) => {
      assert.ok(error instanceof SecretScanError);
      assert.equal(error.message.split("(patch line)").length - 1, 20);
      assert.match(error.message, /2 more locations omitted/);
      return true;
    },
  );
});

test("real scanner reports staged line numbers past input chunks despite later working-tree edits", async (t) => {
  const repo = fixture(t);
  const token = "ghp_" + "aB3dE5gH7jK9mN2pQ4sT6vW8xY0zA1bC3dE5";
  repo.write("config.txt", "ordinary content\n".repeat(10_000) + `token = "${token}"\n`);
  repo.git(["add", "config.txt"]);
  const snapshot = await readStagedSnapshot({ cwd: repo.cwd, env: repo.env });
  repo.write("config.txt", "later working-tree content\n");
  const index = repo.git(["ls-files", "--stage", "-z"]);
  await assert.rejects(
    assertNoSecrets(snapshot.diff, { env: repo.env, temporaryDirectory: repo.cwd }),
    (error: unknown) => {
      assert.ok(error instanceof SecretScanError);
      assert.match(error.message, /github-pat — config\.txt:10001 \(added, staged\)/);
      assert.equal(error.message.includes(token), false);
      assert.equal(error.message.includes("token ="), false);
      return true;
    },
  );
  assert.equal(repo.git(["ls-files", "--stage", "-z"]), index);
});

test("the final scan checks only the final message and cannot authorize a partial report", async (t) => {
  const message = "feat: update 日本語\n\nPRIVATE_TEXT";
  for (const [report, code] of [
    ["", 0],
    ["rule-id\t3\t3\n", 42],
    ["broken", 42],
    ["", 2],
  ] as const) {
    const repo = reportingScanner(t, report, code, message + "\n");
    const pending = assertSafeCommitMessage(message, repo.env, repo.cwd);
    if (code === 0) await pending;
    else
      await assert.rejects(pending, (error: unknown) => {
        assert.ok(error instanceof SecretScanError);
        assert.equal(error instanceof SecretFindingError, report.startsWith("rule-id"));
        assert.match(error.message, /No commit was created/);
        assert.doesNotMatch(error.message, /PRIVATE_|broken|No request/);
        if (report.startsWith("rule-id")) assert.match(error.message, /rule-id — commit message:3/);
        return true;
      });
    assert.deepEqual(readdirSync(repo.cwd), ["betterleaks"]);
  }
});
