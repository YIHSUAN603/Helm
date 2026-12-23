import assert from "node:assert/strict";
import { test } from "node:test";
import { restoreAcpHistory, saveAcpHistory } from "../src/acp/conversation.ts";
import { decodeSessionUpdate } from "../src/acp/decode.ts";
import { dispatchAcpDrop, onAcpDrop } from "../src/acp/dropBus.ts";
import {
  attachmentNames, base64Length, capImages, imageBlock, imageDataUrl, imageLimitError, imageRejection,
  MAX_IMAGE_BASE64, MAX_IMAGE_BYTES, MAX_IMAGES, MAX_PROMPT_BYTES, promptTooLarge,
} from "../src/acp/images.ts";
import { userTimeline } from "../src/acp/timeline.ts";
import { appendUserPrompt, applyUpdate, createTranscript, TRANSCRIPT_TEXT_CAP } from "../src/acp/transcript.ts";

const big = "A".repeat(TRANSCRIPT_TEXT_CAP * 2);
const png = (data: string) => ({ type: "image", mimeType: "image/png", data }) as const;

test("image limits reject unsupported types, oversized files and too many images", () => {
  assert.equal(imageRejection([], "image/png", MAX_IMAGE_BYTES), undefined);
  assert.equal(imageRejection([], "image/svg+xml", 10), "type");
  assert.equal(imageRejection([], "image/bmp", 10), "type");
  assert.equal(imageRejection([], "image/png", MAX_IMAGE_BYTES + 1), "tooLarge");
  assert.equal(imageRejection(Array(MAX_IMAGES).fill({ data: "AAAA" }), "image/png", 3), "tooMany");
  const full = { data: "A".repeat(MAX_IMAGE_BASE64) };
  assert.equal(imageRejection([full], "image/png", MAX_IMAGE_BYTES), undefined);
  assert.equal(imageRejection([full, full], "image/png", MAX_IMAGE_BYTES), "total");
  assert.equal(imageLimitError([full, full]), undefined);
  assert.equal(imageLimitError([full, full, full]), "total");
  assert.equal(imageLimitError(Array(MAX_IMAGES + 1).fill({ data: "AAAA" })), "tooMany");
  assert.equal(base64Length(MAX_IMAGE_BYTES), MAX_IMAGE_BASE64);
});

test("a message at the attachment limits still fits the 16 MiB ACP line", () => {
  const full = { id: "1", mimeType: "image/png", data: "A".repeat(MAX_IMAGE_BASE64) };
  assert.equal(promptTooLarge([imageBlock(full), imageBlock(full)]), false);
  assert.equal(promptTooLarge([imageBlock(full), imageBlock(full), { type: "text", text: "x".repeat(MAX_PROMPT_BYTES - 2 * MAX_IMAGE_BASE64) }]), true);
});

test("data URLs are only built for raster types with base64 data", () => {
  assert.equal(imageDataUrl(png("eA==")), "data:image/png;base64,eA==");
  assert.equal(imageDataUrl({ mimeType: "image/svg+xml", data: "eA==" }), undefined);
  assert.equal(imageDataUrl(png("")), undefined);
  assert.equal(imageDataUrl(png("x\" onerror=\"1")), undefined);
});

test("images survive the text cap and do not consume the text budget", () => {
  let t = applyUpdate(createTranscript(), { sessionUpdate: "agent_message_chunk", content: png(big), messageId: "m" });
  t = applyUpdate(t, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after" }, messageId: "m" });
  const entry = t.entries[0];
  assert.ok(entry.kind === "agent");
  assert.equal(entry.text, "after");
  assert.deepEqual(entry.attachments, [png(big)]);
});

test("the image budget drops the oldest images first and keeps placeholders", () => {
  let t = appendUserPrompt(createTranscript(), "first", [png("AAAA")]);
  t = applyUpdate(t, { sessionUpdate: "tool_call", toolCallId: "a", title: "shot", content: [{ type: "content", content: png("BBBB") }] });
  t = appendUserPrompt(t, "last", [png("CCCC")]);
  assert.equal(capImages(t.entries, 12), t.entries);
  const [first, tool, last] = capImages(t.entries, 8);
  assert.ok(first.kind === "user" && tool.kind === "tool" && last.kind === "user");
  assert.deepEqual(first.attachments, [png("")]);
  assert.deepEqual(tool.tool.content, [{ type: "content", content: png("BBBB") }]);
  assert.deepEqual(last.attachments, [png("CCCC")]);
});

test("history keeps image labels without bytes", () => {
  const t = appendUserPrompt(createTranscript(), "", [png("eA=="), { type: "image", mimeType: "image/jpeg", data: "eA==" }]);
  const saved = saveAcpHistory(t.entries);
  assert.deepEqual(saved[0].fileNames, ["image-1.png", "image-2.jpeg"]);
  assert.equal(JSON.stringify(saved).includes("eA=="), false);
  assert.deepEqual(restoreAcpHistory(saved)[0].kind, "user");
  assert.equal(userTimeline(t.entries)[0].preview, "image-1.png image-2.jpeg");
  assert.deepEqual(attachmentNames([{ type: "text", text: "x" }]), []);
});

test("incoming images up to the per-image limit are decoded", () => {
  const decode = (data: string) => decodeSessionUpdate({
    sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: png(data) },
  });
  assert.ok(decode("A".repeat(MAX_IMAGE_BASE64)));
  assert.equal(decode("A".repeat(MAX_IMAGE_BASE64 + 4)), null);
});

test("dropped paths reach only the subscribed pane", () => {
  const seen: string[] = [];
  const stop = onAcpDrop("a", (paths) => seen.push(...paths));
  dispatchAcpDrop("b", ["/nope"]);
  dispatchAcpDrop("a", ["/x"]);
  stop();
  dispatchAcpDrop("a", ["/y"]);
  assert.deepEqual(seen, ["/x"]);
});
