import { isUtf8 } from "node:buffer";
import { stdin, stdout, stderr } from "node:process";
import { createInterface, emitKeypressEvents } from "node:readline";
import type { Key } from "node:readline";
import { Writable } from "node:stream";
import type { Readable } from "node:stream";
import type { ReadStream } from "node:tty";
import { styleText } from "node:util";
import { getColumns, PasswordPrompt, SelectPrompt, wrapTextWithPrefix } from "@clack/core";
import { createHookFilter } from "./hook-output.ts";
import { InteractionError } from "./review.ts";
import {
  S_BAR,
  S_RADIO_ACTIVE,
  S_RADIO_INACTIVE,
  S_STEP_ERROR,
  SELECT_INSTRUCTIONS,
  isCancel,
  limitOptions,
  log,
  unicodeOr,
  updateSettings,
} from "@clack/prompts";

// Treat Ctrl-D as cancellation in raw-mode menus as well as line-oriented input.
updateSettings({ aliases: { "\x04": "cancel" } });

const stepSymbol = unicodeOr("○", "o");

interface Menu {
  title: string;
  initialValue: string;
  choices: { value: string; label: string; hint?: string }[];
  plainQuestion: string;
  showHints?: boolean;
}

function terminalText(input: Buffer | string): string {
  if (typeof input !== "string" && !isUtf8(input)) {
    return `"${Array.from(input, (byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join("")}"`;
  }
  const value = input.toString();
  // Escape control/format characters, including newlines, ANSI escapes, and bidi controls.
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) {
    return JSON.stringify(value).replace(
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
      (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`,
    );
  }
  return value;
}

export function createUi({
  plain = process.env.TERM === "dumb" || /^(1|true)$/i.test(process.env.ACCESSIBLE ?? ""),
  input = stdin,
  output = stdout,
  errorOutput = stderr,
}: {
  plain?: boolean;
  input?: Readable;
  output?: Writable;
  errorOutput?: Writable;
} = {}) {
  const options = { output, withGuide: true };
  const elapsed = (start: number) => `${((performance.now() - start) / 1_000).toFixed(1)}s`;

  function wrappedRows(message: string, stream = output) {
    const prefix = `${S_BAR}  `;
    if (getColumns(stream) < prefix.length + 2) return undefined;
    // Reserve the guide's width. log.message adds the colored guide to each row.
    return wrapTextWithPrefix(stream, message, prefix)
      .split("\n")
      .map((line) => line.slice(prefix.length));
  }

  function step(message: string, spacing = 1) {
    if (plain) output.write(`${message}\n`);
    else {
      log.message(wrappedRows(message) ?? message, {
        ...options,
        symbol: styleText("green", stepSymbol),
        spacing,
      });
    }
  }

  function startSpinner(label: string): () => void {
    const frames = [...unicodeOr("⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏", "|/-\\")];
    const terminalInput = input as ReadStream;
    const rawInput = terminalInput.isTTY && typeof terminalInput.setRawMode === "function";
    const wasRaw = terminalInput.isRaw ?? false;
    const wasFlowing = input.readableFlowing === true;
    let timer: ReturnType<typeof setInterval> | undefined;
    let frame = 0;
    let active = true;
    const symbol = () => styleText("magenta", frames[frame]!);

    function renderLabel() {
      // Labels are fixed English strings. Keep them on one row, leaving the last
      // column unused so the cursor stays on the spinner even in narrow terminals.
      const available = Math.max(0, getColumns(output) - 4);
      const text =
        label.length <= available
          ? label
          : available > 0
            ? `${label.slice(0, available - 1)}${unicodeOr("…", ".")}`
            : "";
      output.write(`\r\x1b[0J${symbol()}${text ? `  ${text}` : ""}\r`);
    }

    function stop() {
      if (!active) return;
      active = false;
      clearInterval(timer);
      output.off("resize", renderLabel);
      input.off("keypress", keypress);
      input.off("end", interrupt);
      input.off("close", interrupt);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
      process.off("exit", stop);
      if (rawInput) terminalInput.setRawMode(wasRaw);
      if (!wasFlowing) input.pause();
      output.write("\r\x1b[0J\x1b[?25h");
    }

    function interrupt() {
      stop();
      ui.cancel();
      // Stop the pending task as well as the animation.
      process.exit(130);
    }

    function terminate() {
      stop();
      ui.cancel();
      process.exit(143);
    }

    function keypress(_text: string | undefined, key: Key) {
      if (["\x03", "\x04", "\x1b"].includes(key.sequence ?? "")) interrupt();
    }

    try {
      process.once("exit", stop);
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", terminate);
      input.once("end", interrupt);
      input.once("close", interrupt);
      emitKeypressEvents(input);
      input.on("keypress", keypress);
      if (rawInput) terminalInput.setRawMode(true);
      input.resume();
      output.write(`${styleText("gray", S_BAR)}\n\x1b[?25l`);
      renderLabel();
      output.on("resize", renderLabel);
      timer = setInterval(() => {
        frame = (frame + 1) % frames.length;
        // Only replace the first cell; never erase or reprint the label per frame.
        output.write(`${symbol()}\r`);
      }, 80);
      return stop;
    } catch (error) {
      stop();
      throw error;
    }
  }

  const ui = {
    start() {
      if (!plain) output.write("\n");
    },
    files(paths: readonly Buffer[]) {
      const title = `Detected ${paths.length} staged ${paths.length === 1 ? "file" : "files"}`;
      const names = paths.map((path) => {
        const name = terminalText(path);
        return plain ? name : styleText("dim", name);
      });
      step([title, ...names].join("\n"), 0);
    },
    display(message: string) {
      const rows = plain ? undefined : wrappedRows(message.replaceAll("\t", "    "));
      if (rows) log.message(rows, options);
      else output.write(`\n${message}\n\n`);
    },
    error(message: string) {
      if (plain) errorOutput.write(`${message}\n`);
      else
        log.error(wrappedRows(message, errorOutput)?.join("\n") ?? message, {
          output: errorOutput,
          withGuide: true,
        });
    },
    step,
    commitOutput() {
      const filter = createHookFilter(!plain);
      const guide = styleText("gray", S_BAR);
      let atLineStart = true;
      let afterCarriageReturn = false;
      return {
        color: !plain,
        write(raw: string) {
          const chunk = filter(raw);
          if (!chunk) return;
          if (plain) {
            output.write(chunk);
            return;
          }
          // Batch only this chunk. A prompt may be waiting for input without a final newline.
          let formatted = "";
          for (const part of chunk.split(/(\r|\n)/)) {
            if (!part) continue;
            if (part === "\r") {
              formatted += "\r";
              atLineStart = true;
              afterCarriageReturn = true;
            } else if (part === "\n") {
              if (atLineStart && !afterCarriageReturn) formatted += guide;
              formatted += "\n";
              atLineStart = true;
              afterCarriageReturn = false;
            } else {
              if (atLineStart) formatted += `${guide}  `;
              formatted += part;
              atLineStart = false;
              afterCarriageReturn = false;
            }
          }
          if (formatted) output.write(formatted);
        },
        finish() {
          if (!atLineStart || afterCarriageReturn) output.write("\n");
          atLineStart = true;
          afterCarriageReturn = false;
        },
      };
    },
    finish(message: string, success = false) {
      if (plain) output.write(`${message}\n`);
      else {
        log.message(message, {
          ...options,
          symbol: styleText(success ? "green" : "gray", stepSymbol),
        });
        output.write("\n");
      }
    },
    cancel() {
      ui.finish("No commit was created.", true);
    },
    async progress<T>(
      label: string,
      completed: string,
      task: (pause: <R>(interaction: () => Promise<R>) => Promise<R>) => Promise<T>,
    ): Promise<T> {
      const started = performance.now();
      let pausedFor = 0;
      let paused = false;
      let stop = plain ? undefined : startSpinner(label);
      if (plain) output.write(`${label}...\n`);
      async function pause<R>(interaction: () => Promise<R>): Promise<R> {
        stop?.();
        stop = undefined;
        paused = true;
        step(`Generation paused after ${elapsed(started + pausedFor)}`, 0);
        const pauseStarted = performance.now();
        const result = await interaction();
        pausedFor += performance.now() - pauseStarted;
        paused = false;
        if (plain) output.write(`${label}...\n`);
        else stop = startSpinner(label);
        return result;
      }
      try {
        const result = await task(pause);
        const message = `${terminalText(completed)} in ${elapsed(started + pausedFor)}`;
        stop?.();
        step(message, 0);
        return result;
      } catch (error) {
        const message = `Generation failed after ${elapsed(started + pausedFor)}`;
        stop?.();
        if (!paused) {
          if (plain) output.write(`${message}\n`);
          else
            log.message(message, {
              ...options,
              symbol: styleText("red", S_STEP_ERROR),
              spacing: 0,
            });
        }
        throw error;
      } finally {
        stop?.();
      }
    },
    async apiKey(provider: "openai" | "anthropic"): Promise<string | null> {
      const terminalInput = input as ReadStream;
      if (!terminalInput.isTTY || typeof terminalInput.setRawMode !== "function") {
        throw new InteractionError(
          "Cannot hide API key input in this terminal. Set the provider's API key environment variable instead.",
        );
      }
      if (input.readableEnded || input.destroyed) return null;
      const providerName = provider === "openai" ? "OpenAI" : "Anthropic";
      const title = `${providerName} API key (input hidden)`;
      const wasRaw = terminalInput.isRaw ?? false;
      const wasFlowing = input.readableFlowing === true;
      // Clack still handles editing in plain mode, but none of its cursor commands are emitted.
      const muted = plain
        ? new Writable({
            write(_chunk, _encoding, done) {
              done();
            },
          })
        : undefined;
      const prompt = new PasswordPrompt({
        input,
        output: muted ?? output,
        mask: "",
        render() {
          if (plain) return "";
          const guide = styleText("gray", S_BAR);
          const heading = wrapTextWithPrefix(
            output,
            title,
            `${guide}  `,
            `${styleText("green", stepSymbol)}  `,
          );
          const status =
            this.state === "cancel" || (this.state === "submit" && !this.value?.trim())
              ? "Cancelled"
              : this.state === "submit"
                ? "Provided for this run"
                : "Enter a key, or press Enter without input to cancel.";
          // Never render userInput, value, or even the length of the credential.
          return `${guide}\n${heading}\n${wrapTextWithPrefix(output, styleText("dim", status), `${guide}  `)}`;
        },
      });
      const interrupt = () => {
        if (prompt.state === "submit" || prompt.state === "cancel") return;
        // Use the normal cancellation path: Clack's AbortSignal path skips the final render.
        input.emit("keypress", "\x03", { name: "c", sequence: "\x03", ctrl: true });
      };
      input.once("end", interrupt);
      input.once("close", interrupt);
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", interrupt);
      try {
        if (plain) output.write(`${title}: `);
        const value = await prompt.prompt();
        return isCancel(value) || !value?.trim() ? null : value.trim();
      } finally {
        input.off("end", interrupt);
        input.off("close", interrupt);
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
        terminalInput.setRawMode(wasRaw);
        if (wasFlowing) input.resume();
        else input.pause();
        muted?.destroy();
        if (plain) output.write("\n");
      }
    },
    async editBlockedMessage(): Promise<boolean> {
      const choice = await ui.prompt({
        title: "Edit the message to remove potential secrets?",
        initialValue: "cancel",
        choices: [
          { value: "cancel", label: "Cancel" },
          { value: "edit", label: "Edit" },
        ],
        plainQuestion: "[e]dit / [q]cancel (default: cancel): ",
      });
      return ["e", "edit"].includes(choice?.trim().toLowerCase() ?? "");
    },
    async confirmSecrets(provider: "openai" | "anthropic"): Promise<boolean> {
      const providerName = provider === "openai" ? "OpenAI" : "Anthropic";
      const choice = await ui.prompt({
        title: 'If false positive, select "Continue" to proceed',
        initialValue: "abort",
        choices: [
          { value: "abort", label: "Abort" },
          { value: "continue", label: "Continue", hint: `Send to ${providerName}` },
        ],
        plainQuestion: `[a]bort / [c]ontinue (Send to ${providerName}; default: abort): `,
        showHints: true,
      });
      return ["c", "continue"].includes(choice?.trim().toLowerCase() ?? "");
    },
    async prompt(
      menu: Menu = {
        title: "Accept this commit message?",
        initialValue: "confirm",
        choices: [
          { value: "confirm", label: "Confirm", hint: "Create the commit" },
          { value: "edit", label: "Edit", hint: "Open Git's editor" },
          { value: "regenerate", label: "Regenerate", hint: "Request another message" },
          { value: "cancel", label: "Cancel", hint: "Keep staged changes" },
        ],
        plainQuestion: "[c]onfirm / [e]dit / [r]egenerate / [q]cancel (default: cancel): ",
      },
    ): Promise<string | null> {
      if (input.readableEnded || input.destroyed) return null;
      if (plain) {
        return new Promise((resolve) => {
          const readline = createInterface({ input, output, terminal: false });
          let finished = false;
          function finish(answer: string | null) {
            if (finished) return;
            finished = true;
            process.off("SIGINT", interrupt);
            readline.close();
            resolve(answer);
          }
          const interrupt = () => finish(null);
          process.once("SIGINT", interrupt);
          readline.once("SIGINT", interrupt);
          readline.once("close", interrupt);
          readline.question(menu.plainQuestion, finish);
        });
      }
      // Keep Clack's input handling and customize only the rendered timeline.
      const prompt = new SelectPrompt({
        output,
        input,
        initialValue: menu.initialValue,
        options: menu.choices,
        render() {
          const guide = styleText("gray", S_BAR);
          const prefix = `${guide}  `;
          const color = this.state === "cancel" ? "red" : "green";
          const title = `${guide}\n${styleText(
            color,
            wrapTextWithPrefix(output, menu.title, `${S_BAR}  `, `${stepSymbol}  `),
          )}\n`;
          if (this.state === "submit" || this.state === "cancel") {
            const label = this.state === "cancel" ? "Cancelled" : this.options[this.cursor]!.label;
            return `${title}${wrapTextWithPrefix(output, styleText("dim", label), prefix)}`;
          }
          const instructions = SELECT_INSTRUCTIONS.join(" • ");
          const footer = [
            ...(wrappedRows(instructions) ?? [instructions]).map((line) => `${prefix}${line}`),
            guide,
          ];
          const choices = limitOptions({
            output,
            options: this.options,
            cursor: this.cursor,
            columnPadding: 3,
            rowPadding: title.split("\n").length + footer.length,
            style: (option, active) => {
              const hint =
                option.hint && (active || menu.showHints)
                  ? ` ${styleText("dim", `(${option.hint})`)}`
                  : "";
              return active
                ? `${styleText("green", S_RADIO_ACTIVE)} ${option.label}${hint}`
                : styleText("dim", `${S_RADIO_INACTIVE} ${option.label}${hint}`);
            },
          });
          return `${title}${prefix}${choices.join(`\n${prefix}`)}\n${footer.join("\n")}`;
        },
      });
      const interrupt = () => {
        if (prompt.state === "submit" || prompt.state === "cancel") return;
        // Match keyboard cancellation, including its final render and terminal cleanup.
        input.emit("keypress", "\x03", { name: "c", sequence: "\x03", ctrl: true });
      };
      input.once("end", interrupt);
      input.once("close", interrupt);
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", interrupt);
      try {
        const choice = await prompt.prompt();
        return isCancel(choice) ? null : (choice ?? null);
      } finally {
        input.off("end", interrupt);
        input.off("close", interrupt);
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
      }
    },
  };
  return ui;
}
