import { events } from "@cocreate/elements";
import Observer from "@cocreate/observer";
import { queryElements } from "@cocreate/utils/browser";

const { sessionStorage } = window;
const history = window.history;
let active;
let persistTimer;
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
const snapshot = state => ({ sessionState: state, title: document.title, url: location.href });
let navigationTime = 0;

let stateWork = Promise.resolve();

function enqueueStateWork(work) {
	const navigation = navigationTime;
	const isActive = () => navigation === navigationTime;
	const result = stateWork.then(() => isActive() ? work(isActive) : false);
	stateWork = result.catch(console.error);
	return result;
}

const sameTarget = (left, right) => left.name === right.name && left.query === right.query &&
	(!left.controls && !right.controls || Array.isArray(left.controls) && Array.isArray(right.controls) &&
		left.controls.length === right.controls.length && left.controls.every((id, index) => id === right.controls[index]));

function merge(state, declarations, assignments = [], previousState = state) {
	let captured = false;
	for (const declaration of declarations) {
		if (!declaration || typeof declaration.name !== "string" || !Array.isArray(declaration.ops)) continue;
		let current, previous;
		for (const item of state) {
			if (!sameTarget(item, declaration)) continue;
			previous ||= item;
			if (item.toggle === declaration.toggle) { current = item; break; }
		}
		if (previousState !== state) previous = previousState.find(item => sameTarget(item, declaration));
		if (!current) {
			state.push(current = { ...declaration, ops: [] });
			if (previous?.originals) current.originals = previous.originals;
		}
		for (const operation of declaration.ops) {
			if (!Array.isArray(operation) || !safe(operation[0])) continue;
			const [key] = operation;
			let originals = current.originals?.find(([name]) => name === key);
			if (!originals) {
				originals = previous?.originals?.find(([name]) => name === key);
				if (originals) (current.originals ||= []).push(originals);
			}
			let targets = originals?.[1];
			for (const assignment of assignments) {
				if (assignment.key !== key || declaration.controls && !declaration.controls.includes(assignment.element?.id)) continue;
				const id = assignment.element?.id;
				if (!id || targets?.some(([targetId]) => targetId === id)) continue;
				const original = packOriginal(assignment.previousValue);
				if (!original) continue;
				if (!targets) targets = [];
				targets.push([id, original]);
				captured = true;
			}
			if (targets && !originals) (current.originals ||= []).push(originals = [key, targets]);
			const index = current.ops.findIndex(([key]) => key === operation[0]);
			if (index < 0) current.ops.push(operation);
			else current.ops[index] = operation;
		}
	}
	return captured;
}

async function restoreMissing(current, next, isActive) {
	const declarations = [];
	for (const declaration of current) {
		for (const operation of declaration.ops) {
			if (next.some(item => sameTarget(item, declaration) && item.ops.some(([key]) => key === operation[0]))) continue;
			for (const [id, original] of declaration.originals?.find(([key]) => key === operation[0])?.[1] || []) {
				let restore = declarations.find(item => item.name === declaration.name && item.controls[0] === id);
				if (!restore) declarations.push(restore = { name: declaration.name, controls: [id], toggle: false, ops: [] });
				const value = unpackOriginal(original);
				restore.ops.push(value === null && !operation[0].startsWith("$")
					? ["$removeAttribute", operation[0], "value"]
					: [operation[0], value, "value"]);
			}
		}
	}
	for (const declaration of declarations) {
		if (!isActive()) return;
		await execute(declaration, undefined, [], isActive);
	}
}

function save(state, { title = document.title, url = location.href } = {}) {
	sessionStorage.setItem("state", JSON.stringify(state));
	document.title = title;
	history.pushState({ ...snapshot(state), url }, "", url);
	void sync().catch(console.error);
}

function replaceSnapshot(state) {
	sessionStorage.setItem("state", JSON.stringify(state));
	history.replaceState({ ...history.state, ...snapshot(state) }, "", location.href);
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

async function execute(declaration, elements, assignments, isActive) {
	if (!isActive()) return;
	const targets = (elements
		? elements.filter(element => !Array.isArray(declaration.controls) || declaration.controls.includes(element.id))
		: resolve(declaration)).filter(eligible);
	if (!targets.length) return;
	const { originals, ...executable } = declaration;
	await events.execute(executable, { destinations: targets, assignments, isActive });
}

async function restore(state, isActive) {
	let changed = false;
	for (const declaration of state) {
		const assignments = [];
		await execute(declaration, undefined, assignments, isActive);
		if (!isActive()) return false;
		if (assignments.length) changed = merge(state, [declaration], assignments, state) || changed;
	}
	return changed;
}

function flush(batch) {
	if (!batch || batch !== active) return;
	clearTimeout(persistTimer);
	persistTimer = undefined;
	active = undefined;
	void enqueueStateWork(() => {
		const state = read();
		merge(state, batch.declarations, batch.assignments);
		save(state, { title: batch.title });
	});
}

function persist(declaration, { event, declarations, assignments }) {
	if (!declarations.length) return;
	const nativeEvent = event && typeof event === "object" ? event : undefined;
	if (nativeEvent?.timeStamp < navigationTime) {
		void enqueueStateWork(async isActive => {
			const state = read();
			if (await restore(state, isActive) && isActive()) replaceSnapshot(state);
		});
		return;
	}
	if (active && (!nativeEvent || active.event !== nativeEvent)) flush(active);
	if (!active) active = { event: nativeEvent, declarations: [], assignments: [] };
	active.declarations.push(...declarations);
	active.assignments.push(...assignments);
	active.title = declaration.title || document.title;
	clearTimeout(persistTimer);
	const batch = active;
	persistTimer = setTimeout(() => flush(batch), persistenceDelay);
}

function setState(updates, options) {
	if (active) flush(active);
	return enqueueStateWork(isActive => setStateNow(updates, options, isActive));
}

async function setStateNow(updates, { title = document.title, url = location.href, replace = false } = {}, isActive) {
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
				additions.push({ name: "state", ...(query ? { query } : { controls: [control] }), toggle: false, ops });
				changed = true;
			}
		}
	}
	if (!changed) return false;
	for (const declaration of additions) {
		const assignments = [];
		await execute(declaration, undefined, assignments, isActive);
		if (!isActive()) return false;
		merge(state, [declaration], assignments, previousState);
	}
	await restoreMissing(previousState, state, isActive);
	if (!isActive()) return false;
	save(state, { title, url });
	return true;
}

function pop(event) {
	navigationTime = event.timeStamp ?? performance.now();
	clearTimeout(persistTimer);
	persistTimer = undefined;
	active = undefined;
	return enqueueStateWork(isActive => popNow(event, isActive));
}

async function popNow(event, isActive) {
	if (!event.state) return;
	const previousState = read();
	const state = Array.isArray(event.state.sessionState) ? event.state.sessionState : [];
	sessionStorage.setItem("state", JSON.stringify(state));
	if (event.state.title !== undefined) document.title = event.state.title;
	await restoreMissing(previousState, state, isActive);
	if (!isActive()) return;
	const changed = await restore(state, isActive);
	if (!isActive()) return;
	if (changed) replaceSnapshot(state);
	else void sync().catch(console.error);
}

function restoreAdded(root) {
	return enqueueStateWork(isActive => restoreAddedNow(root, isActive));
}

async function restoreAddedNow(root, isActive) {
	if (root?.nodeType !== 1 || !root.isConnected) return;
	const elements = [root, ...root.querySelectorAll("[id]")];
	const state = read();
	let changed = false;
	for (const declaration of state) {
		const targets = typeof declaration.query === "string"
			? queryElements({ element: document, selector: declaration.query }).filter(element => element === root || root.contains(element))
			: Array.isArray(declaration.controls)
				? elements.filter(element => declaration.controls.includes(element.id))
				: elements;
		if (!targets.length) continue;
		const assignments = [];
		await execute(declaration, targets, assignments, isActive);
		if (!isActive()) return;
		if (assignments.length) changed = merge(state, [declaration], assignments, state) || changed;
	}
	if (changed) replaceSnapshot(state);
}

async function init(isActive) {
	const state = read();
	const serialized = JSON.stringify(state);
	if (sessionStorage.getItem("state") !== serialized) sessionStorage.setItem("state", serialized);
	if (history.state?.title !== undefined) document.title = history.state.title;
	if (!Array.isArray(history.state?.sessionState) || history.state.url !== location.href ||
		JSON.stringify(history.state.sessionState) !== serialized) {
		history.replaceState({ ...history.state, ...snapshot(state) }, "", location.href);
	}
	window.addEventListener("popstate", pop);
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
		callback: ({ target, type, attributeName, oldValue }) => {
			if (type === "attributes" && oldValue === target.getAttribute(attributeName)) return;
			if (type === "addedNodes" || attributeName === "id" || attributeName === "set-data" ||
				attributeName === "state-set-data" || attributeName === "template") void restoreAdded(target);
		}
	});
	const changed = await restore(state, isActive);
	if (!isActive()) return;
	if (changed) replaceSnapshot(state);
	syncVisible();
}

void enqueueStateWork(init);

export { setState };
export default { setState };
