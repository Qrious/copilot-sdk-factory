import assert from "node:assert/strict";
import { test } from "node:test";
import { liveChat } from "../../../apps/web/src/live.ts";

const chat = (over: Record<string, unknown> = {}) => ({ waiting: false, since: "2026-01-01T10:00:00Z", inbox: [] as string[], ...over });

test("no live chat unless a session is running that a person talks with", () => {
  assert.equal(liveChat({ status: "running" }), undefined);
  assert.equal(liveChat({ status: "pr_open", chat: chat() }), undefined);
});

test("a live chat is working in a turn and waiting between two, with the time it ends by itself", () => {
  assert.deepEqual(liveChat({ status: "running", chat: chat() }), { state: "working", stopping: false, queued: 0 });
  assert.deepEqual(liveChat({ status: "running", chat: chat({ stop: true }) }), { state: "working", stopping: true, queued: 0 });
  assert.deepEqual(liveChat({ status: "running", chat: chat({ waiting: true, until: "2026-01-01T10:20:00Z" }) }), { state: "waiting", stopping: false, queued: 0, until: "2026-01-01T10:20:00Z" });
});

test("a message that is not taken yet counts as work about to start, also after Finish", () => {
  assert.deepEqual(liveChat({ status: "running", chat: chat({ waiting: true, inbox: ["Go on"] }) }), { state: "working", stopping: false, queued: 1 });
  assert.equal(liveChat({ status: "running", chat: chat({ finish: true, inbox: ["Last thing"] }) })?.state, "working");
  assert.equal(liveChat({ status: "running", chat: chat({ waiting: true, finish: true }) })?.state, "finishing");
});
