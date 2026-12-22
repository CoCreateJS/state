import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const stateRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspace = path.resolve(stateRoot, "../..");
const elementsRoot = path.join(workspace, "modules/elements");
const require = createRequire(path.join(elementsRoot, "package.json"));
const webpack = require("webpack");
const { chromium } = require("playwright");
const chromiumCache = path.join(process.env.HOME || "/home/ubuntu", ".cache/ms-playwright");
const browserPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ||
    readdirSync(chromiumCache).filter(name => /^chromium-\d+$/.test(name))
        .sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)))
        .map(name => path.join(chromiumCache, name, "chrome-linux64/chrome"))
        .find(existsSync);
if (!browserPath) throw new Error("Chromium is not installed; set PLAYWRIGHT_CHROMIUM_EXECUTABLE.");

const output = await mkdtemp(path.join(tmpdir(), "cp08-state-client-"));
const config = {
    mode: "development",
    target: "web",
    entry: path.join(stateRoot, "test/rewritten-client.entry.js"),
    output: { path: output, filename: "state.bundle.js", iife: true },
    devtool: false,
    optimization: { minimize: false, splitChunks: false, runtimeChunk: false },
    resolve: { modules: [path.join(workspace, "node_modules"), path.join(elementsRoot, "node_modules"), "node_modules"] }
};

const stats = await new Promise((resolve, reject) => webpack(config, (error, result) => {
    if (error) return reject(error);
    if (result.hasErrors()) return reject(new Error(result.toString({ all: false, errors: true })));
    resolve(result.toJson({ all: false, modules: true }));
}));
const moduleNames = stats.modules.map(module => module.name || "");
for (const expected of ["./src/client.js", "../utils/src/modules/dom/getData.js",
    "../utils/src/modules/dom/setData.js", "../utils/src/modules/dom/queryElements.js",
    "../elements/src/actions.js", "../observer/src/index.js"]) {
    assert.ok(moduleNames.some(name => name.includes(expected)), `bundle must use local ${expected}; modules: ${moduleNames.join(" | ")}`);
}
assert.equal(moduleNames.filter(name => name.includes("./src/client.js")).length, 1,
    "the production graph must contain one State client implementation");

const failures = [];
let checkCount = 0;
const check = (label, actual, expected) => {
    checkCount++;
    try { assert.deepEqual(actual, expected); }
    catch (error) { failures.push({ label, actual, expected, error: error.message }); }
};
const server = createServer(async (request, response) => {
    if (request.url === "/state.bundle.js") {
        response.writeHead(200, { "content-type": "text/javascript" });
        response.end(await readFile(path.join(output, "state.bundle.js")));
        return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><meta charset="utf-8"><title>State validation</title>
        <button id="controls-source" state-controls="controls-target" state.hidden="true">controls</button>
        <div id="controls-target"></div>
        <button id="precedence-source" state-controls="preferred" state-query="$document .query-target[]" state.title="controls won">precedence</button>
        <div id="preferred"></div><div class="query-target"></div>
        <button id="query-source" state-query="$document .query-target[]" state.title="query value">query</button>
        <button id="query-attribute-source" state-query='$document [data-key="a.b"]' state.title="quoted selector">quoted query</button>
        <div data-key="a.b" class="quoted-query"></div>
        <button id="query-membership-source" state-query="$document .membership-target[]" state.title="member value">membership query</button>
        <div id="query-membership-target"></div>
        <button id="multi-source" state-controls="multi-one, multi-two" state.title="multi value">multiple</button>
        <div id="multi-one"></div><div id="multi-two"></div>
        <button id="precedence-data-source" state='{"title":"json value"}' state.title="dotted value" state-controls="precedence-data-target">data precedence</button>
        <div id="precedence-data-target"></div>
        <button id="late-source" state-controls="late-target" state.title="late value">late destination</button>
        <button id="action-source" actions="state,validation-tail" state-controls="action-target" state.hidden="true">action</button>
        <div id="action-target"></div>
        <div id="fallback-source" state.title="self value"></div>
        <button id="local-source" state-localstorage state-controls="local-target" state.title="local value">local</button>
        <div id="local-target"></div>
        <button id="local-marked-source" state-localstorage state-controls="local-marked-target" state.title="marked value">local marked</button>
        <div id="local-marked-target" state-localstorage></div>
        <button id="false-local-source" state-localstorage="false" state-controls="false-local-target" state.title="session only">false local</button>
        <div id="false-local-target" state-localstorage="false"></div>
        <div id="cross-tab-target" state-onstoragechange title="before cross-tab"></div>
        <div id="cross-tab-optout" state-onstoragechange="false" title="before opt-out"></div>
        <button id="dynamic-source" state-controls="dynamic-target" state.title="dynamic declaration">dynamic</button>
        <div id="dynamic-target"></div>
        <button id="dynamic-event-source" state-controls="dynamic-event-target" state.title="dynamic event">dynamic event</button>
        <div id="dynamic-event-target"></div>
        <div id="query-attribute-target" title="original attribute-query"></div>
        <button id="query-attribute-membership-source" state-query='$document [data-member="yes"]' state.title="attribute-query">attribute membership</button>
        <ul id="structural-query"><li id="structural-first"></li></ul>
        <button id="structural-query-source" state-query="$document #structural-query li + li[]" state.title="structural-query">structural query</button>
        <div id="template-wrapper" template><button id="template-source" state-controls="template-target" state.title="must not apply">template</button></div>
        <div id="template-target"></div>
        <div id="history-target"></div>
        <button id="native-state-action" actions="state" state-controls="native-action-target" state.hidden="true">native action</button>
        <div id="native-action-target"></div>
        <div id="nested-action" actions="state" state-controls="nested-target" state.title="outer action">
            <button id="nested-state-source" state-controls="nested-target" state.title="inner direct">nested</button>
        </div>
        <div id="nested-target"></div>
        <script src="/state.bundle.js"></script>`);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => typeof window.__stateSet === "function");
    check("named and default State exports expose the same setState function", await page.evaluate(() => ({
        same: window.__stateSet === window.__stateDefault.setState,
        keys: Object.keys(window.__stateDefault)
    })), { same: true, keys: ["setState"] });
    await page.evaluate(() => window.__stateActions.init({
        name: "validation-tail",
        callback: ({ end }) => { window.__tailCount = (window.__tailCount || 0) + 1; end(); }
    }));

    await page.click("#controls-source");
    await page.waitForFunction(() => document.querySelector("#controls-target").hidden);
    check("native ID destination and boolean assignment", await page.evaluate(() => ({
        hidden: document.querySelector("#controls-target").hidden,
        stored: JSON.parse(sessionStorage.getItem("state"))["controls-target"]
    })), { hidden: true, stored: { hidden: "true" } });

    await page.click("#precedence-source");
    check("state-controls precedes state-query", await page.evaluate(() => ({
        preferred: document.querySelector("#preferred").title,
        query: document.querySelector(".query-target").title,
        keys: Object.keys(JSON.parse(sessionStorage.getItem("state")))
    })), { preferred: "controls won", query: "", keys: ["controls-target", "preferred"] });

    await page.click("#query-source");
    check("persistent query key is stored literally and uses Utils queryElements", await page.evaluate(() => ({
        query: document.querySelector(".query-target").title,
        hasLiteralKey: Object.hasOwn(JSON.parse(sessionStorage.getItem("state")), "$document .query-target[]")
    })), { query: "query value", hasLiteralKey: true });

    await page.click("#query-membership-source");
    await page.locator("#query-membership-target").evaluate(element => element.classList.add("membership-target"));
    await page.waitForTimeout(100);
    check("existing element entering persistent query membership is restored",
        await page.locator("#query-membership-target").getAttribute("title"), "member value");
    const unchangedMembershipWrites = await page.evaluate(async () => {
        const element = document.querySelector("#query-membership-target");
        const original = Element.prototype.setAttribute;
        let titleWrites = 0;
        Element.prototype.setAttribute = function(name, value) {
            if (this === element && name === "title") titleWrites++;
            return original.call(this, name, value);
        };
        element.id = "query-membership-renamed";
        await new Promise(resolve => setTimeout(resolve, 100));
        Element.prototype.setAttribute = original;
        return titleWrites;
    });
    check("unchanged query membership does not reapply State after an unrelated ID change", unchangedMembershipWrites, 0);

    await page.click("#query-attribute-source");
    await page.click("#multi-source");
    await page.click("#precedence-data-source");
    await page.click("#late-source");
    await page.evaluate(() => {
        const target = document.createElement("div");
        target.id = "late-target";
        document.body.appendChild(target);
    });
    await page.waitForFunction(() => document.querySelector("#late-target")?.title === "late value");
    check("literal query syntax, multiple IDs, Utils declaration precedence, and deferred destination restore", await page.evaluate(() => ({
        quotedQuery: document.querySelector(".quoted-query").title,
        queryKey: Object.hasOwn(JSON.parse(sessionStorage.getItem("state")), '$document [data-key="a.b"]'),
        multiple: [document.querySelector("#multi-one").title, document.querySelector("#multi-two").title],
        precedence: document.querySelector("#precedence-data-target").title,
        deferred: document.querySelector("#late-target").title
    })), { quotedQuery: "quoted selector", queryKey: true,
        multiple: ["multi value", "multi value"], precedence: "dotted value", deferred: "late value" });

    await page.click("#action-source");
    await page.waitForFunction(() => document.querySelector("#action-target").hidden && window.__tailCount === 1);
    check("Actions chain activates State once and completes once", await page.evaluate(() => ({
        hidden: document.querySelector("#action-target").hidden,
        tail: window.__tailCount,
        stateKeys: Object.keys(JSON.parse(sessionStorage.getItem("state")))
    })), { hidden: true, tail: 1, stateKeys: ["controls-target", "preferred", "$document .query-target[]", "$document .membership-target[]",
        '$document [data-key="a.b"]', "multi-one", "multi-two", "precedence-data-target", "late-target", "action-target"] });

    await page.locator("#fallback-source").evaluate(element => element.click());
    check("source fallback persists by native ID", await page.evaluate(() => ({
        title: document.querySelector("#fallback-source").title,
        stored: JSON.parse(sessionStorage.getItem("state"))["fallback-source"]
    })), { title: "self value", stored: { title: "self value" } });

    await page.click("#local-source");
    await page.click("#local-marked-source");
    check("source-selected localStorage restores to target", await page.evaluate(() => ({
        unmarked: document.querySelector("#local-target").title,
        marked: document.querySelector("#local-marked-target").title,
        local: JSON.parse(localStorage.getItem("state"))
    })), { unmarked: "local value", marked: "marked value", local: {
        "local-target": { title: "local value" }, "local-marked-target": { title: "marked value" }
    } });

    await page.click("#false-local-source");
    check("explicit false selects session storage", await page.evaluate(() => ({
        title: document.querySelector("#false-local-target").title,
        session: JSON.parse(sessionStorage.getItem("state"))["false-local-target"],
        local: JSON.parse(localStorage.getItem("state"))["false-local-target"] || null
    })), { title: "session only", session: { title: "session only" }, local: null });

    await page.evaluate(async () => {
        await window.__stateSet({ "storage-conflict": { title: "local wins", hidden: "true" } }, { storage: "local" });
        await window.__stateSet({ "storage-conflict": { title: "session loses", role: "session" } });
        await window.__stateSet({ "unset-fallback": { title: "local fallback" } }, { storage: "local" });
        await window.__stateSet({ "unset-fallback": { title: "session value" } });
        await window.__stateSet({ "unset-fallback": { $unset: ["title"] } });
        await window.__stateSet({ "local-survives-history": { title: "local persistent" } }, { storage: "local" });
    });
    await page.evaluate(() => {
        const element = document.createElement("div"); element.id = "storage-conflict"; document.body.appendChild(element);
        const fallback = document.createElement("div"); fallback.id = "unset-fallback"; document.body.appendChild(fallback);
    });
    await page.waitForFunction(() => document.querySelector("#storage-conflict")?.title === "local wins");
    const conflict = await page.evaluate(() => {
        const element = document.querySelector("#storage-conflict");
        const fallback = document.querySelector("#unset-fallback");
        return { title: element.title, hidden: element.hidden, role: element.getAttribute("role"), fallback: fallback.title,
            local: JSON.parse(localStorage.getItem("state"))["storage-conflict"],
            session: JSON.parse(sessionStorage.getItem("state"))["storage-conflict"] };
    });
    check("session then local storage precedence and $unset reveals local value", conflict, {
        title: "local wins", hidden: true, role: "session", fallback: "local fallback",
        local: { title: "local wins", hidden: "true" }, session: { title: "session loses", role: "session" }
    });

    await page.evaluate(() => document.querySelector("#dynamic-source").setAttribute("state.title", "dynamic declaration"));
    await page.click("#dynamic-source");
    await page.waitForFunction(() => document.querySelector("#dynamic-target")?.title === "dynamic declaration");
    await page.evaluate(() => {
        const source = document.querySelector("#dynamic-event-source");
        source.setAttribute("state.title", "dynamic event");
        source.setAttribute("state-on", "change");
    });
    await page.locator("#dynamic-event-source").dispatchEvent("click");
    await page.locator("#dynamic-event-source").dispatchEvent("change");
    await page.waitForFunction(() => document.querySelector("#dynamic-event-target")?.title === "dynamic event");
    await page.click("#template-source");
    check("dynamic declaration and event discovery; template declarations are excluded", await page.evaluate(() => ({
        dynamic: document.querySelector("#dynamic-target").title,
        event: document.querySelector("#dynamic-event-target").title,
        template: document.querySelector("#template-target").title
    })), { dynamic: "dynamic declaration", event: "dynamic event", template: "" });

    await page.evaluate(() => {
        const subtree = document.createElement("section");
        subtree.innerHTML = '<button id="subtree-source" state-on="click,change,custom-state" state-controls="subtree-target" state.title="subtree value">subtree</button><div id="subtree-target"></div>';
        document.body.appendChild(subtree);
        window.__subtreeEnds = 0;
        document.querySelector("#subtree-source").addEventListener("stateEnd", () => window.__subtreeEnds++);
        window.__subtreeHistory = history.length;
    });
    await page.click("#subtree-source");
    await page.locator("#subtree-source").dispatchEvent("change");
    await page.locator("#subtree-source").evaluate(element => element.dispatchEvent(new CustomEvent("custom-state")));
    await page.waitForFunction(() => window.__subtreeEnds === 3 && document.querySelector("#subtree-target")?.title === "subtree value");
    check("inserted subtrees discover click, change and custom State events exactly once", await page.evaluate(() => ({
        ends: window.__subtreeEnds,
        history: history.length - window.__subtreeHistory,
        value: document.querySelector("#subtree-target").title
    })), { ends: 3, history: 3, value: "subtree value" });

    await page.click("#query-attribute-membership-source");
    await page.locator("#query-attribute-target").evaluate(element => element.setAttribute("data-member", "yes"));
    await page.waitForFunction(() => document.querySelector("#query-attribute-target")?.title === "attribute-query");
    await page.locator("#query-attribute-target").evaluate(element => element.removeAttribute("data-member"));
    await page.waitForFunction(() => document.querySelector("#query-attribute-target")?.title === "original attribute-query");
    await page.click("#structural-query-source");
    await page.evaluate(() => {
        const item = document.createElement("li"); item.id = "structural-second";
        document.querySelector("#structural-query").appendChild(item);
    });
    await page.waitForFunction(() => document.querySelector("#structural-second")?.title === "structural-query");
    await page.evaluate(() => document.querySelector("#structural-second").remove());
    await page.waitForFunction(() => !document.querySelector("#structural-second"));
    check("attribute and structural query membership enter and leave", await page.evaluate(() => ({
        attributeRestored: document.querySelector("#query-attribute-target").title,
        queryKey: Object.hasOwn(JSON.parse(sessionStorage.getItem("state")), '$document [data-member="yes"]'),
        structuralRemoved: !document.querySelector("#structural-second")
    })), { attributeRestored: "original attribute-query", queryKey: true, structuralRemoved: true });

    await page.evaluate(async () => {
        await window.__stateSet({ "eligibility-target": { title: "managed" } });
        const target = document.createElement("div"); target.id = "eligibility-target"; target.title = "original";
        document.body.appendChild(target);
    });
    await page.waitForFunction(() => document.querySelector("#eligibility-target")?.title === "managed");
    await page.locator("#eligibility-target").evaluate(element => element.setAttribute("set-data", "false"));
    await page.waitForTimeout(100);
    check("destination becoming ineligible restores its original attribute", await page.locator("#eligibility-target").getAttribute("title"), "original");

    await page.evaluate(async () => {
        await window.__stateSet({ "history-target": { title: "history first" } }, { title: "first title" });
        await window.__stateSet({ "history-target": { title: "history second" } }, { title: "second title" });
    });
    const backResult = await page.evaluate(async () => {
        await new Promise(resolve => { window.addEventListener("popstate", resolve, { once: true }); history.back(); });
        await new Promise(resolve => setTimeout(resolve, 30));
        return { title: document.title, state: JSON.parse(sessionStorage.getItem("state"))["history-target"], local: JSON.parse(localStorage.getItem("state"))["local-survives-history"] };
    });
    const forwardResult = await page.evaluate(async () => {
        await new Promise(resolve => { window.addEventListener("popstate", resolve, { once: true }); history.forward(); });
        await new Promise(resolve => setTimeout(resolve, 30));
        return { title: document.title, state: JSON.parse(sessionStorage.getItem("state"))["history-target"] };
    });
    check("back and forward restore session snapshots while local State persists", { backResult, forwardResult }, {
        backResult: { title: "first title", state: { title: "history first" }, local: { title: "local persistent" } },
        forwardResult: { title: "second title", state: { title: "history second" } }
    });

    const secondTab = await context.newPage();
    await secondTab.goto(`http://127.0.0.1:${server.address().port}`);
    await secondTab.evaluate(async () => {
        await window.__stateSet({ "cross-tab-target": { title: "updated cross-tab" }, "cross-tab-optout": { title: "must stay unchanged" } }, { storage: "local" });
    });
    await page.waitForFunction(() => document.querySelector("#cross-tab-target")?.title === "updated cross-tab");
    check("cross-tab local storage updates require explicit opt-in", await page.evaluate(() => ({
        optedIn: document.querySelector("#cross-tab-target").title,
        optedOut: document.querySelector("#cross-tab-optout").title
    })), { optedIn: "updated cross-tab", optedOut: "before opt-out" });
    await secondTab.close();

    await page.reload();
    await page.waitForFunction(() => typeof window.__stateSet === "function");
    await page.waitForFunction(() => document.querySelector("#local-marked-target")?.title === "marked value");
    check("reload restores session and local persisted State", await page.evaluate(() => ({
        local: document.querySelector("#local-marked-target").title,
        session: document.querySelector("#history-target")?.title || "",
        localStorage: !!JSON.parse(localStorage.getItem("state"))["local-marked-target"],
        sessionStorage: !!JSON.parse(sessionStorage.getItem("state"))["history-target"]
    })), { local: "marked value", session: "history second", localStorage: true, sessionStorage: true });

    await page.click("#native-state-action");
    await page.waitForFunction(() => document.querySelector("#native-action-target").hidden);
    check("standalone Actions State activation does not need an Actions chain", await page.evaluate(() => ({
        hidden: document.querySelector("#native-action-target").hidden
    })), { hidden: true });

    await page.evaluate(() => { window.__historyBeforeNested = history.length; document.querySelector("#nested-state-source").click(); });
    await page.waitForFunction(() => document.querySelector("#nested-target").title === "outer action" ||
        document.querySelector("#nested-target").title === "inner direct");
    check("nested State declaration and ancestor State action outcome", await page.evaluate(() => ({
        title: document.querySelector("#nested-target").title,
        historyDelta: history.length - window.__historyBeforeNested,
        stored: JSON.parse(sessionStorage.getItem("state"))["nested-target"]
    })), { title: "outer action", historyDelta: 1, stored: { title: "outer action" } });

    const reinsertResult = await page.evaluate(async () => {
        const target = document.createElement("div");
        target.id = "reinsert-target";
        target.title = "original value";
        document.body.appendChild(target);
        await window.__stateSet({ "reinsert-target": { title: "persisted value" } });
        target.remove();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        document.body.appendChild(target);
        await new Promise((resolve, reject) => {
            const started = performance.now();
            const check = () => target.title === "persisted value" ? resolve() :
                performance.now() - started > 2000 ? reject(new Error("reinserted target did not restore")) : requestAnimationFrame(check);
            check();
        });
        await window.__stateSet({ "reinsert-target": { $unset: ["title"] } });
        return target.title;
    });
    check("remove and reinsert retains the original attribute for later state removal", reinsertResult, "original value");

    check("browser runtime reports no errors", errors, []);
    console.log(JSON.stringify({ browser: browserPath, modules: moduleNames.length,
        localModules: moduleNames.filter(name => /(?:\.\.\/)?(?:state|elements|observer|utils)\/src\//.test(name)).length,
        checks: checkCount, failures }, null, 2));
    assert.equal(failures.length, 0, "State rewritten-client browser assertions failed");
} finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
    await rm(output, { recursive: true, force: true });
}
