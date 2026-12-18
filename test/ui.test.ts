import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import { setTimeout } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import test from "node:test";
import type { TestContext } from "node:test";
import { createHookFilter } from "../src/hook-output.ts";
import { createUi } from "../src/ui.ts";
import { GenerationAborted } from "../src/generate.ts";
import { InteractionError } from "../src/review.ts";

function terminal(t: TestContext, plain = false) {
  let text = "";
  const chunks: string[] = [];
  const modes: boolean[] = [];
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(enabled: boolean) {
      this.isRaw = enabled;
      modes.push(enabled);
    },
  });
  const output = Object.assign(
    new Writable({
      write(chunk, _encoding, callback) {
        const value = chunk.toString();
        chunks.push(value);
        text += value;
        callback();
      },
    }),
    { columns: 80 },
  );
  t.after(() => {
    input.destroy();
    output.destroy();
  });
  return {
    input,
    output,
    chunks,
    modes,
    text: () => text,
    ui: createUi({ plain, input, output, errorOutput: output }),
  };
}

test(
  "Confirm is initially selected; Enter accepts it and arrow keys select the other actions",
  { timeout: 5_000 },
  async (t) => {
    for (const [keys, expected] of [
      ["\r", "confirm"],
      ["\x1b[B\r", "edit"],
      ["\x1b[B\x1b[B\r", "regenerate"],
      ["\x1b[B\x1b[B\x1b[B\r", "cancel"],
    ]) {
      const view = terminal(t);
      const result = view.ui.prompt();
      const initial = stripVTControlCharacters(view.text());
      assert.match(initial, /○  Accept this commit message\?/);
      assert.match(initial, /● Confirm \(Create the commit\)/);
      view.input.write(keys);
      assert.equal(await result, expected);
      const text = stripVTControlCharacters(view.text());
      const label = expected!.charAt(0).toUpperCase() + expected!.slice(1);
      assert.ok(text.endsWith(`│  ${label}\n`));
      assert.doesNotMatch(text, /[◇◆❯]/);
      assert.equal(
        view.modes.at(-1),
        false,
        "restore terminal mode before starting an editor or Git",
      );
      assert.equal(view.input.listenerCount("keypress"), 0);
    }
  },
);

test("wrapped menu instructions keep the timeline guide on each row", async (t) => {
  const view = terminal(t);
  view.output.columns = 22;
  const result = view.ui.prompt();
  const initial = stripVTControlCharacters(view.text());
  view.input.write("\x03");
  assert.equal(await result, null);
  assert.match(initial, /│  ↑\/↓ to navigate • *\n│  Enter: confirm/);
});

test(
  "Ctrl-C, Ctrl-D, Escape, and EOF cancel and restore terminal mode",
  { timeout: 5_000 },
  async (t) => {
    for (const key of ["\x03", "\x04", "\x1b", null]) {
      const view = terminal(t);
      const result = view.ui.prompt();
      if (key === null) view.input.end();
      else view.input.write(key);
      assert.equal(await result, null);
      view.ui.cancel();
      const ending = "│  Cancelled\n│\n○  No commit was created.\n\n";
      assert.equal(
        stripVTControlCharacters(view.text()).slice(-ending.length),
        ending,
        `cancellation ending for ${JSON.stringify(key ?? "EOF")}`,
      );
      assert.equal(view.modes.at(-1), false);
      assert.equal(view.input.listenerCount("keypress"), 0);
    }
  },
);

test(
  "plain prompts keep typed shortcuts, empty cancellation, and EOF",
  { timeout: 5_000 },
  async (t) => {
    for (const answer of ["c", "e", "r", "q", "", null]) {
      const view = terminal(t, true);
      const result = view.ui.prompt();
      if (answer === null) view.input.end();
      else view.input.write(`${answer}\n`);
      assert.equal(await result, answer);
      assert.equal(view.modes.length, 0);
      assert.equal(view.text().includes("\x1b"), false);
    }
  },
);

test(
  "secret review defaults to Abort and shows the provider before Continue is selected",
  { timeout: 5_000 },
  async (t) => {
    for (const provider of ["openai", "anthropic"] as const) {
      for (const keys of ["\r", "\x1b[B\r", "\x03", "\x04", "\x1b", null]) {
        const view = terminal(t);
        const result = view.ui.confirmSecrets(provider);
        const initial = stripVTControlCharacters(view.text());
        assert.match(initial, /● Abort/);
        assert.ok(
          initial.includes(
            `○ Continue (Send to ${provider === "openai" ? "OpenAI" : "Anthropic"})`,
          ),
        );
        if (keys === null) view.input.end();
        else view.input.write(keys);
        assert.equal(await result, keys === "\x1b[B\r");
        assert.equal(view.input.isRaw, false);
        assert.equal(view.input.listenerCount("keypress"), 0);
      }
    }
  },
);

test(
  "API key input stays hidden during editing and after submission in both display modes",
  { timeout: 5_000 },
  async (t) => {
    for (const plain of [false, true]) {
      for (const provider of ["openai", "anthropic"] as const) {
        const view = terminal(t, plain);
        const result = view.ui.apiKey(provider);
        assert.equal(view.input.isRaw, true);
        assert.ok(
          view
            .text()
            .includes(`${provider === "openai" ? "OpenAI" : "Anthropic"} API key (input hidden)`),
        );
        const initial = view.text();
        view.input.write("discard-this-value");
        view.input.write("\x15"); // Clear the line, then edit a typo with Backspace.
        view.input.write("  test-private-keyx\x7f  ");
        assert.equal(view.text(), initial, "no key or key length is rendered while editing");
        view.input.write("\r");
        assert.equal(await result, "test-private-key");
        assert.doesNotMatch(view.text(), /test-private-key|discard-this-value/);
        if (plain) assert.equal(view.text().includes("\x1b"), false);
        assert.equal(view.input.isRaw, false);
        assert.equal(view.input.isPaused(), true);
        assert.equal(view.input.listenerCount("keypress"), 0);
        assert.equal(view.output.listenerCount("resize"), 0);
      }
    }
  },
);

test(
  "empty input, cancellation, EOF, and signals never return a partially entered API key",
  { timeout: 5_000 },
  async (t) => {
    const signals = ["SIGINT", "SIGTERM"] as const;
    const before = signals.map((signal) => process.listenerCount(signal));
    for (const plain of [false, true]) {
      for (const action of ["empty", "whitespace", "\x03", "\x04", "\x1b", "eof", ...signals]) {
        const view = terminal(t, plain);
        const result = view.ui.apiKey("openai");
        if (action === "empty") view.input.write("\r");
        else if (action === "whitespace") view.input.write("   \r");
        else {
          view.input.write("test-partial-key");
          if (action === "eof") view.input.end();
          else if (action === "SIGINT" || action === "SIGTERM") process.emit(action);
          else view.input.write(action);
        }
        assert.equal(await result, null);
        assert.doesNotMatch(view.text(), /test-partial-key/);
        view.ui.cancel();
        if (!plain) {
          const ending = "│  Cancelled\n│\n○  No commit was created.\n\n";
          assert.equal(
            stripVTControlCharacters(view.text()).slice(-ending.length),
            ending,
            `API key cancellation ending for ${JSON.stringify(action)}`,
          );
        }
        assert.equal(view.input.isRaw, false);
        assert.equal(view.input.listenerCount("keypress"), 0);
        assert.equal(view.output.listenerCount("resize"), 0);
        assert.deepEqual(
          signals.map((signal) => process.listenerCount(signal)),
          before,
        );
      }
    }
  },
);

test("API key input refuses terminals where echo cannot be disabled and restores an existing raw mode", async (t) => {
  const unsupported = terminal(t, true);
  Object.defineProperty(unsupported.input, "setRawMode", { value: undefined });
  await assert.rejects(unsupported.ui.apiKey("openai"), InteractionError);
  assert.equal(unsupported.text(), "");
  const raw = terminal(t);
  raw.input.isRaw = true;
  const pending = raw.ui.apiKey("openai");
  raw.input.write("\r");
  assert.equal(await pending, null);
  assert.equal(raw.input.isRaw, true);
});

test(
  "plain secret review accepts only an explicit continue and otherwise aborts",
  { timeout: 5_000 },
  async (t) => {
    for (const answer of ["", "a", "abort", "c", "continue", " CONTINUE ", "yes", null]) {
      const view = terminal(t, true);
      const result = view.ui.confirmSecrets("anthropic");
      assert.match(view.text(), /Send to Anthropic; default: abort/);
      if (answer === null) view.input.end();
      else view.input.write(`${answer}\n`);
      assert.equal(await result, ["c", "continue"].includes(answer?.trim().toLowerCase() ?? ""));
      assert.equal(view.modes.length, 0);
      assert.equal(view.text().includes("\x1b"), false);
    }
  },
);

test(
  "progress pauses for secret review, excludes user wait time, and cleans up on Abort or Continue",
  { timeout: 5_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let clock = 0;
    t.mock.method(performance, "now", () => clock);
    const signals = ["SIGINT", "SIGTERM", "exit"] as const;
    const listeners = signals.map((signal) => process.listenerCount(signal));
    for (const proceed of [false, true]) {
      clock = 0;
      const view = terminal(t);
      const pending = view.ui.progress(
        "Analyzing staged changes",
        "Analyzed by model",
        async (pause) => {
          clock = 1_000;
          await pause(async () => {
            if (!(await view.ui.confirmSecrets("openai"))) throw new GenerationAborted();
          });
          clock += 2_000;
          return "candidate";
        },
      );
      const pausedOutput = view.text();
      t.mock.timers.tick(800);
      clock += 10_000;
      assert.equal(view.text(), pausedOutput, "spinner must not overwrite the menu");
      assert.equal(
        view.output.listenerCount("resize"),
        1,
        "only the menu owns resize while paused",
      );
      assert.match(stripVTControlCharacters(pausedOutput), /Generation paused after 1\.0s/);
      view.input.write(proceed ? "\x1b[B\r" : "\r");
      if (proceed) {
        assert.equal(await pending, "candidate");
        assert.match(stripVTControlCharacters(view.text()), /Analyzed by model in 3\.0s/);
      } else {
        await assert.rejects(pending, GenerationAborted);
        assert.doesNotMatch(
          stripVTControlCharacters(view.text()),
          /Analyzed by model|Generation failed/,
        );
      }
      const finalOutput = view.text();
      t.mock.timers.tick(800);
      assert.equal(view.text(), finalOutput);
      assert.equal(view.input.isRaw, false);
      assert.equal(view.input.listenerCount("keypress"), 0);
      assert.equal(view.output.listenerCount("resize"), 0);
      assert.deepEqual(
        signals.map((signal) => process.listenerCount(signal)),
        listeners,
      );
    }
  },
);

test("file listings preserve Unicode and escape unsafe filename bytes", (t) => {
  const view = terminal(t, true);
  view.ui.files([
    Buffer.from("src/日本語.ts"),
    Buffer.from("newline\n\x1b[2J\u202efile.txt"),
    Buffer.from([0xff, 0x1b]),
  ]);
  assert.match(view.text(), /^Detected 3 staged files\n/);
  assert.match(view.text(), /src\/日本語\.ts/);
  assert.ok(view.text().includes('"newline\\n\\u001b[2J\\u{202e}file.txt"'));
  assert.ok(view.text().includes('"\\xff\\x1b"'));
  assert.equal(view.text().includes("\x1b"), false);
  assert.equal(view.text().includes("\u202e"), false);
});

test("timeline markers decorate steps without changing file names or candidate text", async (t) => {
  const view = terminal(t);
  view.ui.start();
  view.ui.files([
    Buffer.from("README◇.md"),
    Buffer.from("src/ui.ts"),
    Buffer.from("test/ui.test.ts"),
  ]);
  await view.ui.progress(
    "Generating another candidate",
    "Candidate regenerated",
    async () => undefined,
  );
  view.ui.display("docs: describe ◇ and ❯ symbols\n\nKeep their literal contents.");
  view.ui.step("Committing with Git");
  view.ui.cancel();
  const text = stripVTControlCharacters(view.text());
  assert.match(
    text,
    /^\n○  Detected 3 staged files\n│  README◇\.md\n│  src\/ui\.ts\n│  test\/ui\.test\.ts\n/,
  );
  assert.match(text, /○  Candidate regenerated in \d+\.\ds\n/);
  assert.match(text, /│\n│  docs: describe ◇ and ❯ symbols\n│\n│  Keep their literal contents\.\n/);
  assert.match(text, /│\n○  Committing with Git\n│\n○  No commit was created\.\n\n/);
});

test("the Detected heading and wrapped paths share the README timeline indentation", (t) => {
  const view = terminal(t);
  view.output.columns = 18;
  view.ui.files(
    ["README.md", "src/日本語の長いファイル名設定.ts", "docs/ss1.png"].map((path) =>
      Buffer.from(path),
    ),
  );
  const rows = stripVTControlCharacters(view.text()).trimEnd().split("\n");
  assert.deepEqual(
    rows.map((row) => row.trimEnd()),
    [
      "○  Detected 3",
      "│  staged files",
      "│  README.md",
      "│  src/日本語の長",
      "│  いファイル名設",
      "│  定.ts",
      "│  docs/ss1.png",
    ],
  );
});

test("wrapped file names and analysis results align with the timeline text", async (t) => {
  const view = terminal(t);
  view.output.columns = 25;
  view.ui.files([Buffer.from("日本語日本語日本語日本語.md")]);
  assert.equal(
    stripVTControlCharacters(view.text()),
    "○  Detected 1 staged file\n│  日本語日本語日本語日本\n│  語.md\n",
  );

  const model = "a".repeat(30);
  await view.ui.progress("Analyzing staged changes", `Analyzed by ${model}`, async () => undefined);
  const lines = stripVTControlCharacters(view.chunks.at(-1)!).trimEnd().split("\n");
  assert.ok(lines[0]!.startsWith("○  Analyzed by"));
  assert.ok(lines.slice(1).every((line) => line.startsWith("│  ")));
  assert.ok(lines.every((line) => line.length <= view.output.columns));
  assert.match(lines.map((line) => line.slice(3)).join(""), /^Analyzed by a{30} in \d+\.\ds$/);
});

test("candidate preview keeps wrapped rows aligned at the current terminal width", (t) => {
  const view = terminal(t);
  view.output.columns = 15;
  view.ui.display("feat: scroll\n\n日本語の本文です\nabcdefghijklmnop");
  assert.equal(
    stripVTControlCharacters(view.text()),
    "│\n│  feat: scroll\n│\n│  日本語の本文\n│  です\n│  abcdefghijkl\n│  mnop\n",
  );
});

test("multiline scan diagnostics keep their guide when wrapping", (t) => {
  const view = terminal(t);
  view.output.columns = 30;
  view.ui.error("Potential secrets detected.\ngithub-pat — config.txt:123 (added, staged)");
  const lines = stripVTControlCharacters(view.text()).trimEnd().split("\n");
  assert.equal(lines[1], "■  Potential secrets detected.");
  assert.ok(lines.slice(2).every((line) => line.startsWith("│  ")));
  assert.ok(lines.every((line) => line.length <= view.output.columns));
});

test("progress shows elapsed time and releases its signal handlers on success and failure", async (t) => {
  for (const fails of [false, true]) {
    const view = terminal(t);
    const signals = ["SIGINT", "SIGTERM", "exit", "uncaughtExceptionMonitor", "unhandledRejection"];
    const listeners = signals.map((signal) => process.listenerCount(signal));
    const result = view.ui.progress("Analyzing staged changes", "Changes analyzed", async () => {
      await setTimeout(100);
      if (fails) throw new Error("PRIVATE_ERROR_BODY");
      return "candidate";
    });
    if (fails) await assert.rejects(result, /PRIVATE_ERROR_BODY/);
    else assert.equal(await result, "candidate");
    assert.ok(view.text().includes("⠋"));
    const text = stripVTControlCharacters(view.text());
    assert.match(text, fails ? /Generation failed after \d+\.\ds/ : /Changes analyzed in \d+\.\ds/);
    if (!fails) assert.match(text, /○  Changes analyzed in \d+\.\ds/);
    assert.doesNotMatch(text, /[◇❯]/);
    assert.doesNotMatch(text, /PRIVATE_ERROR_BODY/);
    assert.equal(view.input.isRaw, false);
    assert.equal(view.input.isPaused(), true);
    assert.equal(view.input.listenerCount("keypress"), 0);
    assert.equal(view.output.listenerCount("resize"), 0);
    assert.ok(view.text().includes("\x1b[?25h"));
    assert.deepEqual(
      signals.map((signal) => process.listenerCount(signal)),
      listeners,
    );
  }
});

test("spinner frames leave the label visible and stop writing after completion", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const task = Promise.withResolvers<string>();
  let result: Promise<string>;
  t.after(async () => {
    task.resolve("candidate");
    await result;
  });
  const view = terminal(t);
  result = view.ui.progress("Analyzing staged changes", "Changes analyzed", () => task.promise);
  const initial = view.chunks.length;
  t.mock.timers.tick(240);
  const updates = view.chunks.slice(initial).map(stripVTControlCharacters);
  assert.equal(updates.length, 3);
  for (const update of updates) {
    assert.match(update, /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\r$/u);
  }
  assert.equal(view.text().split("Analyzing staged changes").length - 1, 1);
  for (const chunk of view.chunks.slice(initial)) {
    assert.equal(chunk.includes("\x1b[0J"), false, "do not erase the label between frames");
  }
  task.resolve("candidate");
  assert.equal(await result, "candidate");
  const finished = view.text();
  t.mock.timers.tick(240);
  assert.equal(view.text(), finished);
});

test("spinner redraws the label only on resize and keeps it within one terminal row", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const task = Promise.withResolvers<void>();
  let result: Promise<void>;
  t.after(async () => {
    task.resolve();
    await result;
  });
  const view = terminal(t);
  result = view.ui.progress("Analyzing staged changes", "Changes analyzed", () => task.promise);
  for (const columns of [16, 4, 1, 80]) {
    view.output.columns = columns;
    view.output.emit("resize");
    const label = stripVTControlCharacters(view.chunks.at(-1)!).replaceAll("\r", "");
    assert.ok([...label].length <= Math.max(1, columns - 1));
    assert.equal(label.includes("\n"), false);
    if (columns === 16) assert.ok(label.endsWith("…"));
    if (columns === 80) assert.ok(label.endsWith("Analyzing staged changes"));
    const beforeTick = view.chunks.length;
    t.mock.timers.tick(80);
    assert.equal(view.chunks.length, beforeTick + 1);
    assert.match(stripVTControlCharacters(view.chunks.at(-1)!), /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\r$/u);
  }
  task.resolve();
  await result;
});

test("spinner cancellation stops the task and restores terminal state", { timeout: 15_000 }, () => {
  for (const [action, expectedCode] of [
    ['input.write("\\x03")', 130],
    ['input.write("\\x04")', 130],
    ['input.write("\\x1b")', 130],
    ["input.end()", 130],
    ['process.kill(process.pid, "SIGINT")', 130],
    ['process.kill(process.pid, "SIGTERM")', 143],
  ] as const) {
    const source = `
import { PassThrough, Writable } from "node:stream";
import { createUi } from ${JSON.stringify(new URL("../src/ui.ts", import.meta.url).href)};
const input = Object.assign(new PassThrough(), {
  isTTY: true,
  isRaw: false,
  setRawMode(value) { this.isRaw = value; },
});
const output = Object.assign(new Writable({
  write(chunk, encoding, callback) { process.stdout.write(chunk); callback(); },
}), { columns: 80 });
process.once("exit", () => {
  process.stdout.write("\\nCLEANUP:" + JSON.stringify({
    raw: input.isRaw,
    keys: input.listenerCount("keypress"),
    resize: output.listenerCount("resize"),
    paused: input.isPaused(),
  }) + "\\n");
});
void createUi({ plain: false, input, output }).progress(
  "Analyzing staged changes", "Changes analyzed", () => new Promise(() => {}),
);
setImmediate(() => { ${action}; });
`;
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
      encoding: "utf8",
      env: { ...process.env, OPENAI_API_KEY: "" },
      timeout: 2_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, expectedCode, `${action}: ${child.stderr}`);
    assert.match(stripVTControlCharacters(child.stdout), /│\n○  No commit was created\./);
    assert.ok(child.stdout.includes("\x1b[?25h"));
    assert.ok(child.stdout.includes('CLEANUP:{"raw":false,"keys":0,"resize":0,"paused":true}'));
    assert.doesNotMatch(child.stdout, /Changes analyzed in/);
  }
});

test("Git output continues the timeline without extra gaps and preserves indentation", (t) => {
  const view = terminal(t);
  view.ui.step("Committing with Git");
  const output = view.ui.commitOutput();
  output.write("Detect hardcoded secrets...");
  assert.ok(stripVTControlCharacters(view.text()).endsWith("│  Detect hardcoded secrets..."));
  output.write("Passed\nzizmor...(no files to check)Skipped\n");
  output.write("[main (root-commit) 625f1fe] docs: add README\n");
  output.write(" 1 file changed, 1 insertion(+)\n\n");
  output.write(" create mode 100644 日本語.md");
  output.finish();
  view.ui.finish("Commit created.", true);
  assert.equal(
    stripVTControlCharacters(view.text()),
    "│\n○  Committing with Git\n" +
      "│  Detect hardcoded secrets...Passed\n│  zizmor...(no files to check)Skipped\n" +
      "│  [main (root-commit) 625f1fe] docs: add README\n" +
      "│   1 file changed, 1 insertion(+)\n│\n" +
      "│   create mode 100644 日本語.md\n│\n○  Commit created.\n\n",
  );

  const plain = terminal(t, true);
  const stream = plain.ui.commitOutput();
  stream.write("\x1b[32mchecked\x1b[m\nContinue? ");
  assert.equal(plain.text(), "checked\nContinue? ");
  assert.equal(stream.color, false);
});

test("filters split terminal commands in both modes without buffering ordinary prompts", (t) => {
  for (const plain of [false, true]) {
    const view = terminal(t, plain);
    const output = view.ui.commitOutput();
    for (const part of [
      "A\x1b[8m\x1b",
      "[2J",
      "B\x1b]0;title",
      "\x07C",
      "\x1b]8;;url",
      "\x1b",
      "\\link\x1b]8;;\x1b\\",
      "\x1bPdiscard",
      "\x1b\\D",
      "\x9dhidden\x9c",
      "\x9b2K",
      "\x1b[?25l",
      "\x1b(B",
      "\x00\b\x07\u202e\u2066",
      "\x1b[" + "1".repeat(1024),
      "m",
      "日本語\tOK? ",
    ])
      output.write(part);
    const reference = terminal(t, plain);
    reference.ui.commitOutput().write("ABClinkD日本語\tOK? ");
    assert.equal(view.text(), reference.text());
    output.finish();
  }
});

test("a large hook chunk takes one write and displays the trailing prompt immediately", (t) => {
  const view = terminal(t);
  const output = view.ui.commitOutput();
  output.write("check passed\n".repeat(1000) + "Continue? ");
  assert.equal(view.chunks.length, 1);
  assert.equal(
    stripVTControlCharacters(view.text()),
    "│  check passed\n".repeat(1000) + "│  Continue? ",
  );
  output.write("yes\n");
  output.finish();
  assert.deepEqual(view.chunks.slice(1), ["yes\n"]);
});

test("commit output preserves hook colors and split escape sequences alongside the guide", (t) => {
  const view = terminal(t);
  const output = view.ui.commitOutput();
  output.write("\x1b[38;2;10;20;30m\x1b[48;5;24m\x1b[m");
  assert.ok(view.text().includes("\x1b[38;2;10;20;30m\x1b[48;5;24m\x1b[m"));
  output.write("Checks...");
  output.write("\x1b[");
  output.write("42mPassed\x1b[m\n");
  output.write("zizmor...\x1b[46mSkipped\x1b[m\n");
  output.finish();
  assert.ok(view.text().includes("Checks...\x1b[42mPassed\x1b[m\n"));
  assert.ok(view.text().includes("zizmor...\x1b[46mSkipped\x1b[m\n"));
  assert.equal(stripVTControlCharacters(view.text()), "│  Checks...Passed\n│  zizmor...Skipped\n");
});

test("reverse video survives every chunk split without allowing other terminal commands", () => {
  const styled = "\x1b[32;7mPassed\x1b[0m \x1b[36;7mSkipped\x1b[0m \x1b[7mstatus\x1b[27m";
  const blocked = "\x1b[7J\x1b[?7h\x1b[32;7;8m\x1b[28m\x1b]0;title\x07";
  for (const input of [styled, styled + blocked]) {
    for (let i = 0; i <= input.length; i++) {
      for (const color of [true, false]) {
        const filter = createHookFilter(color);
        const actual = filter(input.slice(0, i)) + filter(input.slice(i));
        assert.equal(actual, color ? styled : "Passed Skipped status", `split at ${i}`);
      }
    }
  }
});

test("commit output handles split CRLF, carriage returns, and partial final lines", (t) => {
  const view = terminal(t);
  const output = view.ui.commitOutput();
  output.write("Checking...");
  output.write("\r");
  output.write("Passed     \r");
  output.write("\n\n日本");
  output.write("語");
  output.finish();
  output.finish();
  assert.equal(
    stripVTControlCharacters(view.text()),
    "│  Checking...\r│  Passed     \r\n│\n│  日本語\n",
  );
});

test("plain progress and output contain no cursor commands or ANSI styling", async (t) => {
  const view = terminal(t, true);
  view.ui.start();
  view.ui.files([Buffer.from("README.md")]);
  view.ui.display("feat: add documentation");
  await view.ui.progress(
    "Analyzing staged changes",
    "Analyzed by gpt-6-luna",
    async () => undefined,
  );
  view.ui.cancel();
  assert.match(view.text(), /^Detected 1 staged file\nREADME\.md\n/);
  assert.match(view.text(), /Analyzed by gpt-6-luna in \d+\.\ds/);
  assert.match(view.text(), /No commit was created\./);
  assert.equal(view.text().includes("\x1b"), false);
  assert.doesNotMatch(view.text(), /[○❯⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
});
