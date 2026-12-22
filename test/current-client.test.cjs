const test = require('node:test');
const assert = require('node:assert/strict');
const { loadClient } = require('./current-client-harness.cjs');

async function ready() { const f = loadClient(); await f.flush(0); return f; }

function persist(f, element, value, event, key = 'title') {
    const previousValue = element.getAttribute(key);
    element.setAttribute(key, value);
    const declaration = { name: 'state', controls: [element.id], toggle: false, ops: [[key, value, 'value']] };
    f.callbacks.persist(declaration, { event, declarations: [declaration], assignments: [{ element, key, previousValue, value }] });
}

test('current client exposes setState and initializes the Events prefix', async () => {
    const f = await ready();
    assert.equal(typeof f.api.setState, 'function');
    assert.equal(typeof f.callbacks.persist, 'function');
});

test('programmatic writes normalize controls and preserve independent destinations', async () => {
    const f = await ready();
    const left = f.element('left', { title: 'left-original' });
    const right = f.element('right', { title: 'right-original' });
    f.attrs.set('left', left); f.attrs.set('right', right);
    assert.equal(await f.api.setState({ 'left,right': { title: 'changed' } }), true);
    const state = JSON.parse(f.storage.get('state'));
    assert.deepEqual(state.map(item => item.controls), [['left'], ['right']]);
    assert.deepEqual([left.getAttribute('title'), right.getAttribute('title')], ['changed', 'changed']);
    assert.deepEqual(state.map(item => item.originals[0][1][0][1].value), ['left-original', 'right-original']);
});

test('partial updates and unset preserve unrelated destination declarations', async () => {
    const f = await ready();
    const left = f.element('left'); const right = f.element('right');
    f.attrs.set('left', left); f.attrs.set('right', right);
    await f.api.setState({ left: { title: 'one', role: 'main' }, right: { title: 'two' } });
    await f.api.setState({ left: { $unset: ['title'] } });
    const state = JSON.parse(f.storage.get('state'));
    assert.equal(state.some(item => item.controls?.[0] === 'right' && item.ops[0][1] === 'two'), true);
    assert.equal(state.some(item => item.controls?.[0] === 'left' && item.ops.some(op => op[0] === 'title')), false);
    assert.equal(left.getAttribute('title'), null);
    assert.equal(left.getAttribute('role'), 'main');
});

test('replacement restores removed assignments without changing other destinations', async () => {
    const f = await ready();
    const left = f.element('left'); const right = f.element('right');
    f.attrs.set('left', left); f.attrs.set('right', right);
    await f.api.setState({ left: { title: 'one', role: 'main' }, right: { title: 'two' } });
    await f.api.setState({ left: { title: 'replacement' } }, { replace: true });
    const state = JSON.parse(f.storage.get('state'));
    assert.equal(left.getAttribute('title'), 'replacement');
    assert.equal(left.getAttribute('role'), null);
    assert.equal(right.getAttribute('title'), 'two');
    assert.equal(state.some(item => item.controls?.[0] === 'right' && item.ops[0][1] === 'two'), true);
    assert.deepEqual(state.find(item => item.controls?.[0] === 'left').ops, [['title', 'replacement', 'value']]);
});

test('empty assignment declarations do not create state or history entries', async () => {
    const f = await ready();
    assert.equal(await f.api.setState({ panel: {} }), false);
    assert.equal(f.storage.get('state'), '[]');
    assert.equal(f.history.entries.length, 1);
});

test('query-based programmatic declarations stay in the executable Events format', async () => {
    const f = await ready();
    const target = f.element('query-target', { 'data-query': '' });
    f.attrs.set(target.id, target);
    assert.equal(await f.api.setState({ '$document [data-query]': { title: 'query' } }), true);
    const state = JSON.parse(f.storage.get('state'));
    assert.equal(state[0].query, '$document [data-query]');
    assert.deepEqual(state[0].ops[0].slice(0, 2), ['title', 'query']);
});

test('same native Event batches callbacks, keeps the earliest original and latest assignment', async () => {
    const f = await ready();
    const target = f.element('target', { title: 'original' });
    f.attrs.set('target', target);
    const event = { timeStamp: 1 };
    const initialHistory = f.history.entries.length;
    persist(f, target, 'first', event);
    persist(f, target, 'latest', event);
    await f.flush(70);
    const state = JSON.parse(f.storage.get('state'));
    assert.equal(f.history.entries.length - initialHistory, 1);
    assert.equal(state[0].ops[0][1], 'latest');
    assert.equal(state[0].originals[0][1][0][1].value, 'original');
});

test('different native Events flush separately and retain destination originals', async () => {
    const f = await ready();
    const left = f.element('left', { title: 'left-original' });
    const right = f.element('right', { title: 'right-original' });
    f.attrs.set('left', left); f.attrs.set('right', right);
    const initialHistory = f.history.entries.length;
    persist(f, left, 'one', { timeStamp: 1 });
    persist(f, right, 'two', { timeStamp: 2 });
    await f.flush(0);
    assert.equal(f.history.entries.length - initialHistory, 1, 'the second Event immediately flushes the first');
    await f.flush(70);
    const state = JSON.parse(f.storage.get('state'));
    assert.equal(f.history.entries.length - initialHistory, 2);
    assert.deepEqual(state.map(item => item.ops[0][1]), ['one', 'two']);
    assert.deepEqual(state.map(item => item.originals[0][1][0][1].value), ['left-original', 'right-original']);
});

test('late callbacks from an earlier Event start a separate batch in arrival order', async () => {
    const f = await ready();
    const target = f.element('target', { title: 'original' });
    f.attrs.set('target', target);
    const initialHistory = f.history.entries.length;
    const first = { timeStamp: 1 }, second = { timeStamp: 2 };
    persist(f, target, 'first', first);
    persist(f, target, 'second', second);
    persist(f, target, 'late-first', first);
    await f.flush(70);
    const state = JSON.parse(f.storage.get('state'));
    assert.equal(f.history.entries.length - initialHistory, 3);
    assert.equal(state[0].ops[0][1], 'late-first');
    assert.equal(state[0].originals[0][1][0][1].value, 'original');
});

test('callbacks without native Events each create an independent interaction', async () => {
    const f = await ready();
    const target = f.element('target', { title: 'original' });
    f.attrs.set('target', target);
    const initialHistory = f.history.entries.length;
    persist(f, target, 'first');
    persist(f, target, 'second');
    await f.flush(0);
    assert.equal(f.history.entries.length - initialHistory, 1);
    await f.flush(70);
    assert.equal(f.history.entries.length - initialHistory, 2);
    assert.equal(JSON.parse(f.storage.get('state'))[0].ops[0][1], 'second');
});

test('Back navigation cancels a pending batch and rejects its late callback', async () => {
    const f = await ready();
    const target = f.element('target', { title: 'original' });
    f.attrs.set('target', target);
    await f.api.setState({ target: { title: 'persisted' } });
    const initialEntry = f.history.entries[0];
    const initialHistory = f.history.entries.length;
    const oldEvent = { timeStamp: 1 };
    persist(f, target, 'pending', oldEvent);
    f.context.window.dispatchEvent({ type: 'popstate', timeStamp: 10, state: initialEntry });
    await f.flush(5);
    const afterBackHistory = f.history.entries.length;
    persist(f, target, 'stale', oldEvent);
    await f.flush(70);
    assert.equal(f.history.entries.length, afterBackHistory);
    assert.equal(JSON.parse(f.storage.get('state')).length, 0);
    assert.equal(afterBackHistory, initialHistory);
});
