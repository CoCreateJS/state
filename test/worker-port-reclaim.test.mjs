import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import Net from 'node:net';
import { EventEmitter } from 'node:events';
import { init } from '../src/server.js';

function listenOnce(port) {
    return new Promise((resolve, reject) => {
        const listener = Net.createServer();
        listener.once('error', reject);
        listener.listen(port, '0.0.0.0', () => {
            const address = listener.address();
            listener.close(error => error ? reject(error) : resolve(address.port));
        });
    });
}

function waitForLine(stream) {
    return new Promise((resolve, reject) => {
        let text = '';
        const onData = chunk => {
            text += chunk;
            const end = text.indexOf('\n');
            if (end !== -1) {
                stream.off('data', onData);
                resolve(text.slice(0, end));
            }
        };
        stream.on('data', onData);
        stream.once('error', reject);
    });
}

async function findPortBase() {
    for (let attempt = 0; attempt < 20; attempt++) {
        const basePort = await listenOnce(0);
        if (basePort > 1024 && basePort < 65533) {
            try {
                await listenOnce(basePort);
                await listenOnce(basePort + 1);
                await listenOnce(basePort + 2);
                return basePort;
            } catch {}
        }
    }
    throw new Error('Could not find three available consecutive test ports.');
}

test('State reclaims persisted worker processes and their per-worker ports before resetting records', async t => {
    const basePort = await findPortBase();
    const workerPort = basePort + 1;
    const childSource = `
        const net = require('node:net');
        const listener = net.createServer();
        listener.listen(Number(process.argv[1]), '0.0.0.0', () => process.stdout.write('ready\\n'));
        process.on('SIGTERM', () => listener.close(() => process.exit(0)));
    `;
    const previousWorker = spawn(process.execPath, ['-e', childSource, String(workerPort)], {
        stdio: ['ignore', 'pipe', 'inherit']
    });
    t.after(() => {
        if (previousWorker.exitCode == null && previousWorker.signalCode == null) previousWorker.kill('SIGKILL');
    });
    await waitForLine(previousWorker.stdout);
    await assert.rejects(listenOnce(workerPort), /EADDRINUSE/, 'the simulated previous worker owns its port');

    const oldSignalHandlers = new Map(['SIGINT', 'SIGTERM', 'SIGBREAK']
        .map(signal => [signal, new Set(process.listeners(signal))]));
    t.after(() => {
        for (const [signal, previous] of oldSignalHandlers) {
            for (const listener of process.listeners(signal)) {
                if (!previous.has(listener)) process.off(signal, listener);
            }
        }
    });

    const savedServer = {
        totalWorkers: 2,
        ports: { workerBase: basePort },
        worker1: { pid: previousWorker.pid, status: 'running' },
        worker2: { pid: null, status: 'stopped' }
    };
    const server = new EventEmitter();
    Object.assign(server, {
        id: 'test-server',
        organizationId: 'test-org',
        host: 'localhost',
        isPrimary: true,
        isWorker: false,
        ports: { workerBase: basePort },
        config: {
            get: key => key === 'PID' ? process.pid : undefined,
            set() {},
            async query() { return undefined; }
        },
        workers: {
            size: 2,
            initialState() {
                assert.equal(previousWorker.exitCode, 0, 'the recorded worker stops before its state is reset');
                return { worker1: { pid: null, status: 'stopped' } };
            }
        },
        db: {
            async execute(payload) {
                return payload.execute === 'db.object.read'
                    ? { success: true, object: [savedServer], error: [] }
                    : { success: true, error: [] };
            }
        }
    });

    await init(server);
    assert.equal(previousWorker.exitCode, 0);
    await listenOnce(workerPort);
    await listenOnce(basePort);
    await listenOnce(basePort + 2);
});
