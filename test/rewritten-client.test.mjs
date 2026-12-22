import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../src/client.js", import.meta.url), "utf8");

test("rewritten client exposes only setState", () => {
    assert.match(source, /export\s*\{\s*setState\s*\};/);
    assert.match(source, /export\s+default\s*\{\s*setState\s*\};/);
    assert.doesNotMatch(source, /export\s+(?:async\s+)?function\s+(?!setState\b)/);
});

test("rewritten client uses local Elements Actions, Observer, and Utils contracts", () => {
    assert.match(source, /import\s*\{\s*actions\s*\}\s*from\s*["']@cocreate\/elements["']/);
    assert.match(source, /import\s+Observer\s+from\s*["']@cocreate\/observer["']/);
    for (const method of ["getData", "setData", "queryElements"])
        assert.match(source, new RegExp(`\\b${method}\\b`));
    assert.match(source, /actions\.init\s*\(\s*\{\s*name:\s*["']state["']/);
    assert.match(source, /end\(\)/);
});

test("rewritten client removes legacy identity and standalone observer implementations", () => {
    assert.doesNotMatch(source, /state-id|state-to|state_id|state_to|createState/);
    assert.doesNotMatch(source, /new\s+MutationObserver\s*\(/);
    assert.match(source, /Observer\.init\s*\(/);
});

test("persistent queries retain their literal document-relative key", () => {
    assert.match(source, /attributes\.getNamedItem\("state-query"\)\.value/);
    assert.match(source, /updates\[key\]\s*=\s*data/);
    assert.match(source, /key\.startsWith\("\$document"\)/);
    assert.doesNotMatch(source, /replace\(.*\$document|startsWith\("\$document"\).*replace/);
});

test("State server source is unchanged from the original baseline", async () => {
    const { execFileSync } = await import("node:child_process");
    const baseline = execFileSync("git", ["-C", new URL("..", import.meta.url).pathname,
        "diff", "a793cb4861683d268ad380707e0caec71b978380", "a8a8e7ce3c71c29fde9942d0f8f21992e9b64c75", "--", "src/server.js"], { encoding: "utf8" });
    assert.equal(baseline, "");
});
