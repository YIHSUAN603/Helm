import assert from "node:assert/strict";
import { focusAfterStage, type StageSectionLike } from "../src/components/ChangedFilesPanel/stageFocus.ts";

function files(...paths: string[]) {
  return paths.map((path) => ({ path }));
}

const sections: StageSectionLike[] = [
  { scope: "unstaged", files: files("conflict.ts") },
  { scope: "staged", files: files("a.ts", "b.ts", "c.ts") },
  { scope: "unstaged", files: files("d.ts", "e.ts") },
  { scope: "unstaged", files: files("new.ts") },
];

// Next row of the same section wins.
assert.deepEqual(focusAfterStage(sections, "a.ts", "staged"), { path: "b.ts", scope: "staged" });
assert.deepEqual(focusAfterStage(sections, "d.ts", "unstaged"), { path: "e.ts", scope: "unstaged" });

// The last row falls back to the previous one.
assert.deepEqual(focusAfterStage(sections, "c.ts", "staged"), { path: "b.ts", scope: "staged" });
assert.deepEqual(focusAfterStage(sections, "e.ts", "unstaged"), { path: "d.ts", scope: "unstaged" });

// A section's only row leaves nothing to focus; never jumps into another section.
assert.equal(focusAfterStage(sections, "new.ts", "unstaged"), null);
assert.equal(focusAfterStage(sections, "conflict.ts", "unstaged"), null);

// The scope decides which copy of a partially staged file is meant.
const partial: StageSectionLike[] = [
  { scope: "staged", files: files("x.ts", "y.ts") },
  { scope: "unstaged", files: files("w.ts", "x.ts") },
];
assert.deepEqual(focusAfterStage(partial, "x.ts", "staged"), { path: "y.ts", scope: "staged" });
assert.deepEqual(focusAfterStage(partial, "x.ts", "unstaged"), { path: "w.ts", scope: "unstaged" });

// Unknown rows and empty lists.
assert.equal(focusAfterStage(sections, "missing.ts", "staged"), null);
assert.equal(focusAfterStage([], "a.ts", "staged"), null);
