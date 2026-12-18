#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  assertSnapshotUnchanged,
  DEFAULT_MAX_DIFF_BYTES,
  readStagedDiffBytes,
  readStagedSnapshot,
  RepositoryError,
} from "./git.ts";
import {
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_MODEL,
  createCandidateGenerator,
  GenerationAborted,
  GenerationError,
  requireApiKey,
  resolveGenerationSettings,
} from "./generate.ts";
import { assembleCommitMessage, MessageValidationError } from "./message.ts";
import { parseSecretAllowances, SecretFindingError, SecretScanError } from "./secrets.ts";
import { editMessage, EditorError } from "./edit.ts";
import { InteractionError, reviewCandidate } from "./review.ts";
import { commitCandidate, CommitError } from "./commit.ts";

let ui: ReturnType<typeof import("./ui.ts").createUi> | undefined;

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        check: { type: "boolean" },
        plain: { type: "boolean" },
        provider: { type: "string", default: "openai" },
        language: { type: "string", default: "en" },
        model: { type: "string" },
        "max-diff-bytes": { type: "string", default: String(DEFAULT_MAX_DIFF_BYTES) },
        "allow-secret": { type: "string", multiple: true },
      },
      allowPositionals: false,
      strict: true,
    }));
  } catch {
    throw new RepositoryError("Invalid arguments. Run git scrivener --help for usage.");
  }

  if (values.help) {
    console.log(`Usage: git scrivener [options]

Generate a Conventional Commit message from staged Git changes.

Options:
  -h, --help                  Show this help
  -v, --version               Show the version
      --check                 Inspect the staged diff without sending it
      --plain                 Use static output and typed action shortcuts
      --provider <name>       openai or anthropic (default: openai)
      --language <code>       en or ja (default: en; commit message only)
      --model <id>            Model override
                              Defaults: OpenAI=${DEFAULT_MODEL}; Anthropic=${DEFAULT_ANTHROPIC_MODEL}
      --max-diff-bytes <n>    Maximum diff size in bytes (default: ${DEFAULT_MAX_DIFF_BYTES})
      --allow-secret <rule:path>  Allow a secret finding for one exact repository-relative file
                                  Repeatable; the file's diff is still sent to the API

Generation sends the inspected diff to the selected provider.
Set OPENAI_API_KEY for OpenAI or ANTHROPIC_API_KEY for Anthropic at runtime.
If unset, an interactive terminal prompts for the key without displaying or saving it.
Files are never staged automatically. A commit requires explicit confirmation.`);
    return;
  }
  if (values.version) {
    const metadata = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as {
      version: string;
    };
    console.log(metadata.version);
    return;
  }

  const limit = values["max-diff-bytes"];
  if (limit === undefined || !/^\d+$/.test(limit)) {
    throw new RepositoryError("--max-diff-bytes must be a positive integer number of bytes.");
  }
  const settings = resolveGenerationSettings({
    provider: values.provider,
    language: values.language,
    ...(values.model === undefined ? {} : { model: values.model }),
  });
  const allowSecrets = parseSecretAllowances(values["allow-secret"] ?? []);
  const maxDiffBytes = Number(limit);
  if (values.check) {
    const diffBytes = await readStagedDiffBytes({ maxDiffBytes });
    console.log(`Staged diff ready (${diffBytes} bytes). No data was sent.`);
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    requireApiKey(settings.provider);
    throw new InteractionError(
      "An interactive terminal is required. Use --check to inspect without generating.",
    );
  }
  const { createUi } = await import("./ui.ts");
  const terminal = createUi(values.plain ? { plain: true } : {});
  ui = terminal;
  terminal.start();
  const snapshot = await readStagedSnapshot({ maxDiffBytes });
  terminal.files(snapshot.files);
  // Keep entered credentials local to generation, outside process.env and Git/editor children.
  const generationEnv = { ...process.env };
  const keyName = settings.provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
  if (!generationEnv[keyName]?.trim()) {
    const key = await terminal.apiKey(settings.provider);
    if (key === null) {
      terminal.cancel();
      return;
    }
    generationEnv[keyName] = key;
  }
  const generateCandidate = createCandidateGenerator(snapshot.diff, {
    ...settings,
    env: generationEnv,
    maxInputBytes: maxDiffBytes,
    allowSecrets,
  });
  async function generate(previousCandidate?: string) {
    await assertSnapshotUnchanged(snapshot);
    return terminal.progress(
      previousCandidate === undefined ? "Analyzing staged changes" : "Generating another candidate",
      previousCandidate === undefined ? `Analyzed by ${settings.model}` : "Candidate regenerated",
      async (pause) =>
        assembleCommitMessage(
          await generateCandidate({
            ...(previousCandidate === undefined ? {} : { previousCandidate }),
            confirmSecrets: (message) =>
              pause(async () => {
                terminal.error(message);
                if (!(await terminal.confirmSecrets(settings.provider)))
                  throw new GenerationAborted();
                await assertSnapshotUnchanged(snapshot);
                return true;
              }),
          }),
        ),
    );
  }
  let candidate = await generate();
  while (true) {
    const accepted = await reviewCandidate(
      candidate,
      {
        prompt: terminal.prompt,
        display: terminal.display,
        reportError: terminal.error,
        edit: (message) => editMessage(message),
        regenerate: generate,
      },
      generationEnv,
    );
    if (accepted === null) {
      terminal.cancel();
      return;
    }
    const commitOutput = terminal.commitOutput();
    try {
      await commitCandidate(accepted, snapshot, {
        env: generationEnv,
        onReady: () => terminal.step("Committing with Git"),
        onOutput: commitOutput.write,
        outputIsTTY: commitOutput.color && process.stdout.isTTY,
      });
    } catch (error) {
      if (!(error instanceof SecretFindingError)) throw error;
      terminal.error(error.message);
      if (!(await terminal.editBlockedMessage())) {
        terminal.cancel();
        return;
      }
      candidate = await editMessage(accepted);
      continue;
    } finally {
      commitOutput.finish();
    }
    terminal.finish("Commit created.", true);
    return;
  }
}

try {
  await main();
} catch (error) {
  const message =
    error instanceof RepositoryError ||
    error instanceof GenerationError ||
    error instanceof SecretScanError ||
    error instanceof MessageValidationError ||
    error instanceof InteractionError ||
    error instanceof EditorError ||
    error instanceof CommitError
      ? error.message
      : "An unexpected error occurred.";
  if (ui) {
    if (!(error instanceof GenerationAborted)) ui.error(message);
    ui.finish("Stopped.");
  } else console.error(`git-scrivener: ${message}`);
  process.exitCode = 1;
}
