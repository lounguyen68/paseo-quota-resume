import assert from "node:assert/strict";
import test from "node:test";
import { countdown } from "../client/countdown.ts";

test("the countdown updates exactly at the next minute boundary", () => {
  assert.deepEqual(countdown(3_601_000, 0, 1), { label: "Resume in 1h 1m", updateIn: 1_000 });
  assert.deepEqual(countdown(3_601_000, 1_000, 1), { label: "Resume in 1h", updateIn: 60_000 });
  assert.deepEqual(countdown(60_000, 59_999, 1), { label: "Resume in 1m", updateIn: 1 });
});

test("a due resume stays pending until the scheduler confirms a change", () => {
  assert.deepEqual(countdown(0, 0, 1), { label: "Resume pending", updateIn: null });
  assert.equal(countdown(120_000, 0, 2).label, "2 waiting · 2m");
  assert.deepEqual(countdown(0, 1, 2), { label: "2 waiting", updateIn: null });
});
