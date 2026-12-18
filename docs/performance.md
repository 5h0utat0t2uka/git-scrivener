# Performance measurements

## Initial bundling comparison

Measured on macOS arm64 on 2026-10-31 (JST), using Node.js 24.21.0 and Hyperfine 2.0.0 from the pinned Nixpkgs input. Git and Betterleaks remain runtime dependencies. The comparison changes JavaScript bundling and installation only; it does not add minification or lazy SDK imports.

| Metric | Before bundling | After bundling | Reduction |
| --- | ---: | ---: | ---: |
| Package NAR size | 47,668,584 bytes (45.46 MiB) | 2,445,440 bytes (2.33 MiB) | 94.87% |
| Runtime closure NAR size | 1,788,676,712 bytes (1,705.82 MiB) | 1,743,453,568 bytes (1,662.69 MiB) | 2.53% |
| `--help` wall time, mean ± sample standard deviation | 138.76 ± 1.48 ms | 69.41 ± 1.04 ms | 49.97% |
| Peak resident memory, mean | 87.01 MiB | 68.37 MiB | 21.42% |

The baseline package is `/nix/store/fyvdngwci5plmhgn0vp3xf3nayv1rjyg-git-scrivener-0.1.0`; the bundled package is `/nix/store/ngpwv33v0xrp1gvfcy2506s59xxp8yni-git-scrivener-0.1.0`. Their Node.js, Git, Bash, and Betterleaks store references are identical. The package and closure both shrink by 45,223,144 bytes (43.13 MiB); the smaller percentage change in the closure reflects the unchanged runtime dependencies.

Measurements use 3 warmup runs followed by 20 measured runs. Both sets of measured runs exited successfully. Baseline timing started at 08:20 JST; bundled timing started at 08:33 JST. These are separate runs, not an interleaved comparison. Raw results are kept locally under the ignored `.benchmarks/` directory.

NAR sizes measure serialized store contents, not compressed download sizes or additional disk space after sharing existing store paths. The closure includes Node.js, Git, Betterleaks, and their dependencies. See [`nix path-info`](https://nix.dev/manual/nix/latest/command-ref/new-cli/nix3-path-info).

The timing measures starting the packaged CLI and printing help with warm filesystem caches. It does not measure a cold boot, API latency, secret scanning, hooks, or signing. These results describe this machine and invocation, not a general speed guarantee.

The bundled package uses tsdown 0.23.2 / Rolldown 1.2.15 and installs generated JavaScript chunks, dependency license texts, and package metadata without `node_modules`. It passed type checking, lint, the source tests, and the installed-bundle integration tests in the user's Nix build. Integration tests mock provider responses and cover both providers, English/Japanese output, explicit confirmation, cancellation, regeneration, and partially staged files.

### Reproduce

Before changing the build, with `result` pointing to the existing package:

```sh
mkdir -p .benchmarks
nix path-info --json --closure-size ./result > .benchmarks/size-before.json
nix run --no-write-lock-file --inputs-from . nixpkgs#hyperfine -- --warmup 3 --runs 20 --export-json .benchmarks/before.json './result/bin/git-scrivener --help'
```

After updating the dependency hash and successfully building the new package:

```sh
nix build --no-write-lock-file --print-build-logs .#git-scrivener
nix path-info --json --closure-size ./result > .benchmarks/size-after.json
nix run --no-write-lock-file --inputs-from . nixpkgs#hyperfine -- --warmup 3 --runs 20 --export-json .benchmarks/after.json './result/bin/git-scrivener --help'
```

Keep the Nixpkgs input, hardware, shell, power settings, and background load consistent. [Hyperfine](https://github.com/sharkdp/hyperfine) records the individual samples and summary statistics in JSON. These invocations do not send API requests or create commits.

## Lazy SDK loading

Implemented and verified on 2026-10-31. `generateCandidate` imports only the selected SDK, its structured-output helper, and the candidate schema after the input checks and Betterleaks scan succeed. Error classification uses the selected SDK's exception classes. `--help`, `--version`, and `--check` load neither SDK nor the schema runtime. Node caches imported modules during regeneration.

The ESM build explicitly enables Rolldown's [automatic code splitting](https://rolldown.rs/reference/OutputOptions.codeSplitting). `bundle-load-map.json` records chunk membership, imports, and byte counts. Tests use Node's [module loading hooks](https://nodejs.org/api/module.html#moduleregisterhooksoptions) to observe actual module loads, including in the installed Nix bundle. They check both successful generation and HTTP failures, and confirm that a failed secret scan loads neither SDK. They do not infer lazy loading solely from source-level `import()` calls or the presence of multiple files.

Measurements below use Node.js 24.21.0 on an Apple M4 / macOS arm64, with tsdown 0.23.2, Rolldown 1.2.15, OpenAI SDK 7.42.0, Anthropic SDK 1.2.0, and Zod 4.6.7. Results were recorded at 16:57 JST. The eager baseline was rebuilt from the same current sources with static SDK/helper/schema imports; an older saved `dist` was rejected because its Anthropic defaults differed.

| Operation, mean ± sample standard deviation | Eager SDK imports | Lazy SDK imports |
| --- | ---: | ---: |
| `--help` | 65.95 ± 1.00 ms | 38.40 ± 1.07 ms |
| `--version` | 63.57 ± 1.41 ms | 38.37 ± 0.79 ms |
| `--check` | 118.22 ± 1.18 ms | 90.72 ± 1.00 ms |
| OpenAI generation → cancel, mocked API | 173.97 ± 1.49 ms | 170.50 ± 0.82 ms |
| Anthropic generation → cancel, mocked API | 173.68 ± 2.02 ms | 166.60 ± 1.51 ms |
| All emitted JavaScript | 2,468,687 bytes | 2,471,114 bytes |

Help startup improves by 41.8% and staged-diff inspection by 23.3%. Generation still needs one SDK and the schema, so its improvement is smaller. Both SDKs remain in the distribution; splitting adds 2,427 JavaScript bytes (0.10%) instead of reducing total JavaScript size.

These timings come from `test/benchmark.ts`, not the earlier Hyperfine run. Each case uses three warmups and 20 fresh Node processes per variant, alternating variant order. Node's compile cache is disabled; filesystem caches are warm. The runner measures wall time around `spawnSync`, including process startup and output collection. It invokes the emitted CLI with the same Node executable for both variants, without the Nix shell wrapper.

Generation measurements include staged-diff inspection, real Betterleaks scanning, SDK and schema initialization, JSON Schema conversion, a mocked `fetch` response, candidate validation/assembly, and cancellation through the plain UI. They exclude network/API latency, human input time, editing, hooks, and signing. The mock also records requests to a local file. Timings describe this small, fixed staged fixture, not arbitrary repository size or real model latency.

Source tests, bundle tests, and the Nix build passed in the user's development shell. Existing tests for partial staging, HEAD/index changes, explicit confirmation, hooks, and signing failure remain enabled. API responses are mocked; no real credentials or YubiKey are used. The implementation does not change those operations or the runtime dependency set.

### Reproduce

From the development shell after installing the locked dependencies:

```sh
pnpm build
pnpm test
pnpm test:bundle
node test/build-eager.ts
SCRIVENER_TEST_CLI=.benchmarks/sdk-eager/dist/cli.js node --test test/cli.test.ts test/bundle.integration.ts
node test/benchmark.ts .benchmarks/sdk-runtime.json eager=.benchmarks/sdk-eager/dist/cli.js lazy=dist/cli.js
```

`test/build-eager.ts` copies current sources to `.benchmarks/sdk-eager/` and changes only their import strategy. It fails if its source transformations no longer match. It leaves `src/` and `dist/` untouched. Both benchmark variants cancel without committing and use an isolated temporary repository. Raw samples are stored in `.benchmarks/sdk-runtime.json`.

## Valibot investigation

This is an experiment, not a production migration. The application still uses Zod. The comparison copy and its independent pnpm lockfile live under the ignored `.benchmarks/valibot-probe/`, with the same seven-day release-age and dependency trust policies as the application. It uses Valibot 1.5.0 and `@valibot/to-json-schema` 1.8.0; SDK, Node, bundler, target, minification settings, and the rest of the CLI are unchanged.

### Compatibility and integration

The current schema uses strict objects, strings, nullable strings, booleans, arrays, and a two-value enum. Valibot's `strictObject`, `string`, `nullable`, `boolean`, `array`, and `picklist` can express these constraints. Its official [JSON Schema converter](https://valibot.dev/guides/json-schema/) supports the required schema types, and [strictObject](https://valibot.dev/api/strictObject/) rejects unknown fields.

The complete comparison includes the SDK helpers and schema conversion code:

| Component | Production Zod variant | Experimental Valibot variant |
| --- | --- | --- |
| Runtime validator | Zod 4.6.7 | Valibot 1.5.0 |
| JSON Schema conversion | Zod conversion inside SDK helpers | `@valibot/to-json-schema` 1.8.0, at runtime |
| OpenAI Responses | `zodTextFormat` + `responses.parse` | `standardTextFormat` + explicit converted schema + `responses.parse` |
| Anthropic Messages | `zodOutputFormat` + its parser | `jsonSchemaOutputFormat` + explicit Valibot validation after parsing |

The OpenAI SDK's [Standard Schema helper](https://github.com/openai/openai-node/blob/main/src/helpers/standard-schema.ts) accepts a validator and explicit JSON Schema while retaining parsed output validation. This keeps the existing strict [Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs) request flow. Anthropic's [JSON Schema helper](https://github.com/anthropics/anthropic-sdk-typescript/blob/main/src/helpers/json-schema.ts) parses JSON but does not replace application validation, so the experiment calls Valibot's parser afterward.

An initial direct-schema experiment failed equivalence checks: Anthropic SDK 1.2.0's [schema transformation](https://github.com/anthropics/anthropic-sdk-typescript/blob/main/src/lib/transform-json-schema.ts) moves some keywords, including the footer separator enum in this schema, into descriptions. The final comparison retains that same SDK transformation instead of changing the API-facing constraints. The original validator still enforces the enum locally in both variants. Conversion targets match the original helpers: draft-07 for OpenAI, draft-2020-12 for Anthropic. The Anthropic helper's JSON Schema TypeScript types also differ from the converter's optional-keyword types under `exactOptionalPropertyTypes`; the probe contains a localized type assertion for this generated schema, followed by the same runtime validation. This integration detail would need to be retained or resolved during a migration.

Compatibility checks passed for required/missing fields, wrong types, nullability, empty strings, arrays, nested footers, unknown keys (including `__proto__` and `constructor`), inferred output types, and message assembly. Provider schemas compare equal after normalizing nullable representations, ordering of set-valued keywords, and the JSON Schema dialect annotation. The comparison preserves all other schema content, including Anthropic's generated descriptions. Existing source tests and both-provider bundle integration tests passed, including refusals, incomplete/malformed responses, English/Japanese generation, regeneration, secret scanning, commit confirmation, hook failures, and signing failure. The bundle load map contains no Zod modules in the Valibot variant. No real API request was made; these results establish local compatibility, not a live provider acceptance test.

### Measured effect

Recorded at 17:05 JST using the same interleaved benchmark method. Both variants already use lazy SDK loading. This is a separate run from the eager/lazy comparison above.

| Metric | Zod | Valibot |
| --- | ---: | ---: |
| All emitted JavaScript | 2,471,114 bytes | 2,186,272 bytes |
| Sum of individually gzipped JavaScript files | 487,321 bytes | 425,871 bytes |
| Complete `dist`, including notices and load map | 2,563,803 bytes | 2,276,161 bytes |
| `--help` | 37.58 ± 0.52 ms | 38.17 ± 0.94 ms |
| `--version` | 37.85 ± 0.63 ms | 38.01 ± 0.68 ms |
| `--check` | 89.92 ± 1.43 ms | 89.97 ± 1.23 ms |
| OpenAI generation → cancel, mocked API | 171.50 ± 1.55 ms | 164.36 ± 1.34 ms |
| Anthropic generation → cancel, mocked API | 167.13 ± 1.23 ms | 160.75 ± 1.06 ms |

Valibot reduces total emitted JavaScript by 284,842 bytes (278.2 KiB, 11.5%), including the replacement helpers and converter. The gzip sum decreases by 61,450 bytes (12.6%); gzip is a distribution-size estimate, not how Node executes these files or a Nix closure measurement. Generation improves by approximately 7.1 ms for OpenAI and 6.4 ms for Anthropic. There is no observed startup benefit for help/version/check, which already avoid both validators. No experimental Nix closure or live API latency was measured.

Recommendation: retain the implemented lazy loading and keep Zod for now. A Valibot migration is feasible and measurably smaller, but the current gain is about 278 KiB and 6–7 ms per fresh generation process, in exchange for another conversion dependency and additional provider-integration maintenance. It is a reasonable optional change if reducing JavaScript distribution size takes priority; it is not needed to obtain the larger startup improvement. Production dependencies and the Nix dependency hash were not changed for this experiment.

The local probe can be rechecked and measured while its directory is retained:

```sh
node --test .benchmarks/valibot-probe/compatibility.test.ts
node --test ".benchmarks/valibot-probe/test/*.test.ts"
pnpm exec tsdown --config .benchmarks/valibot-probe/tsdown.config.ts
SCRIVENER_TEST_CLI=.benchmarks/valibot-probe/dist/cli.js node --test .benchmarks/valibot-probe/test/cli.test.ts .benchmarks/valibot-probe/test/lazy-loading.test.ts .benchmarks/valibot-probe/test/bundle.integration.ts
node test/benchmark.ts .benchmarks/valibot-runtime.json zod=dist/cli.js valibot=.benchmarks/valibot-probe/dist/cli.js
```

The experiment is deliberately not included in the production Nix package or its dependency lockfile. The measured candidate contains the whole CLI, both SDKs, selected-provider lazy imports, runtime schema conversion/validation, and third-party license texts. Raw timings and converted provider schemas remain in `.benchmarks/valibot-runtime.json` and `.benchmarks/valibot-probe/schemas.json`.

## UI loading, staged diff inspection, and message validation

Compared the bundle at `cbca768` with the optimized bundle on Linux x86_64 (Intel Xeon Platinum 8573C, Node.js 26.15.1, Git 2.56.1, Betterleaks 1.10.1, tsdown 0.23.8). Both builds use the same lockfile. The CLI now imports the UI only for interactive runs. `--check` skips the second Git diff for the path list and skips decoding the patch into a string. It still checks for invalid UTF-8, empty and oversized patches, conflicts, and changes to HEAD, the branch, or staged content.

The first five rows use `test/benchmark.ts` with a small staged file on an unborn branch. The remaining CLI cases use an existing commit and a single staged file. Each row reports the median of 20 fresh processes per variant after three warmups, alternating execution order with the Node compile cache disabled.

| Operation | Before | After |
| --- | ---: | ---: |
| `--help` | 44.0 ms | 38.5 ms |
| `--version` | 47.5 ms | 40.3 ms |
| `--check`, unborn branch | 97.6 ms | 89.0 ms |
| OpenAI generation → cancel, mocked API | 324.3 ms | 307.4 ms |
| Anthropic generation → cancel, mocked API | 301.4 ms | 300.3 ms |
| `--check`, 121-byte patch | 87.7 ms | 75.7 ms |
| `--check`, 900,116-byte patch | 94.8 ms | 85.6 ms |
| `--check`, 100,000 indexed files plus a 121-byte patch | 136.6 ms | 121.5 ms |

Generation loads the UI and runs real Betterleaks. The differences there are within the observed run-to-run variation. These measurements exclude provider latency. Splitting the UI increases total emitted JavaScript by 2,062 bytes. Module tracing tests check that the noninteractive commands skip both Clack packages in source and bundled runs.

To repeat the first five rows, save the baseline build's `dist/` and `package.json` together under `.benchmarks/phase1/base/`, then build the updated checkout and run the updated harness. Its cancellation assertion matches the current plain UI.

```sh
pnpm build
node test/benchmark.ts .benchmarks/phase1/runtime.json before=.benchmarks/phase1/base/dist/cli.js after=dist/cli.js
```

For message validation, the previous trailing-newline regex could retry at every position in a long internal run of newlines. Both the message and the extracted body now scan backward from the end. A separate in-process test called `validateCommitMessage("feat: test\n\nx" + "\n".repeat(n) + "y")`, checked identical parsed results, and measured five calls per variant after one warmup with alternating order.

| Internal newlines | Before, median | After, median |
| ---: | ---: | ---: |
| 4,000 | 45.8 ms | 0.69 ms |
| 8,000 | 159.9 ms | 1.25 ms |
| 16,000 | 632.2 ms | 1.88 ms |
| 32,000 | 2,328.4 ms | 3.29 ms |

These inputs exercise an extreme case within the 64 KiB message limit. At 20 newlines both versions took less than 0.02 ms.

## Secret scanning

Compared `assertNoSecrets` at `7b7961a` with the buffered implementation on Linux x86_64 using Node.js 26.15.1 and Betterleaks 1.10.1. Both versions send the original patch, previous candidate, and prefix-stripped patch to a single Betterleaks process. The new implementation writes these sections into one buffer, then maps only the patch lines covered by reported findings. Both patch copies share the same mapping.

| Synthetic input | Time before | Time after | Node peak RSS before | Node peak RSS after |
| --- | ---: | ---: | ---: | ---: |
| 50 added lines, clean | 64.8 ms | 65.4 ms | 74.8 MiB | 74.8 MiB |
| 200,000 added lines, clean | 132.1 ms | 82.5 ms | 109.7 MiB | 80.2 MiB |
| 200,000 added lines, finding on the last line | 186.5 ms | 102.3 ms | 148.0 MiB | 84.0 MiB |
| 200,000 added lines, finding only in the previous candidate | 193.5 ms | 88.2 ms | 147.3 MiB | 80.6 MiB |

Each cell is the median of ten fresh Node processes per variant after two warmups, alternating variant order. Elapsed time includes input preparation, temporary files, real Betterleaks execution, report handling, and cleanup. Peak RSS covers the Node process including fixture setup and excludes the Betterleaks child. The runner verifies the expected finding location and checks that the synthetic token stays out of diagnostics. No Git commands or API calls are timed.

The large fixtures use short lines to exercise per-line overhead within the default input limit. The small case showed little change. Results depend on line density, the number of lines covered by findings, and scanner startup cost.

### Reproduce

From a checkout containing the baseline commit, with Node.js 26 and Betterleaks on PATH:

```sh
mkdir -p .benchmarks/phase2/base/src
git show 7b7961ac57b67b39b02e1166cd84504bfae1f276:src/secrets.ts > .benchmarks/phase2/base/src/secrets.ts
node test/benchmark-scan.ts .benchmarks/phase2/scan.json .benchmarks/phase2/base/src/secrets.ts src/secrets.ts
```

## Git process count and staged inspection

Compared with `bbb50b2` on Linux x86_64 using Git 2.56.1, Node.js 26.15.1 and Betterleaks 1.10.1. The work-tree check shares a `rev-parse` call with HEAD resolution, in parallel with `symbolic-ref`. Git requires a fully merged index for [write-tree](https://git-scm.com/docs/git-write-tree). A failed write still stops the operation and triggers `ls-files --unmerged` for a conflict-specific diagnostic.

The patch and NUL-delimited path list are read concurrently. This can briefly run two Git readers at once. The CLI waits for both before checking HEAD, the branch and the staged tree again. State checks still run before generation, after secret approval, and before committing. These checks detect changes between observations and do not lock the repository throughout review.

### Git invocations

Traced separately from timing with `GIT_TRACE` on an existing branch. A regular interactive commit includes one snapshot, one pre-generation check and the commit step. Counts exclude hooks, maintenance, and optional actions such as editing and regenerating.

| Operation | Before | After |
| --- | ---: | ---: |
| `--check` | 10 | 7 |
| Snapshot with file list | 11 | 8 |
| One subsequent state check | 4 | 3 |
| Commit step including shell lookup, state check and commit | 6 | 5 |
| Interactive generation through commit | 21 | 16 |

On an unborn branch, Git still runs one additional `show-ref` per state check to distinguish a missing branch from an invalid HEAD.

### Timings

Medians of 20 samples after three warmups per variant, alternating order. CLI cases use fresh Node processes with the compile cache disabled. Snapshot timings measure `readStagedSnapshot` inside an already running Node process, including its Git children. Each snapshot matched the baseline including raw file paths, patch, HEAD, branch, and tree.

| Operation | Before | After |
| --- | ---: | ---: |
| CLI `--check`, unborn branch | 83.8 ms | 72.8 ms |
| CLI `--check`, 121-byte patch | 78.2 ms | 64.0 ms |
| CLI `--check`, 900,116-byte patch | 81.7 ms | 69.0 ms |
| CLI `--check`, 100,000 indexed files and 121-byte patch | 132.9 ms | 99.8 ms |
| Snapshot, 121-byte patch | 34.1 ms | 19.5 ms |
| Snapshot, 100,000 indexed files and 121-byte patch | 79.5 ms | 42.7 ms |
| OpenAI generation → cancel, mocked API | 314.6 ms | 304.9 ms |
| Anthropic generation → cancel, mocked API | 304.3 ms | 279.6 ms |

The existing-branch cases stage one new file. The large index uses 100 directories of 1,000 tracked files with identical contents. The unborn-branch CLI case and generation cases use `test/benchmark.ts` with a real scan and mocked provider responses. Generation timings varied considerably and exclude network latency.

To repeat the standard CLI cases, save the baseline build's `dist/` and `package.json` under `.benchmarks/phase3/base/`, then run the following in the updated checkout.

```sh
pnpm build
node test/benchmark.ts .benchmarks/phase3/runtime.json before=.benchmarks/phase3/base/dist/cli.js after=dist/cli.js
```

## Regeneration and Git hook output

Compared with `f8f3dd9` on Linux x86_64 using Node.js 26.15.1, Git 2.56.1 and Betterleaks 1.10.1. All figures below are medians with alternating variant order.

### Regenerating a candidate

The CLI prepares the selected provider's client, instructions and structured output format once per review after the first successful scan or explicit approval. Each attempt builds a fresh input and repeats the byte limit, API key and Betterleaks checks. A finding still requires approval on each request. A new review creates a separate client and format.

| Provider | After scan, before | After scan, updated | Including scan, before | Including scan, updated |
| --- | ---: | ---: | ---: | ---: |
| OpenAI | 1.275 ms | 0.503 ms | 61.66 ms | 60.07 ms |
| Anthropic | 1.018 ms | 0.430 ms | 59.81 ms | 59.24 ms |

Each variant generated one initial candidate, warmed up with five regenerations, then ran 40 regenerations in the same Node process. Each call used the same one-line replacement and a different previous candidate. The timer covered the generator call, with a second timestamp immediately after the real scanner and its cleanup finished. Both SDKs used a mock HTTP transport. The runner verified each outgoing input and the parsed candidate.

Post-scan work took less time in all 40 pairs for each provider. With scanning included, the updated version was faster in 24 of 40 OpenAI pairs and 22 of 40 Anthropic pairs. Scanner variance is large relative to these savings. The measurements exclude Git state checks, terminal interaction and network latency.

### Rendering Git hook output

The interactive renderer sends each nonempty incoming chunk to the output stream in one write. It flushes partial lines immediately so a hook can prompt for input. Plain mode continues to use the inherited terminal descriptors.

| Distribution of 1,000 lines | Writes before | Writes after | Time before | Time after |
| --- | ---: | ---: | ---: | ---: |
| One chunk | 3,000 | 1 | 0.534 ms | 0.118 ms |
| 10 chunks | 3,000 | 10 | 0.447 ms | 0.117 ms |
| 1,000 chunks | 3,000 | 1,000 | 0.529 ms | 0.407 ms |

Each case used 20 warmups and 100 samples of `check passed\n` repeated 1,000 times. The timer covered `write` and `finish` with a synchronous in-memory Node writable. Counts refer to stream writes. Actual terminal rendering and hook execution depend on the environment. Output bytes matched the baseline for all three cases and for 1,000 seeded sequences mixing partial lines, CR/LF, ANSI escapes and Unicode.

## Security checks during review and commit

Compared with `7efedf4` on Linux x86_64 using Node.js 26.15.1, Git 2.56.1 and Betterleaks 1.10.1. All timings are medians, with alternating variant order. The CLI runs one extra local Betterleaks scan on confirmation. Cancelling a review avoids this additional scan.

| Operation | Before | After |
| --- | ---: | ---: |
| Read a staged snapshot | 24.62 ms | 24.36 ms |
| Confirmed message through Git commit | 25.57 ms | 89.38 ms |
| Render 1,000 plain text lines in one chunk | 0.121 ms | 0.114 ms |
| Render 1,000 colored lines in one chunk | 0.120 ms | 0.167 ms |
| Render 1,000 plain text lines in 1,000 chunks | 0.398 ms | 0.456 ms |

Snapshot and commit measurements used 20 samples per variant after three warmups. Each sample used a fresh temporary repository with an existing commit, one staged text file, no hooks and no signing. The commit timer covered message validation, the new local scan, temporary files, state verification and Git. The new preflight check took 63.84 ms including scanner startup and cleanup. Each resulting message and committed tree matched the expected values. These measurements exclude provider requests.

The interactive renderer used a synchronous in-memory writable with 20 warmups and 100 samples per variant. Each nonempty chunk of ordinary text or complete color sequences still took one stream write. An additional 1,000 randomized chunk boundaries preserved safe output including colors, CRLF, progress updates, Japanese text and prompts. Terminal commands outside the allowed styling subset are intentionally filtered. Plain mode now filters the combined Git output as well.

Fresh-process measurements with `test/benchmark.ts` used three warmups and 20 samples per variant with the compile cache disabled. The generation cases used a real outgoing scan and mocked HTTP responses. Differences in these short runs are sensitive to system load.

| CLI operation | Before | After |
| --- | ---: | ---: |
| `--help` | 41.26 ms | 42.45 ms |
| `--version` | 41.69 ms | 44.02 ms |
| `--check` | 74.88 ms | 73.77 ms |
| OpenAI generation → cancel | 310.47 ms | 300.91 ms |
| Anthropic generation → cancel | 293.45 ms | 292.30 ms |
