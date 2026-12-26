import assert from "node:assert/strict";
import { test as check } from "node:test";
import { shouldFollow, type ScrollInput, type ScrollMark } from "../src/acp/scroll.ts";

const at = (top: number, height = 1000, client = 200): ScrollMark => ({ top, height, client });
const end = at(800);
const up: ScrollInput = { direction: "up" };
const down: ScrollInput = { direction: "down", end: 800 };
const drag: ScrollInput = { direction: "unknown" };

check("layout changes never stop following", () => {
  assert.equal(shouldFollow(true, end, at(800, 1500)), true, "content growth");
  assert.equal(shouldFollow(true, end, at(800, 1000, 120)), true, "viewport shrink");
  // 視窗變高時瀏覽器先夾住 scrollTop，接著內容又成長，捲動事件才到。
  assert.equal(shouldFollow(true, end, at(770, 1500, 230)), true, "clamp followed by growth");
  assert.equal(shouldFollow(true, at(0, 0, 0), at(0)), true, "shown again after being hidden");
});

check("moving up without user input keeps following", () => {
  assert.equal(shouldFollow(true, end, at(740)), true, "content shrank and returned to the same height");
  assert.equal(shouldFollow(true, end, at(0)), true, "programmatic scroll");
  assert.equal(shouldFollow(true, end, at(790), down), true, "a smooth scroll down still heading for the old end");
});

check("any user scroll away from the end stops following", () => {
  for (const input of [up, drag]) {
    assert.equal(shouldFollow(true, end, at(799), input), false, "the first pixel of a smooth scroll");
    assert.equal(shouldFollow(true, end, at(100), input), false);
    assert.equal(shouldFollow(true, end, at(780, 1030), input), false, "content grew before the scroll event");
    assert.equal(shouldFollow(true, end, at(800, 1030), input), true, "input that did not scroll up");
  }
  assert.equal(shouldFollow(false, at(790), at(790, 1010)), false, "small growth does not resume");
  assert.equal(shouldFollow(false, at(100), at(100, 1500)), false);
  assert.equal(shouldFollow(false, at(790), at(780), up), false, "moving up near the end");
});

check("returning to the end resumes following", () => {
  assert.equal(shouldFollow(false, at(700), at(780), down), true);
  assert.equal(shouldFollow(false, at(700), at(740), down), false);
  assert.equal(shouldFollow(false, at(600), at(600, 800)), true, "collapsed output puts the end in view");
});

check("reaching the previously measured end while content streams resumes following", () => {
  assert.equal(shouldFollow(false, at(700), at(800, 1080), down), true, "End or wheel");
  assert.equal(shouldFollow(false, at(700), at(800, 1080), drag), true, "scrollbar drag");
  assert.equal(shouldFollow(false, at(750, 1400), at(800, 1500), down), true, "the end moved several times during the animation");
  assert.equal(shouldFollow(false, at(600), at(700, 1080), down), false, "not there yet");
  assert.equal(shouldFollow(false, at(700), at(800, 1080)), false, "scroll anchoring is not user input");
  assert.equal(shouldFollow(false, at(700), at(800, 1080), up), false);
});

check("elastic overscroll settling at the end keeps following", () => {
  assert.equal(shouldFollow(true, at(815), end, up), true);
});

check("opening an output at the end pauses unless it barely grows", () => {
  assert.equal(shouldFollow(false, end, at(800, 1300)), false);
  assert.equal(shouldFollow(false, end, at(800, 1020)), true);
});
