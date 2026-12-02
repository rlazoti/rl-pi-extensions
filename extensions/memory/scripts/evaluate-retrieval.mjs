#!/usr/bin/env node
/** Frozen fixture evaluation of the actual before_agent_start pipeline. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";
import { loadHarness, checkArgs } from "./harness.mjs";

const repo = path.resolve(import.meta.dirname, "..");
checkArgs(["corpus", "policy", "json", "strict"]);
const arg = (key, fallback) => { const i = process.argv.indexOf(`--${key}`); return i >= 0 ? process.argv[i + 1] : fallback; };
const corpus = JSON.parse(fs.readFileSync(path.resolve(arg("corpus", path.join(repo, "fixtures/retrieval/corpus.json"))), "utf8"));
const jiti = createJiti(import.meta.url);
const { validateCorpus, scoreEvaluation } = await jiti.import(path.join(repo, "evaluation.ts"));
validateCorpus(corpus);
const bank = fs.mkdtempSync(path.join(os.tmpdir(), "memory-evaluation-"));
const observations = [];
const policy = arg("policy", "legacy");
try {
  if (!["legacy", "balanced"].includes(policy)) throw new Error("--policy must be legacy or balanced");
  for (const [rel, text] of Object.entries(corpus.files)) {
    const file = path.join(bank, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text);
  }
  const harness = await loadHarness(path.join(repo, "index.ts"), bank);
  let session;
  for (const row of corpus.cases) {
    const next = row.session ?? row.id;
    if (session !== next) {
      await harness.start({ ...corpus.config, ...row.config, retrieval: { ...corpus.config?.retrieval, ...row.config?.retrieval, mode: policy }, maintenance: { historyMaxDays: 0, ...corpus.config?.maintenance, ...row.config?.maintenance } }); session = next;
    }
    const result = await harness.inject(row.prompt);
    const details = result?.message?.details ?? {};
    observations.push({ id: row.id, files: (details.files ?? []).map((h) => h.path), named: details.withheld ?? [], chars: String(result?.message?.content ?? "").length });
  }
  const report = scoreEvaluation(corpus, observations);
  // Strict labels are a fixture contract, never a claim of owner approval or live-bank accuracy.
  // `scoreEvaluation` measures recall and precision; these assert the two things a score cannot say:
  // that a named file really was injected, and that the project the session sits in won its slots.
  const violations = [];
  const rankChecks = [];
  const observed = new Map(observations.map((o) => [o.id, o]));
  for (const row of corpus.cases) {
    const files = observed.get(row.id)?.files ?? [];
    for (const id of row.expected_present ?? []) if (!files.includes(id)) violations.push(`${row.id}: required file ${id} was not injected (${files.join(", ") || "no slots"})`);
    for (const id of row.expected_absent ?? []) if (files.includes(id)) violations.push(`${row.id}: ${id} was injected, but the labels say this prompt should not use it`);
    if (row.first !== undefined) {
      rankChecks.push(`${row.id}:first`);
      if (files[0] !== row.first) violations.push(`${row.id}: expected ${row.first} in the first slot, got ${files[0] ?? "nothing"} (${files.join(", ") || "no slots"})`);
    }
    for (const [winner, loser] of row.above ?? []) {
      rankChecks.push(`${row.id}:above`);
      const at = files.indexOf(winner), below = files.indexOf(loser);
      if (at < 0) violations.push(`${row.id}: ${winner} was not injected at all, so it cannot rank above ${loser}`);
      else if (below >= 0 && below < at) violations.push(`${row.id}: ${loser} ranked above ${winner} (${files.join(", ")})`);
    }
  }
  const output = { policy, provenance: corpus.provenance, ...report, observations, ...(process.argv.includes("--strict") ? { strict: true, rankChecks, violations } : {}) };
  if (process.argv.includes("--json")) console.log(JSON.stringify(output, null, 2));
  else {
    console.log(`Frozen retrieval evaluation — ${report.cases} cases, ${Object.keys(corpus.files).length} snapshots, policy ${policy}`);
    console.log(`Labels: ${corpus.provenance.status}; owner reviewed: ${report.ownerReviewed}`);
    console.log(`Required recall: ${report.found}/${report.required} (${Math.round(report.recall * 100)}%); relevant slots: ${report.relevant}/${report.slots} (${Math.round(report.precision * 100)}%)`);
    console.log(`No-memory cases: ${report.correctNone}/${report.noMemory}; sent ${report.chars.toLocaleString()} chars; ${report.failures.length} cases differ from labels`);
    if (process.argv.includes("--strict")) console.log(`Rank labels: ${rankChecks.length} checks, ${violations.length} violated`);
    for (const failure of report.failures) console.log(`  ${failure.id}: ${JSON.stringify(failure)}`);
    for (const violation of violations) console.log(`  violation: ${violation}`);
  }
  // Strict fails on a wrong answer, not on a measured cost: a missing required file or a violated
  // rank label is a contract break, while a foreign note taking a lower slot is the documented price
  // of ranking instead of hiding, and is reported as precision instead of failing the run.
  const recallFailures = report.failures.filter((f) => f.missing.length || (f.missingNames ?? []).length);
  if (process.argv.includes("--strict") && (recallFailures.length || violations.length)) process.exitCode = 1;
} finally { fs.rmSync(bank, { recursive: true, force: true }); }
