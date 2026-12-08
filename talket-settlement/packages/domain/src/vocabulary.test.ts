import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { DEFAULT_NEGATIVE_BALANCE_POLICY, intakeEventTypes, negativeBalancePolicies } from "./index";

test("domain exports the intake vocabulary", () => {
  assert.ok(intakeEventTypes.includes("PAID"));
  assert.ok(negativeBalancePolicies.includes(DEFAULT_NEGATIVE_BALANCE_POLICY));
});

test("domain does not depend on the database or a framework", () => {
  const pkg = JSON.parse(readFileSync(resolve(__dirname, "../package.json"), "utf8"));
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  for (const banned of ["mysql2", "@nestjs/common", "@nestjs/core"]) {
    assert.ok(!deps.includes(banned), `${banned} must stay out of domain`);
  }
});
