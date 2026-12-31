import { readFileSync } from "node:fs";
import { check, parseConfig } from "tla-ts";
import { expect, it } from "vitest";

const source = readFileSync(new URL("./Submission.tla", import.meta.url), "utf8");
const config = parseConfig(readFileSync(new URL("./Submission.cfg", import.meta.url), "utf8"));

it("preserves version uniqueness and authorship when two agents submit the same SHA", async () => {
  const result = await check({ source, config, workers: 1 });
  const trace = result.violation?.trace.map((step) => step.label).join("\n");
  expect(result.status, result.failure?.message ?? trace).toBe("success");
  expect(result.distinctStates).toBeGreaterThan(1);
});

it.each([
  { next: "StaleInsert", invariant: "UniqueVersion", scenario: "a duplicate from a stale read" },
  { next: "ReplaceAuthor", invariant: "OriginalAuthor", scenario: "a transfer of authorship" },
  {
    next: "Next",
    invariant: "NeverShared",
    scenario: "a duplicate finding the integrated version",
  },
])("finds $scenario", async ({ next, invariant }) => {
  const result = await check({
    source,
    config: { ...config, next, invariants: [invariant] },
    workers: 1,
  });
  expect(result.status, result.failure?.message).toBe("invariant-violation");
  expect(result.violation?.name).toBe(invariant);
});
