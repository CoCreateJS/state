import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const elements = path.resolve(process.env.COCREATE_ELEMENTS_PATH || path.join(root, '../elements'));
const utils = path.resolve(process.env.COCREATE_UTILS_PATH || path.join(root, '../utils'));
const toolModules = path.resolve(process.env.COCREATE_TEST_NODE_MODULES || path.join(elements, 'node_modules'));
const workspaceTools = createRequire(process.env.COCREATE_TEST_TOOLS || path.join(elements, 'package.json'));
const loadTool = name => { try { return require(name); } catch { return workspaceTools(name); } };
const webpack = loadTool('webpack');
const { chromium } = loadTool('playwright');
const output = await mkdtemp(path.join(tmpdir(), 'state-current-client-'));
const entry = path.join(output, 'entry.js');
await writeFile(entry, `import state, { setState } from ${JSON.stringify(path.join(root, 'src/client.js'))}; window.__state = state; window.__setState = setState;`);
const config = {
    mode: 'development', target: 'web', entry, output: { path: output, filename: 'client.js', iife: true }, devtool: false,
    resolve: {
        alias: {
            '@cocreate/elements$': path.join(elements, 'src/index.js'),
            '@cocreate/utils$': path.join(utils, 'src/browser.js'),
            '@cocreate/utils/browser$': path.join(utils, 'src/browser.js'),
            '@cocreate/observer$': path.join(toolModules, '@cocreate/observer/src/index.js')
        },
        modules: [toolModules, 'node_modules']
    }
};
const build = () => new Promise((resolve, reject) => webpack(config, (error, stats) => {
    if (error) return reject(error);
    if (stats.hasErrors()) return reject(new Error(stats.toString({ all: false, errors: true })));
    resolve(stats.toJson({ modules: true }));
}));
let browser;
const server = createServer(async (request, response) => {
    if (request.url === '/client.js') { response.setHeader('content-type', 'text/javascript'); response.end(await readFile(path.join(output, 'client.js'))); return; }
    response.setHeader('content-type', 'text/html');
    response.end(`<!doctype html><title>State test</title>
      <button id="one" state-on="click" state-controls="a b" state.title="one">one</button>
      <button id="two" state-on="click" state-controls="a" state.title="two">two</button>
      <div id="a" title="original-a"></div><div id="b" title="original-b"></div>
      <button id="query-write">query</button><main id="query-root"></main><script src="/client.js"></script>`);
});
try {
    const graph = await build();
    const names = graph.modules.map(module => module.name || '');
    assert.ok(names.some(name => path.resolve(root, name).startsWith(utils) && name.includes('setData')), `bundle should resolve requested local Utils: ${names.filter(name => name.includes('setData')).join(' | ')}`);
    assert.ok(names.some(name => path.resolve(root, name).startsWith(elements) && name.includes('events.js')), `bundle should resolve requested local Elements: ${names.filter(name => name.includes('events')).join(' | ')}`);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const page = await browser.newPage();
    page.on('pageerror', error => { console.error('Browser page error:', error); });
    page.on('console', message => { if (message.type() === 'error') console.error('Browser console:', message.text()); });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForTimeout(100);
    const result = await page.evaluate(async () => {
        const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
        const wait = async predicate => { for (let i = 0; i < 100; i++) { if (predicate()) return; await pause(10); } throw Error(`State wait timed out: ${JSON.stringify({ a: document.querySelector('#a').outerHTML, b: document.querySelector('#b').outerHTML, state: sessionStorage.getItem('state'), history: history.length })}`); };
        const a = document.querySelector('#a'), b = document.querySelector('#b');
        const writes = { a: 0, b: 0 };
        for (const [name, element] of Object.entries({ a, b })) {
            const set = element.setAttribute.bind(element);
            element.setAttribute = (...args) => { writes[name]++; return set(...args); };
        }
        let historyBase = history.length;
        document.querySelector('#one').click();
        await wait(() => a.title === 'one' && b.title === 'one' && JSON.parse(sessionStorage.getItem('state') || '[]').length === 2);
        const writesAfterFirst = { ...writes };
        const first = JSON.parse(sessionStorage.getItem('state'));
        const firstHistoryDelta = history.length - historyBase;
        document.querySelector('#two').click();
        await wait(() => a.title === 'two' && JSON.parse(sessionStorage.getItem('state') || '[]').some(item => item.controls?.[0] === 'a' && item.ops[0][1] === 'two'));
        const writesAfterSecond = { ...writes };
        const secondHistoryDelta = history.length - historyBase;
        const back = new Promise(resolve => addEventListener('popstate', resolve, { once: true })); history.back(); await back; await wait(() => a.title === 'one');
        const afterBack = [a.title, b.title];
        const backToOriginal = new Promise(resolve => addEventListener('popstate', resolve, { once: true })); history.back(); await backToOriginal;
        await wait(() => a.title === 'original-a' && b.title === 'original-b');
        const restoredOriginals = [a.title, b.title];
        const forwardToOne = new Promise(resolve => addEventListener('popstate', resolve, { once: true })); history.forward(); await forwardToOne; await wait(() => a.title === 'one');
        const forward = new Promise(resolve => addEventListener('popstate', resolve, { once: true })); history.forward(); await forward; await wait(() => a.title === 'two');
        const afterForward = [a.title, b.title];
        const queryState = { '$document [data-query-target]': { title: 'query-restored' } };
        await window.__setState(queryState);
        const added = document.createElement('div'); added.setAttribute('data-query-target', ''); document.body.append(added);
        await wait(() => added.title === 'query-restored');
        const queryValue = added.title;
        const rapidA = document.createElement('button');
        rapidA.setAttribute('state-on', 'click');
        rapidA.setAttribute('state-controls', 'rapid-a');
        rapidA.setAttribute('state.title', 'rapid-one');
        const rapidB = document.createElement('button');
        rapidB.setAttribute('state-on', 'click');
        rapidB.setAttribute('state-controls', 'rapid-b');
        rapidB.setAttribute('state.title', 'rapid-two');
        const rapidTargetA = document.createElement('div'); rapidTargetA.id = 'rapid-a';
        const rapidTargetB = document.createElement('div'); rapidTargetB.id = 'rapid-b';
        document.body.append(rapidTargetA, rapidTargetB, rapidA, rapidB);
        await pause(20);
        const rapidHistoryBase = history.length;
        rapidA.click(); rapidB.click();
        await wait(() => rapidTargetA.title === 'rapid-one' && rapidTargetB.title === 'rapid-two');
        await pause(80);
        const rapidHistoryDelta = history.length - rapidHistoryBase;
        return { first: first.map(item => item.controls), firstHistoryDelta, secondHistoryDelta, afterBack, restoredOriginals, afterForward, queryValue, writesAfterFirst, writesAfterSecond,
            rapidHistoryDelta, session: JSON.parse(sessionStorage.getItem('state')) };
    });
    await page.reload();
    await page.waitForTimeout(150);
    result.restoredReload = await page.evaluate(() => [document.querySelector('#a').title, document.querySelector('#b').title]);
    result.popMetadataSync = await page.evaluate(async () => {
        const target = document.createElement('div');
        target.id = 'pop-metadata-target';
        target.title = 'before-pop';
        document.body.append(target);
        await new Promise(resolve => setTimeout(resolve, 30));
        const declaration = { name: 'state', controls: [target.id], toggle: false,
            ops: Array.from({ length: 10 }, (_, i) => [`data-pop-${i}`, `value-${i}`, 'value']) };
        history.pushState({ sessionState: [declaration], title: document.title, url: location.href }, '', location.href);
        const back = new Promise(resolve => addEventListener('popstate', resolve, { once: true }));
        history.back(); await back;
        const forward = new Promise(resolve => addEventListener('popstate', resolve, { once: true }));
        history.forward(); await forward;
        for (let i = 0; i < 100 && !JSON.parse(sessionStorage.getItem('state') || '[]')[0]?.originals; i++)
            await new Promise(resolve => setTimeout(resolve, 5));
        const stored = JSON.parse(sessionStorage.getItem('state') || '[]');
        return { title: target.title, assignedCount: Array.from({ length: 10 }, (_, i) => target.getAttribute(`data-pop-${i}`)).filter(Boolean).length,
            operationCount: stored[0]?.ops.length, originalCount: stored[0]?.originals?.length,
            synchronized: JSON.stringify(stored) === JSON.stringify(history.state.sessionState) };
    });
    assert.deepEqual(result.first, [['a'], ['b']]);
    assert.equal(result.firstHistoryDelta, 1, 'one native Event creates one history entry');
    assert.deepEqual(result.writesAfterFirst, { a: 1, b: 1 }, 'each native declaration applies once');
    assert.deepEqual(result.writesAfterSecond, { a: 2, b: 1 }, 'the second interaction changes only a');
    assert.equal(result.secondHistoryDelta, 2, 'independent native interactions create separate entries');
    assert.deepEqual(result.afterBack, ['one', 'one']);
    assert.deepEqual(result.restoredOriginals, ['original-a', 'original-b']);
    assert.deepEqual(result.afterForward, ['two', 'one']);
    assert.equal(result.queryValue, 'query-restored', 'Observer restores query declarations on a later matching destination without an ID');
    assert.equal(result.rapidHistoryDelta, 2, 'back-to-back native Events create separate history entries');
    assert.deepEqual(result.restoredReload, ['two', 'one']);
    assert.deepEqual(result.popMetadataSync, { title: 'before-pop', assignedCount: 10, operationCount: 10, originalCount: 10, synchronized: true });
    assert.equal(result.session.some(item => Object.hasOwn(item, 'originals')), true);
    console.log('Current State browser regression:', JSON.stringify(result));
} finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
    await rm(output, { recursive: true, force: true });
}
