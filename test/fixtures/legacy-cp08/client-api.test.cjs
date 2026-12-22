const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../src/client.js'), 'utf8');

function loadStateApi() {
    const stores = {
        session: new Map(),
        local: new Map()
    };
    const storage = values => ({
        getItem: key => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, String(value))
    });
    const history = { entries: [], pushState(state) { this.entries.push(state); } };
    const context = vm.createContext({
        sessionStorage: storage(stores.session),
        localStorage: storage(stores.local),
        document: { title: 'State test' },
        history,
        location: { href: 'https://example.test/' },
        syncActiveState() {},
        _getStateId() {},
        _unsetStateId() {}
    });
    const start = source.indexOf('function getStoredState(');
    const end = source.indexOf('async function stateAttributes(', start);
    vm.runInContext(source.slice(start, end), context);
    return { setState: context.setState, stores, history };
}

test('setState preserves the session-storage default and history envelope', () => {
    const { setState, stores, history } = loadStateApi();
    assert.equal(setState({ panel: { hidden: true } }), true);
    assert.deepEqual(JSON.parse(stores.session.get('state')), { panel: { hidden: true } });
    assert.equal(stores.local.has('state'), false);
    assert.equal(history.entries[0].sessionState, stores.session.get('state'));
});

test('setState supports the existing localStorage option', () => {
    const { setState, stores, history } = loadStateApi();
    assert.equal(setState({ panel: { hidden: false } }, { localStorage: true }), true);
    assert.deepEqual(JSON.parse(stores.local.get('state')), { panel: { hidden: false } });
    assert.equal(stores.session.has('state'), false);
    assert.equal(history.entries[0].localState, stores.local.get('state'));
});
