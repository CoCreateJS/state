import { actions } from "@cocreate/elements";
import Observer from "@cocreate/observer";
import { getData, setData, queryElements } from "@cocreate/utils/browser";

const ids = value => typeof value === "string" ? [...new Set(value.split(",").map(id => id.trim()).filter(Boolean))] : [];
const safe = key => typeof key === "string" && !!key && !["__proto__", "constructor", "prototype"].includes(key.toLowerCase());
const read = storage => {
    try {
        const data = JSON.parse(storage.getItem("state") || "{}");
        return data && typeof data === "object" && !Array.isArray(data) ? data : {};
    } catch { return {}; }
};

const { sessionStorage, localStorage } = window;
const getStorage = element => (element.hasAttribute("state-localstorage") && element.getAttribute("state-localstorage") !== "false") ||
    (element.hasAttribute("state-onstoragechange") && element.getAttribute("state-onstoragechange") !== "false")
    ? localStorage : sessionStorage;
const history = window.history;
const listeners = new WeakMap();
const pending = new Set();
const originals = new WeakMap();
const active = new Set();
let queryMembers = new Map();
let queryPending = false;
const eligible = element => !element.closest?.("[template]") && element.getAttribute?.("state-set-data") !== "false" && element.getAttribute?.("set-data") !== "false";
let initialized = false;
const resolve = key => key.startsWith("$document")
    ? queryElements({ element: document, selector: key })
    : [document.getElementById(key)].filter(Boolean);
const snapshot = () => ({
    sessionState: JSON.stringify(read(sessionStorage)),
    title: document.title, url: window.location.href
});
async function sync() {
    const service = window.navigator.serviceWorker;
    if (!service) return;
    const worker = service.controller || (await service.ready).active;
    worker?.postMessage({ action: "setActiveState",
        state: sessionStorage.getItem("state") || "{}",
        theme: window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light" });
}
async function restore(elements, changed, storage) {
    const destinations = new Map();
    const members = new Map();
    for (const area of [sessionStorage, localStorage]) {
        for (const [key, data] of Object.entries(read(area))) {
            if (!safe(key) || !data || typeof data !== "object" || Array.isArray(data)) continue;
            const targets = resolve(key);
            if (key.startsWith("$document")) members.set(key, new Set(targets));
            for (const element of targets) {
                if (!eligible(element)) continue;
                let entry = destinations.get(element);
                if (!entry) destinations.set(element, entry = { data: Object.create(null), changed: false });
                Object.assign(entry.data, data);
                if (!changed || ((!storage || area === storage) && changed.has(key))) entry.changed = true;
            }
        }
    }
    queryMembers = members;
    for (const element of active)
        if (!element.isConnected) active.delete(element);
    for (const element of elements || new Set([...destinations.keys(), ...active])) {
        const entry = destinations.get(element);
        const data = entry?.data || {};
        let previous = originals.get(element);
        if (changed && !entry?.changed && !previous) continue;
        if (!previous && !Object.keys(data).length) continue;
        if (!previous) originals.set(element, previous = new Map());
        active.add(element);
        for (const [key, value] of previous) {
            if (Object.hasOwn(data, key)) continue;
            if (value === null) element.removeAttribute(key);
            else element.setAttribute(key, value);
            previous.delete(key);
        }
        if (!previous.size && !Object.keys(data).length) {
            originals.delete(element);
            active.delete(element);
        }
        if (changed && !entry?.changed) continue;
        for (const key of Object.keys(data))
            if (!key.startsWith("$") && !previous.has(key))
                previous.set(key, element.getAttribute(key));
        if (Object.keys(data).length) await setData({ elements: [element], data });
    }
}
async function setState(updates, { title = document.title, replace = false, storage, localStorage: isLocal = false } = {}) {
    if (!updates || typeof updates !== "object" || Array.isArray(updates)) return false;
    storage = storage === localStorage || storage === "local" || isLocal ? localStorage : sessionStorage;
    const state = read(storage);
    const changed = new Set();
    for (const [key, data] of Object.entries(updates)) {
        if (!safe(key) || !data || typeof data !== "object" || Array.isArray(data)) continue;
        const { $unset, ...values } = data;
        for (const field of Object.keys(values))
            if (!safe(field)) delete values[field];
        state[key] = replace ? values : { ...state[key], ...values };
        for (const field of Array.isArray($unset) ? $unset : ids($unset))
            if (typeof field === "string" && safe(field)) delete state[key][field];
        changed.add(key);
    }
    if (!changed.size) return false;
    storage.setItem("state", JSON.stringify(state));
    document.title = title;
    if (storage === sessionStorage) {
        history.pushState(snapshot(), "", window.location.href);
        void sync().catch(console.error);
    } else {
        history.replaceState({ ...history.state, ...snapshot() }, "", window.location.href);
    }
    await restore(undefined, changed, storage);
    return true;
}
async function activate(source) {
    const data = await getData({ elements: [source], prefix: "state", normalize: false });
    const navigation = [data.href, data.src].find(value => value === "$back" || value === "$forward");
    if (navigation === "$back" || navigation === "$forward") {
        history[navigation.slice(1)]();
        return;
    }
    if (!Object.keys(data).length) {
        return;
    }
    const updates = Object.create(null);
    if (source.hasAttribute("state-controls")) {
        for (const key of ids(source.getAttribute("state-controls")))
            if (safe(key)) updates[key] = data;
    } else if (source.hasAttribute("state-query")) {
        const key = source.attributes.getNamedItem("state-query").value;
        if (safe(key) && key.startsWith("$document")) updates[key] = data;
    } else if (safe(source.id)) {
        updates[source.id] = data;
    } else if (eligible(source)) {
        await setData({ elements: [source], data });
    }
    if (Object.keys(updates).length)
        await setState(updates, { title: source.getAttribute("state-title") || document.title, replace: true, storage: getStorage(source) });
}
async function pop(event) {
    if (!event.state) return;
    if (typeof event.state.sessionState === "string") sessionStorage.setItem("state", event.state.sessionState);
    if (event.state.title !== undefined) document.title = event.state.title;
    void sync().catch(console.error);
    await restore(undefined, undefined, sessionStorage);
}
function hasDeclaration(source) {
    if (source.hasAttribute("state") || source.hasAttribute("state-key")) return true;
    const attributes = source.attributes;
    for (let i = 0; i < attributes.length; i++)
        if (attributes[i].name.startsWith("state.")) return true;
    return false;
}
function discover(source) {
    const previous = listeners.get(source);
    if (previous) {
        previous.abort();
        listeners.delete(source);
    }
    if (!hasDeclaration(source) || source.closest("[template]")) return;
    const controller = new AbortController();
    listeners.set(source, controller);
    for (const event of ids(source.getAttribute("state-on") || "click"))
        source.addEventListener(event, invocation => {
            const actionSource = invocation.target.closest?.("[actions]")?.attributes.getNamedItem("actions")?.value || "";
            if (event === "click" && /(?:^|,)\s*state(?=\s*(?:[.,(]|$))/.test(actionSource)) return;
            activate(source).then(() => {
                source.dispatchEvent(new window.CustomEvent("stateEnd"));
            }).catch(console.error);
        }, { signal: controller.signal });
}
function scheduleRestore(element) {
    if (element) pending.add(element);
    if (queryPending || (!pending.size && !queryMembers.size)) return;
    queryPending = true;
    queueMicrotask(() => {
        queryPending = false;
        const elements = [...pending];
        pending.clear();
        for (const [key, previous] of queryMembers) {
            const current = resolve(key);
            if (current.length !== previous.size || current.some(element => !previous.has(element))) {
                restore().catch(console.error);
                return;
            }
        }
        if (elements.length) restore(elements).catch(console.error);
    });
}
function initializeElement(element) {
    if (!element.isConnected) return;
    if (element.hasAttributes() || listeners.has(element)) discover(element);
    if (element.id || originals.has(element)) scheduleRestore(element);
}
async function init() {
    if (initialized) return;
    initialized = true;
    if (typeof history.state?.sessionState !== "string" || history.state.url !== window.location.href) history.replaceState({ ...history.state, ...snapshot() }, "", window.location.href);
    window.addEventListener("popstate", event => pop(event).catch(console.error));
    window.addEventListener("storage", event => {
        if (event.storageArea === localStorage && (event.key === "state" || event.key === null))
            restore(document.querySelectorAll('[state-onstoragechange]:not([state-onstoragechange="false"])'), undefined, localStorage).catch(console.error);
    });
    const syncVisible = () => {
        if (document.visibilityState !== "hidden") void sync().catch(console.error);
    };
    window.addEventListener("pageshow", syncVisible);
    window.addEventListener("focus", syncVisible);
    document.addEventListener?.("visibilitychange", syncVisible);
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => sync().catch(console.error));
    window.navigator.serviceWorker?.addEventListener("controllerchange", () => { void sync().catch(console.error); });
    const sources = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
    while (sources.nextNode()) {
        const source = sources.currentNode;
        if (source.hasAttributes()) discover(source);
    }
    Observer.init({
        name: "CoCreateState",
        types: ["addedNodes", "removedNodes"],
        callback: ({ target, type }) => {
            if (type === "addedNodes") initializeElement(target);
            else if (!target.isConnected) active.delete(target);
            scheduleRestore();
        }
    });
    Observer.init({
        name: "CoCreateStateDeclarations",
        types: ["attributes"],
        callback: ({ target, attributeName, oldValue }) => {
            if (attributeName === "state" || attributeName === "state-key" ||
                attributeName === "state-on" ||
                attributeName.startsWith("state.")) discover(target);
            if (attributeName === "set-data" || attributeName === "state-set-data") {
                if (target.id || originals.has(target) || queryMembers.size) scheduleRestore(target);
            }
            if (attributeName === "template") {
                initializeElement(target);
                for (const element of target.querySelectorAll("*")) {
                    initializeElement(element);
                    if (queryMembers.size) scheduleRestore(element);
                }
                if (queryMembers.size) scheduleRestore(target);
            }
            if (attributeName === "id" && oldValue !== target.id) {
                for (const area of [sessionStorage, localStorage]) {
                    const state = read(area);
                    if ((oldValue && Object.hasOwn(state, oldValue)) ||
                        (target.id && Object.hasOwn(state, target.id))) {
                        scheduleRestore(target);
                        break;
                    }
                }
            }
            scheduleRestore();
        }
    });
    actions.init({
        name: "state",
        endEvent: "stateEnd",
        callback: async ({ element, end }) => {
            await activate(element);
            end();
        }
    });
    await restore();
    syncVisible();
}

void init().catch(console.error);

export { setState };
export default { setState };
