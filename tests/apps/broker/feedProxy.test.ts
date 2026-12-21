import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "@cf/shared";
import { feedTarget } from "../../../apps/broker/src/feedProxy.ts";

const config = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  feeds:
    - { project: Source A, name: shared }
    - { name: org-wide }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
`);

const target = (path: string, host = "pkgs.dev.azure.com", method = "GET") => feedTarget(config, method, host, path);
const url = (path: string, host?: string, method?: string) => {
  const result = target(path, host, method);
  return "url" in result ? result.url : `refused ${result.status}: ${result.refused}`;
};

test("feeds listed in factory.yaml are forwarded to pkgs.dev.azure.com with the same path", () => {
  assert.equal(url("/contoso/Source%20A/_packaging/shared/nuget/v3/index.json"), "https://pkgs.dev.azure.com/contoso/Source%20A/_packaging/shared/nuget/v3/index.json");
  assert.equal(url("/contoso/_packaging/org-wide/nuget/v3/flat2/foo/index.json"), "https://pkgs.dev.azure.com/contoso/_packaging/org-wide/nuget/v3/flat2/foo/index.json");
  assert.equal(url("/Contoso/source%20a/_packaging/SHARED@Release/nuget/v3/index.json?x=1"), "https://pkgs.dev.azure.com/contoso/source%20a/_packaging/SHARED@Release/nuget/v3/index.json?x=1", "names ignore case; views and queries pass");
  assert.equal(url("/Source%20A/_packaging/shared/npm/registry/left-pad", "contoso.pkgs.visualstudio.com"), "https://pkgs.dev.azure.com/contoso/Source%20A/_packaging/shared/npm/registry/left-pad", "the legacy host");
  assert.equal(url("/contoso/Source%20A/_packaging/shared/nuget/v3/index.json", "pkgs.dev.azure.com", "HEAD").startsWith("https://"), true);
});

test("everything else is refused", () => {
  assert.match(url("/contoso/Source%20A/_packaging/shared/nuget/v2", "pkgs.dev.azure.com", "PUT"), /^refused 405/);
  assert.match(url("/contoso/Source%20A/_packaging/shared/nuget/v2/", "pkgs.dev.azure.com", "DELETE"), /^refused 405/);
  assert.match(url("/contoso/Source%20A/_packaging/other/nuget/v3/index.json"), /^refused 403: The feed Source A\/other is not listed/);
  assert.match(url("/contoso/_packaging/shared/nuget/v3/index.json"), /^refused 403/, "a project feed is not the organization feed of the same name");
  assert.match(url("/contoso/Other/_packaging/org-wide/nuget/v3/index.json"), /^refused 403/, "and the other way round");
  assert.match(url("/fabrikam/_packaging/org-wide/nuget/v3/index.json"), /^refused 403: Only the contoso/);
  assert.match(url("/_packaging/org-wide/nuget/v3/index.json", "fabrikam.pkgs.visualstudio.com"), /^refused 403/);
  assert.match(url("/contoso/Source%20A/_apis/git/repositories"), /^refused 403: Only Azure Artifacts feeds/);
  assert.match(url("/contoso/Source%20A/_packaging/shared"), /^refused 403: Not a feed request/);
  assert.match(url("/contoso/Source%20A/_packaging/shared/%2e%2e/%2e%2e/other/nuget"), /^refused 400/);
  assert.match(url("/contoso/Source%20A/_packaging/shared/nuget/%2Fetc"), /^refused 400/);
});
