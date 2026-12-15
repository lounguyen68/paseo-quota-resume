import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openStore } from "../server/store.ts";

const valid = {
  agentId: "agent", provider: "codex", resetAt: "2026-12-14T18:01:30.000Z",
  source: "usage", reason: "Rate limit exceeded.", attempts: 0, phase: "scheduled",
};

for (const [name, contents] of [
  ["unparseable", "{\"agent\": {"],
  ["schema-mismatched", JSON.stringify({ agent: { ...valid, attempts: -1 } })],
  ["agent-mismatched", JSON.stringify({ other: valid })],
] as const) {
  test(`moves a ${name} state file aside and starts empty`, () => {
    const dir = mkdtempSync(join(tmpdir(), "quota-resume-store-"));
    try {
      const file = join(dir, "state.json");
      writeFileSync(file, contents);
      const logs: string[] = [];

      const store = openStore(file, (message) => logs.push(message));

      assert.deepEqual(store.entries(), []);
      const moved = readdirSync(dir).filter((entry) => entry.startsWith("state.json.corrupt-"));
      assert.equal(moved.length, 1);
      assert.equal(readFileSync(join(dir, moved[0]), "utf8"), contents);
      assert.deepEqual(readdirSync(dir).filter((entry) => entry === "state.json"), []);
      assert.equal(logs.length, 1);
      assert.match(logs[0], new RegExp(moved[0].replace(/[.]/g, "\\.")));

      store.put({ ...valid, phase: "scheduled", source: "usage" });
      assert.deepEqual(openStore(file, () => {}).entries(), [valid]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
