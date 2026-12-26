[![Nix build](https://github.com/5h0utat0t2uka/git-scrivener/actions/workflows/nix-build.yml/badge.svg)](https://github.com/5h0utat0t2uka/git-scrivener/actions/workflows/nix-build.yml)

# git-scrivener

Generate a [Conventional Commit](https://www.conventionalcommits.org/en/v1.0.0/) message from staged Git changes. Review it in your terminal and commit using your existing Git hooks and signing settings.

![Terminal session reviewing a generated commit message](./docs/ss0.png)  

![Terminal session reviewing a generated commit message](./docs/ss1.png)  

## Quick start

Nix packages support Apple Silicon macOS and Linux (x86_64/aarch64). Intel macOS is unsupported by the current Nixpkgs input.

With Nix flakes enabled, open a shell in the repository you want to commit to.

```sh
nix shell github:5h0utat0t2uka/git-scrivener
```

The default is OpenAI with English commit messages. If your provider's API key is not set in the environment, the CLI asks for it with hidden input. The entered key is used only for this run and is not saved. Empty input or cancellation exits without sending a request.

| Provider | Default model | Environment variable |
| --- | --- | --- |
| OpenAI | `gpt-6-luna` | `OPENAI_API_KEY` |
| Anthropic | `claude-haiku-5-5` | `ANTHROPIC_API_KEY` |

```sh
git add -- README.md  # Choose the files to include
git scrivener
```

**Confirm** is selected by default. Press Enter to commit, or use the arrow keys to choose **Edit**, **Regenerate**, or **Cancel**. Saving in your Git editor returns you to review. Cancelling keeps your changes staged. If you switch branches or change what is staged during review, run `git scrivener` again.

To generate a Japanese message with Anthropic, run `git scrivener --provider anthropic --language ja`. Use `--model <id>` to select a model that supports Structured Outputs, `--plain` for typed shortcuts, and `--help` for all options.

To try it directly without Home Manager, stage your changes and run either command:

```sh
# provider: OpenAI, model: gpt-6-luna (Default)
nix run github:5h0utat0t2uka/git-scrivener
# provider: Anthropic, model: claude-haiku-5-5, language: ja
nix run github:5h0utat0t2uka/git-scrivener -- --provider anthropic --language ja
```

Existing environment variables take precedence. Hidden key entry also works with `--plain`; noninteractive runs cannot prompt. `--help`, `--version`, and `--check` never ask for a key.

The CLI removes `OPENAI_*` and `ANTHROPIC_*` variables from the environments it passes to Git, editors and Betterleaks. If your selected provider has `OPENAI_CUSTOM_HEADERS` or `ANTHROPIC_CUSTOM_HEADERS` set, unset that variable before generating. The CLI stops before sending a request to avoid forwarding headers from another application.

For persistent installation and API key setup, see the [Home Manager guide](docs/home-manager.md).

## What gets sent

`git scrivener --check` reports the staged diff size locally. Generation sends the staged diff to the selected provider. Submodule updates use the short format with commit IDs, even when your Git settings normally include nested patches or commit subjects. Regeneration also sends the previous candidate. Betterleaks scans the outgoing text. On a finding, **Abort** is selected by default. After reviewing a false positive locally, **Continue** authorizes sending the flagged input once to the displayed provider. Regeneration scans again and prompts again for any unallowed findings. Scan failures and runtime API keys found in the input stop generation. The default size limit is 1 MiB.

When a secret is detected, the error lists the rule ID and location without printing source lines or secret values. Added and context lines refer to staged files, removed lines to HEAD, and regeneration findings may refer to the previous candidate. Unmapped locations use line numbers in the complete staged patch. Inspect locally with `git diff --cached --no-ext-diff --no-textconv --no-color --ignore-submodules=none --submodule=short` from the repository root. Working-tree line numbers may differ after partial staging.

To allow a finding for a specific file, use `git scrivener --allow-secret generic-password:pnpm-lock.yaml`. Repeat the option for additional pairs. Rules and repository-relative paths match exactly, including case; glob patterns are not expanded. The option permits every finding of that rule in that file, including added and removed lines; the file's diff is still sent. Previous-candidate and unmapped findings still require review. The default allowance list is empty. With Home Manager, prefer [repository-specific allowances](docs/home-manager.md#repository-specific-allowances) over global exceptions.

OpenAI requests use `store: false`. Data retention depends on the provider and account settings. See [OpenAI data controls](https://developers.openai.com/api/docs/guides/your-data) and [Anthropic data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention).

## Before committing

The CLI rejects candidates containing either runtime API key before displaying them. After you confirm, Betterleaks scans the final message locally, including edits. Sending a diff and allowing a finding in it grant no exception for the commit message. If the scan flags a message, choose **Edit** to remove the finding and review it again, or **Cancel** (the default). A scan failure stops the commit. A Git hook can still change a message after this check. Use a `commit-msg` hook to enforce your own final policy.

The CLI filters terminal commands in captured Git and hook output. Interactive mode preserves standard colors, progress updates and prompts. `--plain` strips styling and prints the combined output without timeline guides. Standard input remains available to Git and signing tools. Run only trusted editors and hooks. Programs writing directly to the terminal bypass the output filter.

## Development

From a checkout, run `nix build .#git-scrivener` to build and test the CLI. The executable is `result/bin/git-scrivener`. For development, the Nix shell supplies Node.js 26 and pnpm 12.

```sh
nix develop
pnpm install --frozen-lockfile
pnpm test
```

The Nix build also tests hook colors with real `prek` output. To run that integration test separately, put Git, Betterleaks and `prek` on `PATH` and run `node --test test/prek.integration.ts`.

[Dependency updates](docs/update.md) · [Performance measurements](docs/performance.md)
