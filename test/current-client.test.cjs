const test = require('node:test');
const assert = require('node:assert/strict');
const { loadClient } = require('./current-client-harness.cjs');

async function ready() { const f = loadClient(); await f.flush(0); return f; }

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
