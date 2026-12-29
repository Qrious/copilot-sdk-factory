import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "../../bootstrap/build-images.sh");

/**
 * Runs the script with a stand-in docker and sudo (for k3s), which keep what
 * they are asked and build or import nothing. k3s lists each image with a
 * digest of its own, as after a good import.
 */
function run(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cf-build-images-"));
  writeFileSync(join(dir, "docker"), ["#!/usr/bin/env bash", `printf '%s\\n' "$*" >> "${dir}/docker-calls"`, ""].join("\n"));
  writeFileSync(join(dir, "sudo"), [
    "#!/usr/bin/env bash",
    'case "$*" in',
    '  *"images import"*) cat > /dev/null ;;',
    '  *"images ls"*) echo "REF TYPE DIGEST"; echo "image type sha256:${*: -1}" ;;',
    "esac",
    "",
  ].join("\n"));
  for (const name of ["docker", "sudo"]) chmodSync(join(dir, name), 0o755);
  const ran = spawnSync("bash", [script], { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, ...env } });
  const calls = existsSync(join(dir, "docker-calls")) ? readFileSync(join(dir, "docker-calls"), "utf8").trim().split("\n") : [];
  return { status: ran.status, out: ran.stdout, err: ran.stderr, builds: calls.filter((call) => call.startsWith("build")) };
}

test("the session image is built with the .NET SDKs DOTNET_CHANNELS names, and the control image without them", () => {
  const ran = run({ DOTNET_CHANNELS: "9.0.3xx 10.0 10.0.1xx" });
  assert.equal(ran.status, 0, ran.err);
  const [control, runner] = ran.builds;
  assert.ok(control!.includes("Dockerfile.control") && !control!.includes("DOTNET_CHANNELS"), control);
  assert.match(runner!, /-f Dockerfile\.runner --build-arg DOTNET_CHANNELS=9\.0\.3xx 10\.0 10\.0\.1xx -t localhost\/copilot-factory\/runner:dev/);
  assert.match(ran.out, /The session image gets the \.NET SDKs: 9\.0\.3xx 10\.0 10\.0\.1xx/);
});

test("without DOTNET_CHANNELS the session image gets the SDKs its Dockerfile names", () => {
  const ran = run();
  assert.equal(ran.status, 0, ran.err);
  assert.equal(ran.builds.length, 2);
  assert.ok(ran.builds.every((build) => !build.includes("--build-arg")), ran.builds.join("\n"));
});

test("DOTNET_CHANNELS that is not a list of channels is refused before anything is built", () => {
  const ran = run({ DOTNET_CHANNELS: "9.0; rm -rf ~" });
  assert.equal(ran.status, 1);
  assert.match(ran.err, /DOTNET_CHANNELS is a list of SDK channels/);
  assert.equal(ran.builds.length, 0);
});
