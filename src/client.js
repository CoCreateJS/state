import { events } from "@cocreate/elements";
import Observer from "@cocreate/observer";
import { queryElements } from "@cocreate/utils/browser";

const { sessionStorage } = window;
const history = window.history;
const interactions = new WeakMap();
const pending = new Set();
const persistenceDelay = 50;
const safe = key => typeof key === "string" && !!key && !["__proto__", "constructor", "prototype"].includes(key.toLowerCase());
const jsonSafe = (value, seen = new Set()) => {
	if (value === null || ["string", "boolean"].includes(typeof value) || typeof value === "number" && Number.isFinite(value)) return true;
	if (typeof value !== "object" || seen.has(value) || !Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return false;
	seen.add(value);
	const valid = Object.values(value).every(item => jsonSafe(item, seen));
	seen.delete(value);
	return valid;
};
const packOriginal = value => {
	if (value === undefined) return { stateOriginal: true, undefined: true };
	if (!jsonSafe(value)) return;
	try {
		const json = JSON.stringify(value);
		if (json === undefined) return;
		const stored = JSON.parse(json);
		return typeof stored === typeof value ? { stateOriginal: true, value: stored } : undefined;
	} catch { return; }
};
const unpackOriginal = original => original?.undefined === true ? undefined : original?.value;
const originalValues = (declaration, key) => declaration.originals?.find(([name]) => name === key)?.[1] || [];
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

const sameTarget = (left, right) => left.name === right.name && left.query === right.query &&
	(!left.controls && !right.controls || Array.isArray(left.controls) && Array.isArray(right.controls) &&
		left.controls.length === right.controls.length && left.controls.every((id, index) => id === right.controls[index]));

function captureOriginals(declarations, assignments, current = []) {
	let changed = false;
	for (const declaration of declarations) {
		for (const operation of declaration.ops) {
			const previous = current.find(item => sameTarget(item, declaration));
			const targets = [...originalValues(previous || declaration, operation[0])];
			const matches = assignments.filter(assignment => assignment.key === operation[0] &&
				(!declaration.controls || declaration.controls.includes(assignment.element?.id)));
			for (const assignment of matches) {
				const id = assignment.element?.id;
				if (!id || targets.some(([targetId]) => targetId === id)) continue;
				const original = packOriginal(assignment.previousValue);
				if (original) targets.push([id, original]);
			}
			if (targets.length && targets.length !== originalValues(declaration, operation[0]).length) {
				const existing = declaration.originals?.find(([key]) => key === operation[0]);
				if (existing) existing[1] = targets;
				else (declaration.originals ||= []).push([operation[0], targets]);
				changed = true;
			}
		}
	}
	return changed;
}

function merge(state, declarations) {
	for (const declaration of declarations) {
		if (!declaration || typeof declaration.name !== "string" || !Array.isArray(declaration.ops)) continue;
		const operations = declaration.ops.filter(operation => Array.isArray(operation) && safe(operation[0]));
		if (!operations.length) continue;
		let current = state.find(item => sameTarget(item, declaration) && item.toggle === declaration.toggle);
		if (!current) state.push(current = { ...declaration, ops: [] });
		for (const [key, targets] of declaration.originals || []) {
			const existing = current.originals?.find(([name]) => name === key);
			if (!existing) (current.originals ||= []).push([key, targets]);
			else for (const [id, value] of targets) if (!existing[1].some(([targetId]) => targetId === id)) existing[1].push([id, value]);
		}
		for (const operation of operations) {
			const index = current.ops.findIndex(([key]) => key === operation[0]);
			if (index < 0) current.ops.push(operation);
			else current.ops[index] = operation;
		}
	}
}

async function restoreMissing(current, next) {
	const declarations = [];
	for (const declaration of current) {
		for (const operation of declaration.ops) {
			if (next.some(item => sameTarget(item, declaration) && item.ops.some(([key]) => key === operation[0]))) continue;
			for (const [id, original] of originalValues(declaration, operation[0])) {
				const destination = { name: declaration.name, controls: [id] };
				const restore = declarations.find(item => sameTarget(item, destination)) ||
					declarations[declarations.push({ ...destination, toggle: false, ops: [] }) - 1];
				const value = unpackOriginal(original);
				restore.ops.push(value === null && !operation[0].startsWith("$")
					? ["$removeAttribute", operation[0], "value"]
					: [operation[0], value, "value"]);
			}
		}
	}
	for (const declaration of declarations) await execute(declaration);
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

function replaceSnapshot(state) {
	sessionStorage.setItem("state", JSON.stringify(state));
	history.replaceState({ ...history.state, ...snapshot(state, history.state?.interaction) }, "", location.href);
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

async function execute(declaration, elements, assignments = []) {
	const targets = (elements
		? elements.filter(element => !Array.isArray(declaration.controls) || declaration.controls.includes(element.id))
		: resolve(declaration)).filter(eligible);
	if (!targets.length) return;
	const { originals, ...executable } = declaration;
	await events.execute(executable, { destinations: targets, assignments });
}

async function restore(state = read(), elements) {
	let changed = false;
	for (const declaration of state) {
		const assignments = [];
		await execute(declaration, elements, assignments);
		changed = captureOriginals([declaration], assignments, state) || changed;
	}
	return changed;
}

function persist(declaration, { event, declarations, assignments }) {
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
	captureOriginals(declarations, assignments, [...read(), ...interaction.declarations]);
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
	const previousState = read();
	let state = previousState;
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
					return remaining.length ? [{ ...declaration, ops: remaining,
						originals: declaration.originals?.filter(([key]) => remaining.some(([name]) => name === key)) }] : [];
				});
			}
			if (ops.length) {
				additions.push({ name: "state", ...(query ? { query } : { controls: [control] }), toggle: false, ops: ops.map(operation => [...operation]) });
				changed = true;
			}
		}
	}
	if (!changed) return false;
	for (const declaration of additions) {
		const assignments = [];
		await execute(declaration, undefined, assignments);
		captureOriginals([declaration], assignments, previousState);
	}
	merge(state, additions);
	await restoreMissing(previousState, state);
	save(state, { title, url });
	return true;
}

async function pop(event) {
	historyGeneration++;
	navigationTime = event.timeStamp ?? performance.now();
	for (const interaction of pending) clearTimeout(interaction.timer);
	pending.clear();
	if (!event.state) return;
	const previousState = read();
	const state = Array.isArray(event.state.sessionState) ? event.state.sessionState : [];
	sessionStorage.setItem("state", JSON.stringify(state));
	if (event.state.title !== undefined) document.title = event.state.title;
	await restoreMissing(previousState, state);
	const changed = await restore(state);
	if (changed) replaceSnapshot(state);
	else void sync().catch(console.error);
}

async function restoreAdded(root) {
	if (root?.nodeType !== 1) return;
	const elements = [root, ...root.querySelectorAll("[id]")];
	const state = read();
	let changed = false;
	for (const declaration of state) {
		const targets = typeof declaration.query === "string"
			? queryElements({ element: document, selector: declaration.query }).filter(element => element === root || root.contains(element))
			: elements;
		if (!targets.length) continue;
		const assignments = [];
		await execute(declaration, targets, assignments);
		changed = captureOriginals([declaration], assignments, state) || changed;
	}
	if (changed) replaceSnapshot(state);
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
				attributeName === "state-set-data" || attributeName === "template") restoreAdded(target).catch(console.error);
		}
	});
	const state = read();
	const changed = await restore(state);
	if (changed) replaceSnapshot(state);
	syncVisible();
}

void init().catch(console.error);

export { setState };
export default { setState };
