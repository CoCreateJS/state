const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadClient() {
    const source = fs.readFileSync(path.join(__dirname, '../src/client.js'), 'utf8')
        .replace(/^import \{ events \} from "@cocreate\/elements";$/m, 'const { events } = imports.elements;')
        .replace(/^import Observer from "@cocreate\/observer";$/m, 'const Observer = imports.observer;')
        .replace(/^import \{ queryElements \} from "@cocreate\/utils\/browser";$/m, 'const { queryElements } = imports.utils;')
        .replace(/^export \{ setState \};$/m, '')
        .replace(/^export default \{ setState \};$/m, '');
    const storage = new Map();
    const attrs = new Map();
    const listeners = new Map();
    const element = (id, initial = {}) => {
        const values = new Map(Object.entries(initial));
        return { id, nodeType: 1, parentElement: null, getAttribute: key => values.has(key) ? values.get(key) : null,
            hasAttribute: key => values.has(key), setAttribute: (key, value) => values.set(key, String(value)),
            removeAttribute: key => values.delete(key), querySelectorAll: () => [], contains: child => child === this,
            values, get attrs() { return Object.fromEntries(values); } };
    };
    const doc = { title: 'State test', visibilityState: 'visible', getElementById: id => attrs.get(id),
        querySelectorAll: selector => [...attrs.values()].filter(item => selector === '[data-query]' ? item.hasAttribute('data-query') : false),
        addEventListener(name, fn) { listeners.set(`doc:${name}`, fn); } };
    const history = { state: null, entries: [], pushState(state) { this.state = state; this.entries.push(state); },
        replaceState(state) { this.state = state; if (this.entries.length) this.entries[this.entries.length - 1] = state; else this.entries.push(state); } };
    const callbacks = {};
    const observer = { init(options) { callbacks.observer = options; }, uninit() {} };
    const context = vm.createContext({ console, setTimeout, clearTimeout, performance, JSON, Set, Map, WeakMap, Object, Array, Number, String, Promise,
        document: doc, location: { href: 'https://example.test/' }, history, navigator: {},
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        window: { history, sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) },
            addEventListener(name, fn) { listeners.set(name, fn); }, dispatchEvent(event) { listeners.get(event.type)?.(event); } },
        imports: { observer, utils: { queryElements: ({ selector }) => doc.querySelectorAll(selector) }, elements: { events: {
            initPrefix(config) { callbacks.persist = config.state.execute; },
            async execute(declaration, { destinations = [], assignments = [] } = {}) {
                for (const target of destinations) for (const [key, value] of declaration.ops) {
                    const previousValue = target.getAttribute(key);
                    if (key === "$removeAttribute") target.removeAttribute(value);
                    else if (value === null) target.removeAttribute(key); else target.setAttribute(key, value);
                    assignments.push({ element: target, key, previousValue, value });
                }
            }
        } } }
    });
    context.window.document = doc;
    vm.runInContext(`${source}\n;globalThis.__api = { setState };`, context);
    const flush = async (delay = 0) => new Promise(resolve => setTimeout(resolve, delay));
    return { api: context.__api, context, callbacks, history, storage, doc, element, attrs, flush };
}
module.exports = { loadClient };
