import { events } from "@cocreate/elements";
import Observer from "@cocreate/observer";
import { queryElements } from "@cocreate/utils/browser";

const { sessionStorage } = window;
const history = window.history;
const interactions = new WeakMap();
const pending = new Set();
const persistenceDelay = 50;
const safe = key => typeof key === "string" && !!key && !["__proto__", "constructor", "prototype"].includes(key.toLowerCase());
const read = () => {
	try {
		const state = JSON.parse(sessionStorage.getItem("state") || "[]");
		return Array.isArray(state)
			? state.filter(declaration => declaration && typeof declaration.name === "string" && Array.isArray(declaration.ops))
				.map(declaration => ({ ...declaration, ops: declaration.ops.filter(operation => Array.isArray(operation) && safe(operation[0])) }))
				.filter(declaration => declaration.ops.length)
				.flatMap(declaration => Array.isArray(declaration.controls)
					? declaration.controls.map(id => ({ ...declaration, controls: [id] }))
					: [declaration])
			: [];
	} catch { return []; }
};
const eligible = element => element.getAttribute?.("state-set-data") !== "false";
const snapshot = (state = read(), interaction) => ({ sessionState: state, title: document.title, url: location.href, interaction });
let nextInteraction = Number(history.state?.interaction) || 0;
let historyGeneration = 0;
let navigationTime = 0;

function merge(state, declarations) {
	for (const declaration of declarations) {
		if (!declaration || typeof declaration.name !== "string" || !Array.isArray(declaration.ops)) continue;
		const operations = declaration.ops.filter(operation => Array.isArray(operation) && safe(operation[0]));
		if (!operations.length) continue;
		let current = state.find(item => item.name === declaration.name && item.toggle === declaration.toggle &&
			item.query === declaration.query && (!item.controls && !declaration.controls ||
				Array.isArray(item.controls) && Array.isArray(declaration.controls) && item.controls.length === declaration.controls.length &&
				item.controls.every((id, index) => id === declaration.controls[index])));
		if (!current) state.push(current = { ...declaration, ops: [] });
		for (const operation of operations) {
			const index = current.ops.findIndex(([key]) => key === operation[0]);
			if (index < 0) current.ops.push(operation);
			else current.ops[index] = operation;
		}
	}
}

function save(state, { title = document.title, url = location.href, event } = {}) {
	sessionStorage.setItem("state", JSON.stringify(state));
	document.title = title;
	let interaction;
	if (event && typeof event === "object") {
		interaction = interactions.get(event);
		if (!interaction) interactions.set(event, interaction = { id: ++nextInteraction, recorded: false });
	}
	const entry = { ...snapshot(state, interaction?.id), url };
	if (interaction && !interaction.recorded) {
		history.pushState(entry, "", url);
		interaction.recorded = true;
	} else if (interaction && history.state?.interaction === interaction.id) history.replaceState(entry, "", url);
	else if (interaction) history.replaceState({ ...snapshot(state, history.state?.interaction), url }, "", url);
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
	const targets = (elements
		? elements.filter(element => !Array.isArray(declaration.controls) || declaration.controls.includes(element.id))
		: resolve(declaration)).filter(eligible);
	if (!targets.length) return;
	await events.execute(declaration, { destinations: targets });
}

async function restore(state = read(), elements) {
	for (const declaration of state) await execute(declaration, elements);
}

function persist(declaration, { event, declarations }) {
	if (!declarations.length) return;
	let interaction = event && typeof event === "object" ? interactions.get(event) : undefined;
	if ((interaction && interaction.generation !== historyGeneration) || (event?.timeStamp < navigationTime)) {
		void restore().catch(console.error);
		return;
	}
	if (!interaction) {
		interaction = { id: ++nextInteraction, recorded: false, generation: historyGeneration, declarations: [], timer: 0 };
		if (event && typeof event === "object") interactions.set(event, interaction);
	}
	merge(interaction.declarations, declarations);
	clearTimeout(interaction.timer);
	pending.add(interaction);
	interaction.timer = setTimeout(() => {
		pending.delete(interaction);
		interaction.timer = 0;
		if (interaction.generation !== historyGeneration) return;
		const state = read();
		merge(state, interaction.declarations);
		save(state, { title: declaration.title || document.title, event });
	}, persistenceDelay);
}

async function setState(updates, { title = document.title, url = location.href, replace = false } = {}) {
	if (!updates || typeof updates !== "object" || Array.isArray(updates)) return false;
	let state = read();
	const additions = [];
	let changed = false;
	for (const [destination, data] of Object.entries(updates)) {
		if (!safe(destination) || !data || typeof data !== "object" || Array.isArray(data)) continue;
		const query = destination.startsWith("$document") ? destination : undefined;
		const controls = query ? [undefined] : [...new Set(destination.split(",").map(id => id.trim()).filter(Boolean))];
		if (!query && !controls.length) continue;
		const { $unset, ...values } = data;
		const unset = new Set(Array.isArray($unset) ? $unset : typeof $unset === "string" ? $unset.split(",").map(key => key.trim()) : []);
		const ops = Object.entries(values).filter(([key]) => safe(key)).map(([key, value]) => [key, value, "value"]);
		for (const control of controls) {
			const matches = declaration => query ? declaration.query === query : declaration.controls?.includes(control);
			if (replace) {
				const previousLength = state.length;
				state = state.filter(declaration => !matches(declaration));
				changed ||= state.length !== previousLength;
			}
			if (unset.size) {
				state = state.flatMap(declaration => {
					if (!matches(declaration)) return [declaration];
					const remaining = declaration.ops.filter(([key]) => !unset.has(key));
					if (remaining.length === declaration.ops.length) return [declaration];
					changed = true;
					return remaining.length ? [{ ...declaration, ops: remaining }] : [];
				});
			}
			if (ops.length) {
				additions.push({ name: "state", ...(query ? { query } : { controls: [control] }), toggle: false, ops });
				changed = true;
			}
		}
	}
	if (!changed) return false;
	for (const declaration of additions) await execute(declaration);
	merge(state, additions);
	save(state, { title, url });
	return true;
}

async function pop(event) {
	historyGeneration++;
	navigationTime = event.timeStamp ?? performance.now();
	for (const interaction of pending) clearTimeout(interaction.timer);
	pending.clear();
	if (!event.state) return;
	const state = Array.isArray(event.state.sessionState) ? event.state.sessionState : [];
	sessionStorage.setItem("state", JSON.stringify(state));
	if (event.state.title !== undefined) document.title = event.state.title;
	void sync().catch(console.error);
	await restore(state);
}

function restoreAdded(root) {
	if (root?.nodeType !== 1) return;
	const elements = [root, ...root.querySelectorAll("[id]")];
	for (const declaration of read()) {
		const targets = typeof declaration.query === "string"
			? queryElements({ element: document, selector: declaration.query }).filter(element => element === root || root.contains(element))
			: elements;
		if (targets.length) void execute(declaration, targets).catch(console.error);
	}
}

async function init() {
	sessionStorage.setItem("state", JSON.stringify(read()));
	if (history.state?.title !== undefined) document.title = history.state.title;
	if (!Array.isArray(history.state?.sessionState) || history.state.url !== location.href ||
		JSON.stringify(history.state.sessionState) !== sessionStorage.getItem("state")) {
		history.replaceState({ ...history.state, ...snapshot(read(), history.state?.interaction) }, "", location.href);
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
