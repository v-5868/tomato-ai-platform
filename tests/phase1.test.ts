import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  findBlockedTopic,
  redactPii,
} from "../packages/shared/src/guardrails.js";
import {
  parseChaosFailProvider,
  resolveRouteCandidates,
} from "../packages/providers/src/router.js";
import { calculateCostInr } from "../packages/shared/src/pricing.js";

describe("PII Guardrails", () => {
  it("redacts email, Indian phone, PAN, and Aadhaar", () => {
    const raw =
      "Reach me at user@example.com or +91 9876543210. PAN ABCDE1234F, Aadhaar 2345 6789 0123.";
    const res = redactPii(raw);
    assert.equal(res.hadPii, true);
    assert.ok(res.text.includes("[REDACTED_EMAIL]"));
    assert.ok(res.text.includes("[REDACTED_PHONE]"));
    assert.ok(res.text.includes("[REDACTED_PAN]"));
    assert.ok(res.text.includes("[REDACTED_AADHAAR]"));
    assert.ok(!res.text.includes("user@example.com"));
    assert.ok(!res.text.includes("ABCDE1234F"));
  });

  it("detects blocked topics case-insensitively", () => {
    assert.equal(
      findBlockedTopic("How do I bypass KYC?", ["crypto", "bypass kyc"]),
      "bypass kyc",
    );
    assert.equal(findBlockedTopic("Where is my refund?", ["crypto"]), null);
  });
});

describe("Routing & Chaos Hook", () => {
  it("treats auto and unknown models as policy route", () => {
    const autoRoute = resolveRouteCandidates("auto", "cheapest");
    const unknownRoute = resolveRouteCandidates("some-mystery-model", "cheapest");
    assert.deepEqual(autoRoute, unknownRoute);
    assert.equal(autoRoute.length, 2);
  });

  it("parses X-Tomato-Chaos fail-provider header", () => {
    assert.equal(parseChaosFailProvider("fail-provider=openai"), "openai");
    assert.equal(parseChaosFailProvider("fail-provider=anthropic"), "anthropic");
    assert.equal(parseChaosFailProvider("fail-provider=unknown"), null);
  });
});

describe("Pricing", () => {
  it("computes INR cost accurately", () => {
    const cost = calculateCostInr("gpt-4o-mini", 1000, 1000);
    assert.equal(cost, 0.065);
  });
});
