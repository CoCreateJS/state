import { events } from "@cocreate/elements";
import Observer from "@cocreate/observer";
import { queryElements } from "@cocreate/utils/browser";

const { sessionStorage } = window;
const history = window.history;
const interactions = new WeakMap();
const safe = key => typeof key === "string" && !!key && !["__proto__", "constructor", "prototype"].includes(key.toLowerCase());
const read = () => {
	try {
		const state = JSON.parse(sessionStorage.getItem("state") || "[]");
		return Array.isArray(state)
			? state.filter(declaration => declaration && typeof declaration.name === "string" && Array.isArray(declaration.ops))
				.map(declaration => ({ ...declaration, ops: declaration.ops.filter(operation => Array.isArray(operation) && safe(operation[0])) }))
				.filter(declaration => declaration.ops.length)
			: [];
	} catch { return []; }
};
const eligible = element => !element.closest?.("[template]") && element.getAttribute?.("state-set-data") !== "false" && element.getAttribute?.("set-data") !== "false";
const snapshot = interaction => ({ sessionState: read(), title: document.title, url: location.href, interaction });
let nextInteraction = Number(history.state?.interaction) || 0;
let initialized = false;

function signature(declaration) {
	return JSON.stringify(Object.entries(declaration).filter(([key]) => key !== "ops").sort(([a], [b]) => a.localeCompare(b)));
}

function merge(state, declarations) {
	const result = state.map(declaration => ({ ...declaration, ops: [...declaration.ops] }));
	for (const declaration of declarations) {
		if (!declaration || typeof declaration.name !== "string" || !Array.isArray(declaration.ops)) continue;
		let current = result.find(item => signature(item) === signature(declaration));
		if (!current) result.push(current = { ...declaration, ops: [] });
		for (const operation of declaration.ops) {
			if (!Array.isArray(operation) || !safe(operation[0])) continue;
			const index = current.ops.findIndex(([key]) => key === operation[0]);
			if (index < 0) current.ops.push(operation);
			else current.ops[index] = operation;
		}
	}
	return result.filter(declaration => declaration.ops.length);
}

function save(state, { title = document.title, url = location.href, event } = {}) {
	sessionStorage.setItem("state", JSON.stringify(state));
	document.title = title;
	let interaction;
	if (event && typeof event === "object") {
		interaction = interactions.get(event);
		if (!interaction) interactions.set(event, interaction = { id: ++nextInteraction, recorded: false });
	}
	const entry = { ...snapshot(interaction?.id), url };
	if (interaction && !interaction.recorded) {
		history.pushState(entry, "", url);
		interaction.recorded = true;
	} else if (interaction && history.state?.interaction === interaction.id) history.replaceState(entry, "", url);
	else if (interaction) history.replaceState({ ...snapshot(history.state?.interaction), url }, "", url);
	else history.pushState(entry, "", url);
	void sync().catch(console.error);
}

async function sync() {
	const service = navigator.serviceWorker;
	if (!service) return;
	const worker = service.controller || (await service.ready).active;
	worker?.postMessage({ action: "setActiveState", state: sessionStorage.getItem("state") || "[]",
		theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light" });
}

function resolve(declaration) {
	if (Array.isArray(declaration.controls)) return declaration.controls.map(id => document.getElementById(id)).filter(Boolean);
	if (typeof declaration.query === "string") return queryElements({ element: document, selector: declaration.query });
	return [];
}

async function execute(declaration, elements) {
	const targets = resolve(declaration).filter(element => eligible(element) && (!elements || elements.has(element)));
	if (!targets.length) return;
	if (Array.isArray(declaration.controls)) {
		const controls = declaration.controls.filter(id => targets.includes(document.getElementById(id)));
		await events.execute(controls.length === declaration.controls.length ? declaration : { ...declaration, controls });
	} else await events.execute(declaration, { destinations: targets });
}

async function restore(state = read(), elements) {
	for (const declaration of state) await execute(declaration, elements);
}

function persist(declaration, { event, declarations }) {
	if (!declarations.length) return;
	const state = merge(read(), declarations);
	save(state, { title: declaration.title || document.title, event });
}

async function setState(updates, { title = document.title, url = location.href, replace = false } = {}) {
	if (!updates || typeof updates !== "object" || Array.isArray(updates)) return false;
	let state = read();
	const additions = [];
	let changed = false;
	for (const [destination, data] of Object.entries(updates)) {
		if (!safe(destination) || !data || typeof data !== "object" || Array.isArray(data)) continue;
		const query = destination.startsWith("$document") ? destination : undefined;
		const controls = query ? undefined : [...new Set(destination.split(",").map(id => id.trim()).filter(Boolean))];
		if (!query && !controls.length) continue;
		const matches = declaration => query ? declaration.query === query : declaration.controls?.some(id => controls.includes(id));
		if (replace) state = state.filter(declaration => !matches(declaration));
		const { $unset, ...values } = data;
		const unset = new Set(Array.isArray($unset) ? $unset : typeof $unset === "string" ? $unset.split(",").map(key => key.trim()) : []);
		if (unset.size) {
			state = state.map(declaration => matches(declaration)
				? { ...declaration, ops: declaration.ops.filter(([key]) => !unset.has(key)) }
				: declaration).filter(declaration => declaration.ops.length);
			changed = true;
		}
		const ops = Object.entries(values).filter(([key]) => safe(key)).map(([key, value]) => [key, value, "value"]);
		if (ops.length) {
			const declaration = { name: "state", ...(query ? { query } : { controls }), toggle: false, ops };
			additions.push(declaration);
			changed = true;
		}
	}
	if (!changed) return false;
	for (const declaration of additions) await execute(declaration);
	save(merge(state, additions), { title, url });
	return true;
}

async function pop(event) {
	if (!event.state) return;
	const state = Array.isArray(event.state.sessionState) ? event.state.sessionState : [];
	sessionStorage.setItem("state", JSON.stringify(state));
	if (event.state.title !== undefined) document.title = event.state.title;
	void sync().catch(console.error);
	await restore(state);
}

function restoreAdded(root) {
	if (root?.nodeType !== 1) return;
	const elements = [root, ...root.querySelectorAll("[id]")].filter(element => element.id && eligible(element));
	if (!elements.length) return;
	const ids = new Set(elements.map(element => element.id));
	const state = read().filter(declaration => declaration.controls?.some(id => ids.has(id)));
	void restore(state, new Set(elements)).catch(console.error);
}

async function init() {
	if (initialized) return;
	initialized = true;
	sessionStorage.setItem("state", JSON.stringify(read()));
	if (history.state?.title !== undefined) document.title = history.state.title;
	if (!Array.isArray(history.state?.sessionState) || history.state.url !== location.href ||
		JSON.stringify(history.state.sessionState) !== sessionStorage.getItem("state")) {
		history.replaceState({ ...history.state, ...snapshot(history.state?.interaction) }, "", location.href);
	}
	window.addEventListener("popstate", event => pop(event).catch(console.error));
	const syncVisible = () => { if (document.visibilityState !== "hidden") void sync().catch(console.error); };
	window.addEventListener("pageshow", syncVisible);
	window.addEventListener("focus", syncVisible);
	document.addEventListener("visibilitychange", syncVisible);
	matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => sync().catch(console.error));
	navigator.serviceWorker?.addEventListener("controllerchange", () => { void sync().catch(console.error); });
	events.initPrefix({ state: { events: ["click"], execute: persist } });
	Observer.init({
		name: "CoCreateState",
		types: ["addedNodes", "attributes"],
		attributeFilter: ["id", "set-data", "state-set-data", "template"],
		callback: ({ target, type, attributeName }) => {
			if (type === "addedNodes" || attributeName === "id" || attributeName === "set-data" ||
				attributeName === "state-set-data" || attributeName === "template") restoreAdded(target);
		}
	});
	await restore();
	syncVisible();
}

void init().catch(console.error);

export { setState };
export default { setState };
