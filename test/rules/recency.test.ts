import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatAge, isRecent, releaseAgeMs } from "../../src/rules/recency.ts";
import { daysAgo, hoursAgo, NOW, version } from "../helpers.ts";

describe("recency", () => {
  it("measures a release's age, treating a future publish time as just published", () => {
    assert.equal(releaseAgeMs(version("1.0.0", { publishedAt: hoursAgo(5) }), NOW), 5 * 60 * 60 * 1000);
    assert.equal(releaseAgeMs(version("1.0.0", { publishedAt: new Date(NOW.getTime() + 60_000) }), NOW), 0);
    assert.equal(releaseAgeMs(version("1.0.0", { publishedAt: undefined }), NOW), undefined);
  });

  it("counts versions under 3 days old as recent", () => {
    const age = (date: Date) => releaseAgeMs(version("1.0.0", { publishedAt: date }), NOW);
    assert.equal(isRecent(age(hoursAgo(71))), true);
    assert.equal(isRecent(age(daysAgo(3))), false);
    assert.equal(isRecent(undefined), false);
  });

  it("describes ages in words", () => {
    const hour = 60 * 60 * 1000;
    assert.equal(formatAge(0.5 * hour), "less than an hour");
    assert.equal(formatAge(1 * hour), "1 hour");
    assert.equal(formatAge(47 * hour), "47 hours");
    assert.equal(formatAge(50 * hour), "2 days");
  });
});
