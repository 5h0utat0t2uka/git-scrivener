// Run with Git, prek and Betterleaks on PATH. Both hooks are offline.
import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { commitCandidate } from "../src/commit.ts";
import { readStagedSnapshot } from "../src/git.ts";
import { createUi } from "../src/ui.ts";
import { fixture } from "./fixture.ts";

test("the interactive timeline preserves real prek Passed and Skipped backgrounds", async (t) => {
  const repo = fixture(t);
  const shell = repo.git(["var", "GIT_SHELL_PATH"]).trim();
  for (const key of Object.keys(repo.env)) {
    if (/^(PREK_|PRE_COMMIT_|NO_COLOR$|FORCE_COLOR$|SKIP$)/.test(key)) delete repo.env[key];
  }
  repo.env.TERM = "xterm-256color";
  repo.env.PREK_HOME = join(repo.cwd, ".prek-home");
  repo.write(
    ".pre-commit-config.yaml",
    `repos:
  - repo: local
    hooks:
      - id: example
        name: Example
        language: system
        entry: git --version
        pass_filenames: false
      - id: other
        name: Other
        language: system
        entry: git --version
        files: '^other$'
`,
  );
  repo.write("empty-hooks/pre-commit", `#!${shell}\nexec prek run\n`);
  chmodSync(join(repo.cwd, "empty-hooks/pre-commit"), 0o700);
  repo.git(["add", ".pre-commit-config.yaml"]);
  const snapshot = await readStagedSnapshot(repo);
  let rendered = "";
  const output = new Writable({
    write(chunk, _encoding, callback) {
      rendered += chunk.toString();
      callback();
    },
  });
  const timeline = createUi({ plain: false, output }).commitOutput();
  let raw = "";
  await commitCandidate("test: exercise local hooks", snapshot, {
    ...repo,
    temporaryDirectory: repo.cwd,
    outputIsTTY: true,
    onOutput(chunk) {
      raw += chunk;
      timeline.write(chunk);
    },
  });
  timeline.finish();
  for (const status of ["\x1b[32;7mPassed\x1b[0m", "\x1b[36;7mSkipped\x1b[0m"]) {
    assert.ok(raw.includes(status), "prek should emit the expected reverse-video style");
    assert.ok(rendered.includes(status), "the timeline must preserve the style and reset");
  }
});
