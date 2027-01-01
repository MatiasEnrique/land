import { readFileSync } from "node:fs";
import { check, parseConfig } from "tla-ts";
import { expect, it } from "vitest";

const queue = readFileSync(new URL("./Queue.tla", import.meta.url), "utf8");
const scenarios = readFileSync(new URL("./Scenarios.tla", import.meta.url), "utf8");
const retries = parseConfig(readFileSync(new URL("./Queue.cfg", import.meta.url), "utf8"));
const review = parseConfig(readFileSync(new URL("./Review.cfg", import.meta.url), "utf8"));
const batch = parseConfig(readFileSync(new URL("./Batch.cfg", import.meta.url), "utf8"));

function checkScenario(config: typeof batch, next: string, invariant: string) {
  return check({
    source: scenarios,
    loadModule: (name) => (name === "Queue" ? queue : undefined),
    config: { ...config, next, invariants: [invariant] },
    workers: 1,
  });
}

it.each([
  { name: "retries and lease reassignment", config: retries },
  { name: "batches of up to three items", config: batch },
  { name: "a review before the integration", config: review },
])("preserves all queue invariants with $name", async ({ config }) => {
  const result = await check({ source: queue, config, workers: 1 });
  const trace = result.violation?.trace.map((step) => step.label).join("\n");
  expect(result.status, result.failure?.message ?? trace).toBe("success");
  expect(result.distinctStates).toBeGreaterThan(1);
});

it.each([
  { next: "StaleClaim", invariant: "CurrentLease", config: retries },
  { next: "PartialBatch", invariant: "Exclusive", config: batch },
  { next: "TipOnly", invariant: "AtMostOnce", config: retries },
  { next: "ReusedId", invariant: "Exclusive", config: retries },
  { next: "TimeoutReject", invariant: "Truthful", config: retries },
  { next: "SkipReview", invariant: "ReviewedFirst", config: review },
  { next: "KeepApproval", invariant: "ReviewedFirst", config: review },
])("detects a violation of $invariant in $next", async ({ next, invariant, config }) => {
  const result = await checkScenario(config, next, invariant);
  expect(result.status, result.failure?.message).toBe("invariant-violation");
  expect(result.violation?.name).toBe(invariant);
});

it("can confirm a whole batch after the branch advanced past its candidate", async () => {
  const result = await checkScenario(batch, "LateConfirmation", "NeverRecovered");
  expect(result.status, result.failure?.message).toBe("invariant-violation");
  expect(result.violation?.name).toBe("NeverRecovered");
});

it("can reclaim after a definitive refusal without a new commit on the branch", async () => {
  const result = await checkScenario(retries, "Next", "NeverReclaimed");
  expect(result.status, result.failure?.message).toBe("invariant-violation");
  expect(result.violation?.name).toBe("NeverReclaimed");
});

it("can integrate a change that was approved, returned and approved again", async () => {
  const result = await checkScenario(review, "Next", "NeverReviewedTwice");
  expect(result.status, result.failure?.message).toBe("invariant-violation");
  expect(result.violation?.name).toBe("NeverReviewedTwice");
});
