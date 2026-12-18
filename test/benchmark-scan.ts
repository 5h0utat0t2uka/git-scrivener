// Manual comparison with real Betterleaks. Each sample runs in a fresh Node process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const scenarios = ["small", "large", "large-finding", "regenerate"] as const;

async function measure(path: string, scenario: string) {
  const { assertNoSecrets, SecretFindingError }: typeof import("../src/secrets.ts") = await import(
    pathToFileURL(path).href
  );
  const lines = scenario === "small" ? 50 : 200_000;
  const token = "ghp_" + "aB3dE5gH7jK9mN2pQ4sT6vW8xY0zA1bC3dE5";
  const last = scenario === "large-finding" ? `+token = "${token}"\n` : "+ab\n";
  const diff =
    `diff --git a/x b/x\n--- /dev/null\n+++ b/x\n@@ -0,0 +1,${lines} @@\n` +
    "+ab\n".repeat(lines - 1) +
    last;
  const previousCandidate = scenario === "regenerate" ? `feat: test\n\ntoken = "${token}"` : "";
  assert.ok(Buffer.byteLength(JSON.stringify({ diff, previousCandidate })) <= 1024 * 1024);
  const expected =
    scenario === "regenerate"
      ? "previous candidate:3 (message line)"
      : scenario === "large-finding"
        ? "x:200000 (added, staged)"
        : undefined;

  const start = performance.now();
  let finding: Error | undefined;
  try {
    await assertNoSecrets(diff, { previousCandidate });
  } catch (error) {
    if (!(error instanceof SecretFindingError)) throw error;
    finding = error;
  }
  const ms = performance.now() - start;
  const peakMiB = process.resourceUsage().maxRSS / 1024;
  if (expected) {
    assert.ok(finding);
    assert.ok(finding.message.includes(`github-pat — ${expected}`));
    assert.ok(!finding.message.includes(token));
  } else assert.equal(finding, undefined);
  console.log(JSON.stringify({ ms, peakMiB }));
}

const [output, before, after] = process.argv.slice(2);
assert.ok(output && before && after, "Specify an output JSON file and two paths to secrets.ts");
if (output === "--sample") {
  await measure(before, after);
} else {
  const warmups = 2;
  const runs = 10;
  const variants = { before, after };
  const results = [];
  for (const scenario of scenarios) {
    const samples: Record<string, { ms: number; peakMiB: number }[]> = { before: [], after: [] };
    for (let i = -warmups; i < runs; i++) {
      const order = Object.entries(variants);
      if (i % 2) order.reverse();
      for (const [name, path] of order) {
        const child = spawnSync(process.execPath, [process.argv[1]!, "--sample", path, scenario], {
          encoding: "utf8",
          timeout: 45_000,
          env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: "1" },
        });
        assert.ifError(child.error);
        assert.equal(child.status, 0, child.stderr);
        if (i >= 0) samples[name]!.push(JSON.parse(child.stdout));
      }
    }
    results.push({ scenario, samples });
    console.log(`Measured ${scenario}`);
  }
  writeFileSync(
    output,
    JSON.stringify(
      {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        variants,
        warmups,
        runs,
        results,
      },
      null,
      2,
    ) + "\n",
  );
}
