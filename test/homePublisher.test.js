import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("../server/", import.meta.url));
const python = ["python3", "python"].find((cmd) => spawnSync(cmd, ["--version"]).status === 0);

test("home publisher retains Claude history across interrupted saves and restarts", { skip: !python && "no Python" }, () => {
  const run = spawnSync(python, ["-I", "-m", "unittest", "discover", "-s", server, "-p", "test_publish_home.py"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
});
