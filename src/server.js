/********************************************************************************
 * Copyright (C) 2026 CoCreate and Contributors.
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 *
 ********************************************************************************/

import Http from 'node:http';
import Https from 'node:https';
import Net from 'node:net';
import { exec } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { dotNotationToObject } from '@cocreate/utils';
const matchesDestination = (target, id) => target === undefined ||
    (id != null && (Array.isArray(target) ? target : [target]).some(value =>
        (typeof value === 'string' || typeof value === 'number') && String(value) === String(id)));

let server = null;
let fallbackServers = new Map();
let fallbackAnnounced = false;

function closeFallbackServers() {
    for (const listener of fallbackServers.values()) {
        if (listener.listening) listener.close();
    }
    fallbackServers.clear();
    fallbackAnnounced = false;
}

const defaults = {
    shutdownTimeoutMs: 15000,
    shutdownHandlersTimeoutMs: 10000,
    enabled: true
};
let stateConfig = { ...defaults };

/** Replace a prior primary before this process starts its network services. */
async function claimPrimaryProcess(serverInstance) {
    const isPrimary = serverInstance?.isPrimary ?? true;
    if (!isPrimary) return;

    const config = serverInstance.config;
    const previousPid = Number(config?.get?.('PID'));
    if (Number.isInteger(previousPid) && previousPid > 0 && previousPid !== process.pid) {
        let stopped = false;
        try { process.kill(previousPid, 'SIGTERM'); }
        catch (error) { if (error.code === 'ESRCH') stopped = true; else throw error; }

        for (let elapsed = 0; !stopped && elapsed < 20000; elapsed += 100) {
            try { process.kill(previousPid, 0); }
            catch (error) { if (error.code === 'ESRCH') stopped = true; else throw error; }
            if (!stopped) await delay(100);
        }
        if (!stopped) {
            try { process.kill(previousPid, 'SIGKILL'); }
            catch (error) { if (error.code === 'ESRCH') stopped = true; else throw error; }
            for (let elapsed = 0; !stopped && elapsed < 5000; elapsed += 100) {
                try { process.kill(previousPid, 0); }
                catch (error) { if (error.code === 'ESRCH') stopped = true; else throw error; }
                if (!stopped) await delay(100);
            }
        }
        if (!stopped) throw new Error(`Previous server process ${previousPid} did not stop.`);
    }

    config.set('PID', process.pid);
}

function portAvailable(port) {
    return new Promise((resolve, reject) => {
        const listener = Net.createServer();
        listener.once('error', error => {
            if (error.code === 'EADDRINUSE') resolve(false);
            else reject(error);
        });
        listener.listen(port, '0.0.0.0', () => {
            listener.close(error => error ? reject(error) : resolve(true));
        });
    });
}

async function processExists(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        if (error.code === 'ESRCH') return false;
        throw error;
    }
}

async function stopPreviousWorker(pid, workerId) {
    if (!await processExists(pid)) return;
    try { process.kill(pid, 'SIGTERM'); }
    catch (error) { if (error.code === 'ESRCH') return; else throw error; }

    for (let elapsed = 0; elapsed < 20000; elapsed += 100) {
        if (!await processExists(pid)) return;
        await delay(100);
    }
    try { process.kill(pid, 'SIGKILL'); }
    catch (error) { if (error.code === 'ESRCH') return; else throw error; }
    for (let elapsed = 0; elapsed < 5000; elapsed += 100) {
        if (!await processExists(pid)) return;
        await delay(100);
    }
    throw new Error(`Previous worker ${workerId} process ${pid} did not stop.`);
}

async function reclaimWorkerPorts(serverInstance, savedServer) {
    const workers = Object.entries(savedServer || {})
        .map(([key, worker]) => ({ match: key.match(/^worker([1-9]\d*)$/), worker }))
        .filter(entry => entry.match && entry.worker && typeof entry.worker === 'object')
        .map(({ match, worker }) => ({ workerId: Number(match[1]), worker }));
    if (!workers.length) return;

    const ports = serverInstance.ports || serverInstance.config?.get?.('ports') || {};
    const basePort = Number(savedServer.ports?.workerBase ?? ports.workerBase ?? 8000);
    if (!Number.isInteger(basePort) || basePort < 1 || basePort > 65535) {
        throw new RangeError(`Invalid worker port base: ${basePort}`);
    }

    const singleProcess = Number(savedServer.totalWorkers) === 0;
    const expectedPorts = new Set();
    const activeWorkers = [];
    for (const { workerId: storedWorkerId, worker } of workers) {
        const workerId = singleProcess && storedWorkerId === 1 ? 0 : storedWorkerId;
        const workerPorts = workerId === 0
            ? [basePort]
            : [basePort + workerId, basePort + workerId - 1];
        for (const port of workerPorts) expectedPorts.add(port);
        const pid = Number(worker.pid);
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
            activeWorkers.push({ pid, workerId });
        }
    }

    for (const { pid, workerId } of new Map(activeWorkers.map(worker => [worker.pid, worker])).values()) {
        await stopPreviousWorker(pid, workerId);
    }

    for (const port of expectedPorts) {
        if (!await portAvailable(port)) {
            throw new Error(`Worker port ${port} is still occupied after previous workers stopped.`);
        }
    }
}

/** Give process-owned services a bounded cleanup window before this process exits. */
export function runShutdownHandlers(reason) {
    if (server.state?.shutdownHandlersPromise) return server.state.shutdownHandlersPromise;
    const handlers = [...(server.shutdownHandlers || [])];
    if (!handlers.length) return Promise.resolve();
    const controller = new AbortController();
    if (server.state) server.state.shutdownSignal = controller.signal;
    const timeoutMs = Math.max(1, Number(stateConfig.shutdownHandlersTimeoutMs) || 10000);
    const totalTimeoutMs = Math.max(timeoutMs, Number(stateConfig.shutdownTimeoutMs) || 15000);
    let timer;
    let cleanupTimer;
    const deadline = new Promise(resolve => {
        timer = setTimeout(() => {
            const error = new Error('Service shutdown deadline exceeded.');
            controller.abort(error);
            resolve(false);
        }, timeoutMs);
    });
    const hooks = Promise.allSettled(handlers.map(handler => {
        try { return Promise.resolve(handler(reason, controller.signal)); }
        catch (error) { return Promise.reject(error); }
    })).then(results => {
        for (const result of results) {
            if (result.status === 'rejected')
                console.error('[@cocreate/state] Service shutdown handler failed:', result.reason?.message || 'Unknown error');
        }
    });
    const pending = (async () => {
        const completed = await Promise.race([hooks.then(() => true), deadline]);
        if (!completed) {
            const cleanupTimeoutMs = totalTimeoutMs - timeoutMs;
            if (cleanupTimeoutMs > 0) {
                const cleaned = await Promise.race([
                    hooks.then(() => true),
                    new Promise(resolve => {
                        cleanupTimer = setTimeout(() => resolve(false), cleanupTimeoutMs);
                    })
                ]);
                if (!cleaned)
                    console.error('[@cocreate/state] Service shutdown cleanup exceeded the total shutdown deadline.');
            } else {
                console.error('[@cocreate/state] Service shutdown cleanup exceeded the total shutdown deadline.');
            }
        }
    })().finally(() => {
        clearTimeout(timer);
        clearTimeout(cleanupTimer);
        if (server.state?.shutdownSignal === controller.signal) delete server.state.shutdownSignal;
    });
    if (server.state) server.state.shutdownHandlersPromise = pending;
    return pending;
}

/** Native process signals and local State operations share bounded cleanup. */
export function shutdownWorker(reason) {
    if (server.state?.workerShutdownPromise) return server.state.workerShutdownPromise;
    if (server.state) {
        server.state.isShuttingDown = true;
    }
    const pending = (async () => {
        // Start services before drain tears down sockets and organization context.
        const services = runShutdownHandlers(reason);
        await drain(true, true);
        await services;
        await save('stopped');
        process.exitCode = 0;
        process.exit(0);
    })();
    if (server.state) server.state.workerShutdownPromise = pending;
    return pending;
}

/**
 * Loads state configuration using the server Config API and queries database overrides
 * for 'state' configuration.
 * 
 * @returns {Promise<Object>} Resolved state configuration object
 */
async function loadStateConfig() {
    const sysConfig = server.config.get('state');

    let dbConfig = null;
    if (server && server.organizationId) {
        dbConfig = await server.config.query('state');
    }

    const resolved = { ...defaults };
    if (sysConfig) dotNotationToObject(sysConfig, resolved);
    if (dbConfig) dotNotationToObject(dbConfig, resolved);
    for (const key of Object.keys(stateConfig)) delete stateConfig[key];
    Object.assign(stateConfig, resolved);

    return stateConfig;
}

function telemetryMetric(data, metric) {
    if (metric === 'memory') return { min: data?.memory?.min, max: data?.memory?.max };
    if (metric === 'cpu') return { min: data?.cpu?.min, max: data?.cpu?.max };
    return { min: undefined, max: undefined };
}

function configuredPolicies(policies) {
    return Object.entries(policies || {}).map(([metric, rule]) => ({
        metric,
        on: Number(rule?.on),
        off: Number(rule?.off)
    })).filter(rule => Number.isFinite(rule.on) && Number.isFinite(rule.off) &&
        rule.on >= 0 && rule.on <= 100 && rule.off >= 0 && rule.off < rule.on);
}

// Explicit role configuration is fixed; an unspecified role is managed dynamically.
function configuredRole(name) {
    const value = server?.[name] ?? server?.config?.get?.(name);
    if (value == null) return undefined;
    return value === true || value === 'true';
}

async function applyTelemetryState(data = {}) {
    if (stateConfig.enabled === false || stateConfig.enabled === 'false' ||
        !server?.state || server.state.isShuttingDown) return;

    const cordonPolicies = configuredPolicies(stateConfig.cordon);
    if (cordonPolicies.length) {
        const cordonOn = cordonPolicies.some(rule => {
            const value = telemetryMetric(data, rule.metric).max;
            return Number.isFinite(value) && value >= rule.on;
        });
        const cordonOff = cordonPolicies.every(rule => {
            const value = telemetryMetric(data, rule.metric).min;
            return Number.isFinite(value) && value <= rule.off;
        });
        if (!server.state.isCordon && cordonOn)
            await server.state.execute({ execute: 'state.cordon', value: true });
        else if (server.state.isCordon && cordonOff)
            await server.state.execute({ execute: 'state.cordon', value: false });
    }

    const proxyPolicies = configuredPolicies(stateConfig.proxy);
    if (configuredRole('isDNS') === undefined) {
        const dnsPolicies = configuredPolicies(stateConfig.dns);
        const dnsOn = dnsPolicies.some(rule => {
            const value = telemetryMetric(data, rule.metric).max;
            return Number.isFinite(value) && value >= rule.on;
        });
        const dnsOff = dnsPolicies.length > 0 && dnsPolicies.every(rule => {
            const value = telemetryMetric(data, rule.metric).min;
            return Number.isFinite(value) && value <= rule.off;
        });
        if (!server.state.isDNS && dnsOn) await server.state.execute({ execute: 'state.dns', value: true });
        else if (server.state.isDNS && dnsOff) await server.state.execute({ execute: 'state.dns', value: false });
    }

    if (configuredRole('isProxy') === undefined) {
        const proxyOn = proxyPolicies.some(rule => {
            const value = telemetryMetric(data, rule.metric).max;
            return Number.isFinite(value) && value >= rule.on;
        });
        const proxyOff = proxyPolicies.length > 0 && proxyPolicies.every(rule => {
            const value = telemetryMetric(data, rule.metric).min;
            return Number.isFinite(value) && value <= rule.off;
        });
        if (!server.state.isProxy && proxyOn) await server.state.execute({ execute: 'state.proxy', value: true });
        else if (server.state.isProxy && proxyOff) await server.state.execute({ execute: 'state.proxy', value: false });
    }
}

/**
 * Registers native process signal handlers.
 */
function setupSignalHandlers() {
    if (server?.isPrimary) {
        ['SIGINT', 'SIGTERM', 'SIGBREAK'].forEach((signal) => {
            process.on(signal, () => {
                console.log(`\n[@cocreate/state] [PRIMARY] Received ${signal}. Orchestrating graceful shutdown...`);
                triggerGlobalShutdown(signal);
            });
        });
    } else {
        ['SIGINT', 'SIGTERM', 'SIGBREAK'].forEach((signal) => {
            process.on(signal, async () => {
                console.log(`\n[@cocreate/state] [WORKER ${server?.workerId}] Received ${signal}. Draining local connections...`);
                await shutdownWorker(signal);
            });
        });

        server?.on('shutdown', async () => {
            console.log(`[@cocreate/state] [WORKER ${server?.workerId}] Instructed by primary to shutdown. Draining...`);
            await shutdownWorker('PRIMARY_SHUTDOWN');
        });
    }
}

const stateOperations = new Set(['cordon', 'shed', 'drain', 'dns', 'proxy', 'restart', 'reboot', 'shutdown']);

async function executeState(payload = {}, options = {}) {
    const [moduleName, operation] = String(payload.execute || '').split('.');
    if (moduleName !== 'state' || !stateOperations.has(operation))
        throw new Error(`Unknown State operation: ${payload.execute}`);

    const targetsCurrentContext = matchesDestination(payload.server, server.id) &&
        matchesDestination(payload.worker, server.workerId);
    if (!targetsCurrentContext) {
        if (typeof server.send === 'function') return server.send(payload);

        throw new Error(`State destination is remote and server.send is unavailable: ${payload.execute}`);
    }

    const internalCall = options.internalCall === true;
    switch (operation) {
        case 'cordon': return cordon(payload, internalCall);
        case 'shed': return shed(payload, internalCall);
        case 'drain': return drain(payload, internalCall);
        case 'dns': return dns(payload, internalCall);
        case 'proxy': return proxy(payload, internalCall);
        case 'restart': return restart(payload, true);
        case 'reboot': return reboot(payload, true);
        case 'shutdown':
            return server.isPrimary ? shutdown(payload, true) : shutdownWorker('STATE_SHUTDOWN');
    }
}

/**
 * Formats a CRUD update payload targeting the server document in the database.
 * 
 * @param {Object} [data={}] - Specific properties to update on the server document
 * @returns {Object} Database payload object
 */
export function getServerObject(data = {}) {
    const object = { uuid: server.id };
    for (const [key, value] of Object.entries(data)) {
        if ((key === 'primary' || /^worker\d+$/.test(key)) &&
            value && typeof value === 'object' && !Array.isArray(value)) {
            for (const [field, fieldValue] of Object.entries(value)) {
                object[`$set.${key}.${field}`] = fieldValue;
            }
        } else {
            object[key] = value;
        }
    }

    return {
        execute: 'db.object.update',
        array: 'servers',
        object,
        upsert: true,
        organizationId: server.organizationId,
        host: server.host
    };
}

const wait = (milliseconds) => new Promise((resolve) =>
    setTimeout(resolve, milliseconds)
);

async function persistLifecycle(payload, attempts = 5) {
    let lastError;

    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            const response = await server.db.execute(payload);
            const errors = Array.isArray(response?.error)
                ? response.error
                : response?.error
                    ? [response.error]
                    : [];

            if (!errors.length) {
                return response;
            }
            lastError = new Error(errors
                .map((error) => error?.message || String(error))
                .join('; '));
        } catch (error) {
            lastError = error;
        }

        if (attempt < attempts) await wait(250 * (2 ** (attempt - 1)));
    }

    console.error(
        `[@cocreate/state] Failed to persist lifecycle state after ${attempts} attempts:`,
        lastError?.message || lastError
    );
    return null;
}

/**
 * Synchronizes process status and active cluster state flags to the database server object.
 * 
 * @param {string} [overrideStatus] - Optional status override (e.g. 'stopped', 'restarting')
 */
export async function save(overrideStatus) {
    if (server?.db) {
        const current = await server.db.execute({
            execute: 'db.object.read',
            array: 'servers',
            filter: { query: { uuid: server.id }, limit: 1 },
            organizationId: server.organizationId,
            host: server.host
        });
        if (current.success === false || !Array.isArray(current.object) ||
            (Array.isArray(current.error) ? current.error.length : current.error)) {
            throw new Error('Unable to read server status before saving state.');
        }
        const primary = current.object?.[0]?.primary;
        if (primary?.status === 'terminating' || primary?.status === 'failed') return;
    }
    if (server?.isPrimary) {
        const primaryStatus = overrideStatus || (server.state?.isShuttingDown ? 'stopped' : 'running');
        const isPrimaryStopped = primaryStatus === 'stopped';

        const payloadData = {
            ip: server.ip,
            host: server.host,
            ports: server.ports,
            clusterId: server.clusterId,
            // Keep configured capability flags separate from dynamic State.
            ...(configuredRole('isDNS') !== undefined && { isDNS: configuredRole('isDNS') }),
            ...(configuredRole('isProxy') !== undefined && { isProxy: configuredRole('isProxy') }),
            state: {
                isDNS: configuredRole('isDNS') ?? Boolean(server.state?.isDNS),
                isProxy: configuredRole('isProxy') ?? Boolean(server.state?.isProxy)
            },
            status: (server.state?.status || 'RUNNING').toLowerCase(), // OS level status: 'running', 'rebooting', 'stopped'
            totalWorkers: server.workers.size,
            deployment: server.deployment,
            primary: isPrimaryStopped ? {
                pid: null,
                status: 'stopped'
            } : {
                pid: process.pid,
                status: primaryStatus
            }
        };

        // If running in single-process mode, also record worker1 state in DB
        if (server.isWorker) {
            payloadData.worker1 = isPrimaryStopped ? {
                pid: null,
                status: 'stopped',
                isCordoned: false,
                isShedding: false,
                isDraining: false
            } : {
                pid: process.pid,
                status: primaryStatus,
                isCordoned: server.state?.isCordon || server.state?.isCordoned || false,
                isShedding: server.state?.isShedding || false,
                isDraining: server.state?.isDraining || false
            };
        }

        const payload = getServerObject(payloadData);

        if (server.db) return await persistLifecycle(payload);
    } else if (server) {
        const dbStatus = overrideStatus || (server.state?.isShuttingDown ? 'stopped' : 'running');
        const isStopped = dbStatus === 'stopped';

        const payload = getServerObject({
            [`worker${server.workerId}`]: isStopped ? {
                pid: null,
                status: 'stopped',
                isCordoned: false,
                isShedding: false,
                isDraining: false
            } : {
                pid: process.pid,
                status: dbStatus,
                isCordoned: server.state?.isCordon || server.state?.isCordoned || false,
                isShedding: server.state?.isShedding || false,
                isDraining: server.state?.isDraining || false
            }
        });

        if (server.db) return await persistLifecycle(payload);
    }
}

/**
 * Sets process cordon flag and opens/closes listener sockets on worker instances.
 * 
 * @param {boolean|Object} [value=true] - Cordon state toggle value
 * @param {boolean} [internalCall=false] - Flag indicating internal cascade call
 */
export async function cordon(value = true, internalCall = false) {
    const isCordon = typeof value === 'boolean' ? value : (value && value.value !== undefined ? Boolean(value.value) : true);
    
    // Prevent un-cordoning if a higher operational state is active
    if (!isCordon && (server?.state?.isShedding || server?.state?.isDraining || server?.state?.isShuttingDown)) {
        console.warn(`[@cocreate/state] Blocked un-cordon request. Active states: isShedding=${server?.state?.isShedding}, isDraining=${server?.state?.isDraining}, isShuttingDown=${server?.state?.isShuttingDown}`);
        return;
    }

    if (server?.state?.isCordon === isCordon) return;
    if (server?.state) {
        server.state.isCordon = isCordon;
    }

    await server.emit('state.cordon', { value: isCordon, await: true });
    if (server.isPrimary) evaluatePrimaryFallback();

    if (!internalCall) {
        await save();
    }
    
    const processLabel = server.isPrimary ? `[PRIMARY] (${process.pid})` : `[WORKER] ${process.pid} (ID: ${server.workerId})`;
    console.log(`[@cocreate/state] ${processLabel} isCordon updated to: ${server?.state?.isCordon}`);
}

/**
 * Manages traffic shedding for specific tenant organization IDs.
 * 
 * @param {boolean|Array|Object} arg - Shedding configuration or organization list
 * @param {boolean} [internalCall=false] - Flag indicating internal cascade call
 */
export async function shed(arg, internalCall = false) {
    let organizations = [];
    let isShedding = false;

    if (arg === false || (arg && arg.organizations === false)) {
        isShedding = false;
    } else if (arg && arg.organizations !== undefined) {
        organizations = Array.isArray(arg.organizations) ? arg.organizations : [arg.organizations];
        isShedding = organizations.length > 0;
    } else if (arg) {
        organizations = Array.isArray(arg) ? arg : (typeof arg === 'string' ? [arg] : []);
        isShedding = organizations.length > 0;
    }

    // Prevent un-shedding if drain or shutdown is active
    if (!isShedding && (server?.state?.isDraining || server?.state?.isShuttingDown)) {
        console.warn(`[@cocreate/state] Blocked un-shed request while drain or shutdown is active.`);
        return;
    }

    if (server?.state?.isShedding === isShedding && organizations.length === 0) return;

    if (server?.state) {
        server.state.isShedding = isShedding;
        server.state.sheddingOrgs = new Set(organizations);
    }

    if (isShedding) {
        await cordon(true, true);
        if (server.isWorker && organizations.length > 0 && server.socket) {
            console.log(`[@cocreate/state] Selective eviction of org IDs:`, organizations);
            server.socket.destroyOrganizations(organizations);
        }
    } else {
        await cordon(false, true);
    }


    if (!internalCall) {
        await save();
    }

    const processLabel = server.isPrimary ? `Primary (${process.pid})` : `Worker ${process.pid} (ID: ${server.workerId})`;
    console.log(`[@cocreate/state] ${processLabel} isShedding updated to: ${server?.state?.isShedding}`);
}

/**
 * Drains active WebSocket connections and cordons process from accepting new requests.
 * 
 * @param {boolean|Object} [value=true] - Drain state toggle value
 * @param {boolean} [internalCall=false] - Flag indicating internal cascade call
 */
export async function drain(value = true, internalCall = false) {
    const isDraining = typeof value === 'boolean' ? value : (value && value.value !== undefined ? Boolean(value.value) : true);

    // Prevent un-draining if shutdown is active
    if (!isDraining && server?.state?.isShuttingDown) {
        console.warn(`[@cocreate/state] Blocked un-drain request while shutdown is active.`);
        return;
    }

    if (server?.state?.isDraining === isDraining) return;

    if (server?.state) {
        server.state.isDraining = isDraining;
    }

    if (isDraining) {
        await cordon(true, true);
        if (server.isWorker && server.socket) {
            console.log(`[@cocreate/state] Worker drain triggered. Purging websocket connections.`);
            server.socket.destroyAll();
        }
    } else {
        await cordon(false, true);
    }


    await server.emit('state.drain', { value: isDraining, await: true });

    if (!internalCall) {
        await save();
    }

    const processLabel = server.isPrimary ? `Primary (${process.pid})` : `Worker ${process.pid} (ID: ${server.workerId})`;
    console.log(`[@cocreate/state] ${processLabel} isDraining updated to: ${server?.state?.isDraining}`);
}

/** Proxies newly accepted TCP connections to peers while preserving active streams. */
export async function proxy(value = true, internalCall = false) {
    const isProxy = typeof value === 'boolean'
        ? value
        : Boolean(value && value.value !== undefined ? value.value : true);
    if (configuredRole('isProxy') !== undefined && configuredRole('isProxy') !== isProxy) return;
    if (!server?.state || server.state.isProxy === isProxy) return;
    server.state.isProxy = isProxy;
    await server.emit('state.proxy', { value: isProxy, await: true });
    if (!internalCall) await save();
}

/** Marks this node as DNS-only for routing, while preserving configured intent. */
export async function dns(value = true, internalCall = false) {
    const isDNS = typeof value === 'boolean'
        ? value
        : Boolean(value && value.value !== undefined ? value.value : true);
    if (configuredRole('isDNS') !== undefined && configuredRole('isDNS') !== isDNS) return;
    if (!server?.state || server.state.isDNS === isDNS) return;
    server.state.isDNS = isDNS;
    await server.emit('state.dns', { value: isDNS, await: true });
    if (!internalCall) await save();
}

/**
 * Triggers a process restart across primary or worker processes.
 * 
 * @param {Object} [payload={}] - Payload options
 * @param {boolean} [fromEvent=false] - Event trigger flag
 */
export async function restart(payload = {}, fromEvent = false) {
    if (!fromEvent) {
        return server.state.execute({ ...(payload && typeof payload === 'object' ? payload : {}), execute: 'state.restart' });
    }

    if (server.isPrimary) {
        if (payload && (payload.isPrimary || payload.primary)) {
            console.log(`[@cocreate/state] [PRIMARY] App restart commanded. Triggering global graceful shutdown...`);
            triggerGlobalShutdown('API_RESTART');
        }
    } else {
        if (payload && (payload.isPrimary || payload.primary)) return;

        console.log(`[@cocreate/state] [WORKER ${server.workerId}] Restart triggered. Commencing drain...`);
        await save('restarting');
        await shutdownWorker('API_RESTART');
    }
}

/**
 * Triggers an OS kernel reboot sequence on the primary node.
 * 
 * @param {Object} [payload={}] - Payload options
 * @param {boolean} [fromEvent=false] - Event trigger flag
 */
export function reboot(payload = {}, fromEvent = false) {
    if (!fromEvent) {
        return server.state.execute({ ...(payload && typeof payload === 'object' ? payload : {}), execute: 'state.reboot' });
    }

    if (!server.isPrimary) return;

    console.log(`[@cocreate/state] [PRIMARY] OS Reboot requested. Commencing graceful shutdown before kernel reboot...`);
    if (server.state) server.state.status = 'REBOOTING';
    
    save();

    triggerGlobalShutdown('OS_REBOOT', () => {
        console.log(`[@cocreate/state] [PRIMARY] Executing OS Reboot: sudo reboot`);
        exec('sudo reboot', (err) => {
            if (err) {
                console.error("[@cocreate/state] Failed to execute sudo reboot:", err.message);
                process.exit(1);
            }
        });
    });
}

/**
 * Triggers an OS poweroff sequence on the primary node.
 * 
 * @param {Object} [payload={}] - Payload options
 * @param {boolean} [fromEvent=false] - Event trigger flag
 */
export function shutdown(payload = {}, fromEvent = false) {
    if (!fromEvent) {
        return server.state.execute({ ...(payload && typeof payload === 'object' ? payload : {}), execute: 'state.shutdown' });
    }

    if (!server.isPrimary) return;

    console.log(`[@cocreate/state] [PRIMARY] OS Shutdown requested. Commencing graceful shutdown before VM poweroff...`);
    if (server.state) server.state.status = 'STOPPED';

    triggerGlobalShutdown('OS_SHUTDOWN', () => {
        console.log(`[@cocreate/state] [PRIMARY] Executing OS Poweroff: sudo poweroff`);
        exec('sudo poweroff', (err) => {
            if (err) {
                console.error("[@cocreate/state] Failed to execute sudo poweroff:", err.message);
                process.exit(1);
            }
        });
    });
}

/**
 * Orchestrates graceful shutdown across the primary and its native workers.
 * 
 * @param {string} reason - Cause for shutdown sequence initiation
 * @param {Function} [completionCallback] - Completion callback function
 */
export async function triggerGlobalShutdown(reason, completionCallback) {
    if (!server.isPrimary || server.state?.isShuttingDown) return;
    const shutdownDeadline = Date.now() + stateConfig.shutdownTimeoutMs;

    console.log(`\n[@cocreate/state] [PRIMARY] Commencing Global Shutdown Sequence (Reason: ${reason})...`);
    
    if (server.state) {
        server.state.isShuttingDown = true;
        server.state.shutdownCompletionCallback = completionCallback;

        // Update top-level status only if this is an explicit OS-level reboot or poweroff
        if (reason === 'OS_SHUTDOWN') {
            server.state.status = 'STOPPED';
        } else if (reason === 'OS_REBOOT') {
            server.state.status = 'REBOOTING';
        }
    }

    let finalizing;
    const finalizeShutdown = () => {
        if (finalizing) return finalizing;
        finalizing = (async () => {
            try {
                // In single-process mode consumers such as AI live on the primary.
                if (server.isWorker) await runShutdownHandlers(reason);
                const remaining = shutdownDeadline - Date.now();
                if (remaining > 0) {
                    try { await server.repository?.stop(reason, { timeoutMs: remaining }); }
                    catch { console.error('[@cocreate/state] Repository shutdown checkpoint failed or timed out.'); }
                }
                await save('stopped');
            } finally {
                if (server.state?.primaryShutdownTimeout) {
                    clearTimeout(server.state.primaryShutdownTimeout);
                    server.state.primaryShutdownTimeout = null;
                }
            }
        })();
        return finalizing;
    };

    if (server.state) server.state.finalizeShutdown = finalizeShutdown;

    // Start the deadline before DB writes or drains; either can stall while listeners remain open.
    if (server.state) {
        server.state.primaryShutdownTimeout = setTimeout(async () => {
            console.error(`[@cocreate/state] [PRIMARY] Shutdown Timeout exceeded (${stateConfig.shutdownTimeoutMs / 1000}s). Forcing process exit.`);
            closeFallbackServers();
            if (server.isWorker) {
                void runShutdownHandlers(reason).finally(() => {
                    if (typeof completionCallback === 'function') completionCallback();
                    else process.exit(1);
                });
                setTimeout(() => process.exit(1), 5000).unref?.();
            } else {
                for (const worker of server.workers?.values?.() || []) worker.process?.kill?.('SIGKILL');
                if (typeof completionCallback === 'function') completionCallback();
                else process.exit(1);
            }
        }, stateConfig.shutdownTimeoutMs);
    }

    // Step 1: Execute primary drain
    try { await drain(true, true); }
    catch (error) { console.error('[@cocreate/state] Failed to drain during shutdown:', error.message); }

    // Single-process services must release their listeners before DB state writes can delay shutdown.
    if (server.isWorker) {
        try { await runShutdownHandlers(reason); }
        catch (error) { console.error('[@cocreate/state] Failed to stop local services during shutdown:', error.message); }
    }

    // Native cluster worker handles deliver SIGTERM; each worker's process
    // signal handler runs its bounded State shutdown lifecycle.
    try { server.workers?.clear?.(); }
    catch (error) { console.error('[@cocreate/state] Failed to stop workers during shutdown:', error.message); }

    // Persist after listener shutdown begins so storage failures cannot hold ports open.
    try { await save('stopped'); }
    catch (error) { console.error('[@cocreate/state] Failed to publish shutdown state:', error.message); }
    
    if (server.workers && server.workers.size === 0) {
        console.log("[@cocreate/state] [PRIMARY] No active workers detected. Concluding shutdown.");
        await finalizeShutdown();
        if (typeof completionCallback === 'function') setTimeout(completionCallback, 1000);
        else setTimeout(() => process.exit(0), 1000);
    }
}

/**
 * Evaluates active worker states and activates/deactivates emergency primary fallback HTTP server.
 */
export function evaluatePrimaryFallback() {
    if (!server?.isPrimary) return;
    if (server.isWorker) {
        closeFallbackServers();
        return;
    }
    if (server.state?.isShuttingDown) {
        closeFallbackServers();
        return;
    }

    const workersList = server.workers ? Array.from(server.workers.values()) : [];
    const allWorkersDown = workersList.length === 0 || workersList.every(w => w.isListening === false);
    const isCordoned = Boolean(server.state?.isCordon || server.state?.isCordoned);

    if (allWorkersDown || isCordoned) {
        if (!fallbackServers.size) {
            const ports = server.config.get('ports') || {};
            const BIND_IP = process.env.BIND_IP || server.bindIp || '0.0.0.0';

            const handleFallback = (req, res) => {
                res.writeHead(503, {
                    "Content-Type": "text/plain",
                    "Retry-After": "5"
                });
                res.end("Service Unavailable: All workers cordoned or inactive");
            };
            
            const configured = new Map([
                [Number(ports.http ?? 80), false],
                [Number(ports.https ?? 443), true]
            ]);
            for (const [port, secure] of configured) {
                if (secure && (!server.tls || typeof server.tls.createHttpsOptions !== 'function')) continue;
                const listener = secure
                    ? Https.createServer(server.tls.createHttpsOptions(server), handleFallback)
                    : Http.createServer(handleFallback);
                fallbackServers.set(port, listener);
                listener.once('listening', () => {
                    if (fallbackAnnounced) return;
                    fallbackAnnounced = true;
                    console.log(`[@cocreate/state] [PRIMARY] All workers cordoned/down. Primary fallback active (500 mode).`);
                });
                listener.on('error', error => {
                    const reason = error.code === 'EADDRINUSE'
                        ? `port ${port} is already in use; leaving the existing listener untouched`
                        : `port ${port}: ${error.message}`;
                    console.error(`[@cocreate/state] [PRIMARY] Could not bind fallback listener: ${reason}`);
                });
                listener.listen(port, BIND_IP);
            }
        }
    } else {
        if (fallbackServers.size) {
            closeFallbackServers();
            console.log(`[@cocreate/state] [PRIMARY] Workers active. Deactivating Primary fallback.`);
        }
    }
}

/** Publishes readiness after Node reports every native worker listening. */
async function handleWorkersReady() {
    if (!server?.isPrimary) return;
    evaluatePrimaryFallback();
    const workersReady = server.workers.size > 0 &&
        [...server.workers.values()].every(item => item.isListening);
    if (!workersReady) return;

    try {
        await save('running');
        await server.repository?.publish();
    } catch (error) {
        console.error(
            '[@cocreate/state] Failed to publish primary readiness or initial repository data:',
            error.message
        );
    }
}

/**
 * Initializes the StateManager service.
 * 
 * @param {Object} serverInstance - Core server instance
 * @returns {Promise<Object>} State object containing initial state flags, configuration, and control methods
 */
export async function init(serverInstance) {
    server = serverInstance;
    await claimPrimaryProcess(server);

    await loadStateConfig();

    if (server.isPrimary) {
        const response = await server.db.execute({
            execute: 'db.object.read',
            array: 'servers',
            filter: { query: { uuid: server.id }, limit: 1 },
            organizationId: server.organizationId,
            host: server.host
        });
        if (!response || response.success === false ||
            (Array.isArray(response.error) ? response.error.length : response.error) ||
            !Array.isArray(response.object)) {
            throw new Error('Unable to read the saved server deployment.');
        }
        await reclaimWorkerPorts(server, response.object[0]);
        const initialWorkerStates = server.workers.initialState(response.object[0]);
        const workerResponse = await server.db.execute(getServerObject(initialWorkerStates));
        if (workerResponse?.error?.length || (workerResponse?.error && !Array.isArray(workerResponse.error)))
            console.warn('[@cocreate/state] Could not update the worker profile:', workerResponse.error);
    }

    server.on('server.ready', async () => {
        await save('running');
    });
    setupSignalHandlers();

    if (server.isWorker) {
        server.on('telemetry', payload => {
            applyTelemetryState(payload?.data || payload).catch(error => {
                console.error('[@cocreate/state] Failed to apply telemetry state policy:', error.message);
            });
        });
    }

    return {
        config: stateConfig,
        status: 'RUNNING',
        isCordon: false,
        get isCordoned() { return this.isCordon; },
        set isCordoned(val) { this.isCordon = val; },
        isShedding: false,
        isDraining: false,
        isShuttingDown: false,
        isDNS: configuredRole('isDNS') ?? false,
        isProxy: configuredRole('isProxy') ?? false,
        sheddingOrgs: new Set(),
        execute: executeState,
        workersReady: handleWorkersReady,
        getServerObject,
        save,
        cordon,
        shed,
        drain,
        dns,
        proxy,
        restart,
        reboot,
        shutdown,
        triggerGlobalShutdown,
        evaluatePrimaryFallback
    };
}

export default {
    init
};
