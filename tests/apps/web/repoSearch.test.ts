import assert from "node:assert/strict";
import { test } from "node:test";
import { matchRepos } from "../../../apps/web/src/repoSearch.ts";

const repos = [
  { id: "orders-api", project: "Orders", repository: "orders-api" },
  { id: "portal-web", project: "Portal", repository: "customer-portal" },
  { id: "portal-orders", project: "Portal", repository: "portal-orders" },
  { id: "billing", project: "Finance", repository: "billing-service" },
];
const ids = (query: string) => matchRepos(repos, query).map((repo) => repo.id);

test("repo search: nothing typed lists every repository, in its own order", () => {
  assert.deepEqual(ids(""), ["orders-api", "portal-web", "portal-orders", "billing"]);
  assert.deepEqual(ids("   "), ["orders-api", "portal-web", "portal-orders", "billing"]);
});

test("repo search: every word has to fit, in the id, the project or the repository's name", () => {
  assert.deepEqual(ids("FINANCE"), ["billing"]);
  assert.deepEqual(ids("customer"), ["portal-web"]);
  assert.deepEqual(ids("portal orders"), ["portal-orders"]);
  assert.deepEqual(ids("nothing"), []);
});

test("repo search: an id that starts with what was typed comes first, then ids that hold it", () => {
  assert.deepEqual(ids("orders"), ["orders-api", "portal-orders"]);
  assert.deepEqual(ids("portal"), ["portal-web", "portal-orders"]);
  assert.deepEqual(ids("or"), ["orders-api", "portal-web", "portal-orders"]);
});
