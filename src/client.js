import "@cocreate/elements";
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
const getStorage = element => element.hasAttribute("state-localstorage") || element.hasAttribute("state-onstoragechange")
    ? localStorage : sessionStorage;
const history = window.history;
const controller = new AbortController();
const options = { signal: controller.signal };
const listeners = new WeakSet();
const originals = new WeakMap();
const eligible = element => !element.closest?.("[template]") && element.getAttribute?.("state-set-data") !== "false" && element.getAttribute?.("set-data") !== "false";
let observer, initialized = false;
const readers = () => document.querySelectorAll("[state-id], [id]");
const keys = element => ids(element.getAttribute("state-id") || element.id).filter(safe);
const snapshot = () => ({
    sessionState: JSON.stringify(read(sessionStorage)),
    localState: JSON.stringify(read(localStorage)),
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
async function restore(elements = readers(), changed, storage) {
    const states = new Map();
    if (!storage || storage === sessionStorage) states.set(sessionStorage, read(sessionStorage));
    if (!storage || storage === localStorage) states.set(localStorage, read(localStorage));
    for (const element of elements) {
        if (!eligible(element)) continue;
        const state = states.get(getStorage(element));
        if (!state) continue;
        const names = keys(element);
        if (changed && !names.some(key => changed.has(key))) continue;
        const data = Object.assign(Object.create(null), ...names.filter(key => Object.hasOwn(state, key)).map(key => state[key]));
        let previous = originals.get(element);
        if (!previous && !Object.keys(data).length) continue;
        if (!previous) originals.set(element, previous = new Map());
        for (const [key, value] of previous) {
            if (Object.hasOwn(data, key)) continue;
            if (value === null) element.removeAttribute?.(key);
            else element.setAttribute?.(key, value);
            previous.delete(key);
        }
        for (const key of Object.keys(data)) {
            // Ordinary attributes can be restored to their original presence/value.
            // Property and method operations require a separate reversal contract.
            if (!key.startsWith("$") && !previous.has(key) && element.getAttribute)
                previous.set(key, element.getAttribute(key));
        }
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
    history.pushState(snapshot(), "", window.location.href);
    if (storage === sessionStorage) void sync().catch(console.error);
    await restore(readers(), changed, storage);
    return true;
}
async function activate(source) {
    const data = await getData({ elements: [source], prefix: "state", normalize: false });
    const navigation = [data.href, data.src].find(value => value === "$back" || value === "$forward");
    if (navigation === "$back" || navigation === "$forward") {
        history[navigation.slice(1)]();
        source.dispatchEvent(new window.CustomEvent("stateEnd"));
        return;
    }
    if (!Object.keys(data).length) return;
    const legacy = !source.hasAttribute("state-controls") && !source.hasAttribute("state-query") ? ids(source.getAttribute("state-to")) : [];
    const targets = source.hasAttribute("state-controls")
        ? ids(source.getAttribute("state-controls")).map(id => document.getElementById(id)).filter(Boolean)
        : source.hasAttribute("state-query")
            ? queryElements({ element: source, prefix: "state-" })
            : legacy.length ? [] : [source];
    const updates = Object.create(null);
    for (const key of legacy) if (safe(key)) updates[key] = data;
    for (const target of targets)
        if (eligible(target)) for (const key of keys(target))
            if (safe(key)) updates[key] = data;
    // Targets without a stable identity can be updated but cannot be restored.
    if (Object.keys(updates).length)
        await setState(updates, { title: source.getAttribute("state-title") || document.title, replace: true, storage: getStorage(source) });
    for (const target of targets)
        if (eligible(target) && !keys(target).length) await setData({ elements: [target], data });
    source.dispatchEvent(new window.CustomEvent("stateEnd"));
}
async function pop(event) {
    if (!event.state) return;
    if (typeof event.state.sessionState === "string") sessionStorage.setItem("state", event.state.sessionState);
    if (typeof event.state.localState === "string") localStorage.setItem("state", event.state.localState);
    if (event.state.title !== undefined) document.title = event.state.title;
    void sync();
    await restore();
}
function listen(source) {
    if (listeners.has(source) || source.closest?.("[template]")) return;
    listeners.add(source);
    for (const event of ids(source.getAttribute("state-on") || "click"))
        source.addEventListener(event, () => activate(source).catch(console.error), options);
}
function discover(source) {
    if (source.hasAttribute?.("state") || source.hasAttribute?.("state-key") ||
        Array.from(source.attributes || []).some(attribute => attribute.name.startsWith("state.")))
        listen(source);
}
async function init() {
    if (initialized) return;
    initialized = true;
    if (!history.state?.sessionState) history.replaceState({ ...history.state, ...snapshot() }, "", window.location.href);
    window.addEventListener("popstate", event => pop(event).catch(console.error), options);
    window.addEventListener("storage", event => {
        if (event.storageArea === localStorage && (event.key === "state" || event.key === null))
            restore(document.querySelectorAll('[state-onstoragechange]:not([state-onstoragechange="false"])'), undefined, localStorage).catch(console.error);
    }, options);
    const syncVisible = () => {
        if (document.visibilityState !== "hidden") void sync().catch(console.error);
    };
    window.addEventListener("pageshow", syncVisible, options);
    window.addEventListener("focus", syncVisible, options);
    document.addEventListener?.("visibilitychange", syncVisible, options);
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => sync().catch(console.error), options);
    window.navigator.serviceWorker?.addEventListener("controllerchange", () => { void sync(); }, options);
    for (const source of document.querySelectorAll("*")) discover(source);
    if (window.MutationObserver && document.documentElement) {
        observer = new window.MutationObserver(records => {
            const added = new Set();
            for (const record of records)
                for (const node of record.addedNodes) {
                    if (node.nodeType !== 1 || !node.isConnected) continue;
                    added.add(node);
                    for (const child of node.querySelectorAll("*")) added.add(child);
                }
            for (const element of added) discover(element);
            if (added.size) restore(added).catch(console.error);
        });
        observer.observe(document.documentElement, { childList: true, subtree: true });
    }
    await restore();
    syncVisible();
}

void init().catch(console.error);

export { setState };
export default { setState };
