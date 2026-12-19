import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspaceTools = createRequire(path.join(root, "../elements/package.json"));
const loadTool = name => {
    try { return require(name); }
    catch { return workspaceTools(name); }
};
const webpack = loadTool("webpack");
const { chromium } = loadTool("playwright");
const { factorySource } = require("./create-state-harness.cjs");
const output = await mkdtemp(path.join(tmpdir(), "cocreate-state-utils-events-"));
const entry = path.join(output, "parity-entry.js");
const eventsEntry = path.resolve(root, "../elements/src/events.js");
await writeFile(entry, `
import { getData, setData, queryElements } from "@cocreate/utils/browser";
import { createEngine } from ${JSON.stringify(eventsEntry)};
${factorySource}
window.__utils = { getData, setData, queryElements };
window.__createState = createState;
window.__eventEngine = createEngine(document, {
  queryElements,
  actions: { init() {} },
  evaluateAsync: ({ executeAST }) => executeAST
});
window.__eventEngine.initPrefix("event", ["click"]);
`);
const config = {
    mode: "development",
    target: "web",
    entry,
    output: { path: output, filename: "parity.js", iife: true },
    devtool: false,
    resolve: {
        alias: {
            "@cocreate/utils$": path.resolve(root, "../utils/src/browser.js"),
            "@cocreate/utils/browser$": path.resolve(root, "../utils/src/browser.js")
        },
        modules: [
            path.join(root, "../elements/node_modules"),
            path.join(root, "node_modules"),
            "node_modules"
        ]
    }
};
const build = () => new Promise((resolve, reject) => webpack(config, (error, stats) => {
    if (error) return reject(error);
    if (stats.hasErrors()) return reject(new Error(stats.toString({ all: false, errors: true })));
    const modules = stats.toJson({ modules: true }).modules || [];
    const names = modules.map(module => module.name || "");
    for (const module of ["modules/dom/getData.js", "modules/dom/setData.js", "modules/dom/applyElementData.js"]) {
        const leaf = module.split("/").at(-1);
        const matches = names.filter(name => name.includes(leaf));
        assert.ok(matches.some(name => name.includes("/utils/src/") || name.startsWith("../utils/src/")),
            `bundle must use current Utils ${module}; matched: ${matches.join(" | ")}`);
    }
    resolve();
}));
let browser;
const server = createServer(async (request, response) => {
    if (request.url === "/parity.js") {
        response.setHeader("content-type", "text/javascript");
        response.end(await readFile(path.join(output, "parity.js")));
        return;
    }
    response.setHeader("content-type", "text/html");
    response.end("<!doctype html><title>State and Events Utils parity</title><body></body>");
});

const markup = `
  <button id="event-source"
    event='{"title":"json","aria-label":"json","class":"active","style":"color: red; padding: 4px","disabled":false,"data.user.name":"json"}'
    event-on="click" event-controls="event-target"
    event.title="shared" event.aria-label="shared" event.class="active"
    event.style="color: red; padding: 4px" event.$model.deep.count="7"
    event.$model.record="called" event.$value="updated" event.disabled="true"
    event.data.user.name="Acme">event</button>
  <input id="event-target">
  <button id="state-source"
    state='{"title":"json","aria-label":"json","class":"active","style":"color: red; padding: 4px","disabled":false,"data.user.name":"json"}'
    state-on="click" state-controls="state-target"
    state.title="shared" state.aria-label="shared" state.class="active"
    state.style="color: red; padding: 4px" state.$model.deep.count="7"
    state.$model.record="called" state.$value="updated" state.disabled="true"
    state.data.user.name="Acme">state</button>
  <input id="state-target" state-id="state-target">
  <button id="event-query-source" event='{"title":"queried"}' event-on="click"
    event-query="$document #event-query-target">event query</button>
  <input id="event-query-target">
  <button id="state-query-source" state='{"title":"queried"}' state-on="click"
    state-query="$document #state-query-target">state query</button>
  <input id="state-query-target" state-id="state-query-target">
  <button id="event-cycle-source" event-on="click" event-controls="event-cycle-target"
    event.class="active,inactive">event cycle</button>
  <div id="event-cycle-target"></div>
  <button id="state-static-source" state-on="click" state-controls="state-static-target"
    state.class="active">state static</button>
  <div id="state-static-target" state-id="state-static-target"></div>`;

try {
    await build();
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const page = await browser.newPage();
    page.on("pageerror", error => { throw error; });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.addScriptTag({ url: `${await page.evaluate(() => location.origin)}/parity.js` });
    await page.evaluate(html => { document.body.innerHTML = html; }, markup);
    const result = await page.evaluate(async () => {
        const eventSource = document.querySelector("#event-source");
        const stateSource = document.querySelector("#state-source");
        const eventTarget = document.querySelector("#event-target");
        const stateTarget = document.querySelector("#state-target");
        eventTarget.model = { deep: { count: 0 }, record(value) { this.received = value; } };
        stateTarget.model = { deep: { count: 0 }, record(value) { this.received = value; } };

        const eventData = await __utils.getData({ elements: [eventSource], prefix: "event", normalize: false });
        const stateData = await __utils.getData({ elements: [stateSource], prefix: "state", normalize: false });
        const state = __createState({ root: document, window });
        await state.init();
        await new Promise(resolve => setTimeout(resolve, 30));
        const after = (element, name) => new Promise(resolve => element.addEventListener(name, resolve, { once: true }));
        const click = async (element, endEvent) => {
            const done = after(element, endEvent);
            element.click();
            await done;
        };

        await click(eventSource, "eventEnd");
        await click(stateSource, "stateEnd");
        const common = element => ({
            title: element.title,
            ariaLabel: element.getAttribute("aria-label"),
            class: element.className,
            color: getComputedStyle(element).color,
            padding: getComputedStyle(element).padding,
            nestedProperty: element.model.deep.count,
            method: element.model.received,
            value: element.value,
            disabled: element.disabled,
            nestedAttribute: element.getAttribute("data.user.name")
        });

        const eventQuerySource = document.querySelector("#event-query-source");
        const stateQuerySource = document.querySelector("#state-query-source");
        await click(eventQuerySource, "eventEnd");
        await click(stateQuerySource, "stateEnd");
        const queryResult = {
            event: document.querySelector("#event-query-target").title,
            state: document.querySelector("#state-query-target").title
        };

        const eventCycleSource = document.querySelector("#event-cycle-source");
        const stateStaticSource = document.querySelector("#state-static-source");
        const eventCycleTarget = document.querySelector("#event-cycle-target");
        const stateStaticTarget = document.querySelector("#state-static-target");
        await click(eventCycleSource, "eventEnd");
        await click(stateStaticSource, "stateEnd");
        const firstCycle = [eventCycleTarget.className, stateStaticTarget.className];
        await click(eventCycleSource, "eventEnd");
        await click(stateStaticSource, "stateEnd");
        const secondCycle = [eventCycleTarget.className, stateStaticTarget.className];

        stateTarget.title = "manually changed";
        await state.restore();
        const restoredTitle = stateTarget.title;
        const persisted = JSON.parse(sessionStorage.getItem("state") || "{}");
        state.dispose();
        __eventEngine.disconnect();
        return {
            eventData: { ...eventData },
            stateData: { ...stateData },
            eventResult: common(eventTarget),
            stateResult: common(stateTarget),
            queryResult,
            firstCycle,
            secondCycle,
            restoredTitle,
            persisted
        };
    });

    assert.deepEqual(result.stateData, result.eventData, "Utils getData should collect equivalent event/state declarations");
    assert.deepEqual(result.stateResult, result.eventResult, "Utils setData should apply overlapping attributes, properties, methods, classes, styles, and values equivalently");
    assert.deepEqual(result.queryResult, { event: "queried", state: "queried" }, "both prefixes should resolve their query destinations");
    assert.deepEqual(result.firstCycle, ["active", "active"]);
    assert.deepEqual(result.secondCycle, ["inactive", "active"], "Events cycles values; State reapplies persisted values");
    assert.equal(result.restoredTitle, "shared", "State restores from persisted session data");
    assert.equal(result.persisted["state-target"].title, "shared");
    console.log("State and Events Utils parity:", JSON.stringify(result));
} finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
    await rm(output, { recursive: true, force: true });
}
