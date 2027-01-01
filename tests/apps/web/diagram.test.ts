import assert from "node:assert/strict";
import { test } from "node:test";
import type { ComponentDiagram } from "@cf/shared";
import { BOX, layout } from "../../../apps/web/src/diagram.ts";

const diagram = (names: string[], links: Array<[string, string]>): ComponentDiagram => ({
  parts: names.map((name) => ({ name, type: "component", change: "new", path: `src/${name}`, what: "" })),
  links: links.map(([from, to]) => ({ from, to, what: "", change: "new" })),
});

test("diagram layout: who calls stands above who is called, and an arrow to the next box goes straight down", () => {
  const { parts, links } = layout(diagram(["Queue", "Api", "Client"], [["Client", "Api"], ["Api", "Queue"]]));
  assert.deepEqual(parts.map((p) => p.name), ["Client", "Api", "Queue"]);
  assert.deepEqual(links.map((l) => [l.number, l.from, l.lane]), [[1, "Client", undefined], [2, "Api", undefined]]);
  assert.equal(links[0]!.y1, parts[0]!.y + BOX);
  assert.equal(links[0]!.y2, parts[1]!.y);
});

test("diagram layout: an arrow past a box, or a second one between the same two, runs beside them, and none share a lane where they overlap", () => {
  const { links, lanes } = layout(diagram(["A", "B", "C"], [["A", "B"], ["A", "B"], ["A", "C"], ["B", "C"]]));
  const beside = links.filter((l) => l.lane !== undefined);
  assert.deepEqual(beside.map((l) => `${l.from}${l.to}`), ["AB", "AC"]);
  assert.equal(lanes, 2);
  assert.notEqual(beside[0]!.lane, beside[1]!.lane);
  assert.equal(new Set(beside.flatMap((l) => [l.y1, l.y2])).size, 4);
});

test("diagram layout: parts that call each other in a circle are all placed once", () => {
  const { parts, links } = layout(diagram(["A", "B"], [["A", "B"], ["B", "A"]]));
  assert.deepEqual(parts.map((p) => p.name), ["A", "B"]);
  assert.equal(links.length, 2);
});
