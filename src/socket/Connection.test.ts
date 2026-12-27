import 'mocha';
import assert from 'assert';
import { createServer } from 'http';
import { AddressInfo } from 'net';
import { Computed, Ref } from 'async-reactivity';
import { WebSocket, WebSocketServer } from 'ws';

import Connection, { ConnectionOptions } from './Connection.js';
import Query from '../Query.js';
import { getQueryProperty, PropertyPathPart } from '../Serializer.js';

class MyLiveQuery extends Query {
    static readonly type: string = 'MyLiveQuery';

    constructor(readonly connection: Connection, readonly id: string) {
        super();
    }

    a = new Ref(5);
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const property = (name: string): PropertyPathPart => ({ type: 'property', name });

describe('Connection', function () {
    let query: MyLiveQuery;
    let requests: any[];
    let cleanup: () => void;
    let client: WebSocket;
    let socket: WebSocket;

    beforeEach(async function () {
        requests = [];
        const server = createServer();
        server.on('request', r => requests.push(r));
        const socketServer = new WebSocketServer({ server });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

        const connected = new Promise<WebSocket>(resolve => socketServer.once('connection', resolve));
        client = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
        const opened = new Promise(resolve => client.once('open', resolve));
        [socket] = await Promise.all([connected, opened]);

        query = new MyLiveQuery(new Connection(socket, [MyLiveQuery]), '1');
        cleanup = () => {
            client.terminate();
            socket.terminate();
            server.close();
        };
    });

    afterEach(function () {
        cleanup();
    });

    it('exposes query properties', async function () {
        assert.strictEqual(await getQueryProperty(query, [property('a'), property('value')]), 5);
    });

    it('does not expose own properties', function () {
        assert.deepStrictEqual(Object.getOwnPropertyNames(query.connection), []);
    });

    for (const name of ['socket', 'serializer', 'liveQueries', 'onMessage', 'onClose', 'add', 'watch', 'unwatch', 'close']) {
        it(`does not expose ${name}`, async function () {
            assert.strictEqual(await getQueryProperty(query, [property('connection'), property(name)]), undefined);
        });
    }

    it('does not allow forged http requests', async function () {
        try {
            await getQueryProperty(query, [
                ...['connection', 'socket', '_socket', 'server', '_events', 'request'].map(property),
                { type: 'function', arguments: [{ method: 'DELETE' }] as any }
            ]);
        } catch { }

        assert.deepStrictEqual(requests, []);
    });

    describe('dispose', function () {
        let shared: Ref<any>;
        let watched: number;
        let resolvePath: () => void;
        let pathRequested: Promise<void>;
        let received: string[];
        let connection: Connection;

        beforeEach(function () {
            shared = new Ref<any>('initial');
            watched = 0;
            received = [];
            client.on('message', data => received.push(data.toString()));

            let onPathRequested: () => void;
            pathRequested = new Promise(resolve => onPathRequested = resolve);
            const path = new Promise<void>(resolve => resolvePath = resolve);

            class SlowLiveQuery extends MyLiveQuery {
                static readonly type = 'SlowLiveQuery';

                // not registered, so only the watcher keeps it active
                fast = new Computed(value => {
                    watched++;
                    return value(shared);
                });

                constructor(connection: Connection, id: string) {
                    super(connection, id);
                    Object.defineProperty(this, 'slow', {
                        get: () => {
                            onPathRequested();
                            return path.then(() => this.fast);
                        }
                    });
                }
            }

            query.connection[Symbol.dispose]();
            connection = new Connection(socket, [SlowLiveQuery]);
        });

        const watch = (name: string) => client.send(JSON.stringify({
            liveQuery: { type: 'SlowLiveQuery', id: '1' },
            path: [property(name)],
            watch: true
        }));

        it('watches a slow path while connected', async function () {
            watch('slow');
            await pathRequested;
            resolvePath();
            await delay(20);

            assert.strictEqual(watched, 1);
            assert.strictEqual(received.length, 1);
        });

        it('does not watch when the socket closes while the path is resolving', async function () {
            watch('slow');
            await pathRequested;
            const closed = new Promise(resolve => socket.once('close', resolve));
            client.terminate();
            await closed;
            resolvePath();
            await delay(20);

            assert.strictEqual(watched, 0);
        });

        it('does not send a value that resolves after dispose', async function () {
            let resolveValue: (value: string) => void;
            shared.value = new Promise(resolve => resolveValue = resolve);
            watch('fast');
            while (!watched) {
                await delay(1);
            }

            connection[Symbol.dispose]();
            resolveValue!('late');
            await delay(20);

            assert.strictEqual(socket.readyState, WebSocket.OPEN);
            assert.deepStrictEqual(received, []);
        });
    });

    describe('limits', function () {
        let created: number;
        let received: any[];
        let closed: Promise<{ code: number; reason: string }>;

        const connect = (limits: ConnectionOptions) => {
            query.connection[Symbol.dispose]();
            created = 0;
            received = [];
            client.on('message', data => received.push(JSON.parse(data.toString())));
            closed = new Promise(resolve => client.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));

            class LimitedLiveQuery extends MyLiveQuery {
                b = new Ref(6);
                nested = { a: this.a };

                constructor(connection: Connection, id: string) {
                    super(connection, id);
                    created++;
                }
            }

            new Connection(socket, [LimitedLiveQuery], undefined, limits);
        };

        const send = (id: string, path: string[], action: object) => client.send(JSON.stringify({
            liveQuery: { type: 'MyLiveQuery', id },
            path: path.map(property),
            ...action
        }));
        const watch = { watch: true };
        const unwatch = { unwatch: true };

        it('closes when there are too many live queries', async function () {
            connect({ maxLiveQueries: 2 });
            for (let i = 0; i < 10; i++) {
                send(`${i}`, ['a'], watch);
            }

            assert.deepStrictEqual(await closed, { code: 4008, reason: 'Too many live queries' });
            assert.strictEqual(created, 2);
        });

        it('allows existing live queries when the limit is reached', async function () {
            connect({ maxLiveQueries: 1 });
            send('1', ['a'], watch);
            send('1', ['b'], watch);
            await delay(20);

            assert.deepStrictEqual(received.map(m => m.set.value), [5, 6]);
            assert.strictEqual(client.readyState, WebSocket.OPEN);
        });

        it('closes when there are too many watchers', async function () {
            connect({ maxWatchers: 1 });
            send('1', ['a'], watch);
            send('1', ['b'], watch);

            assert.deepStrictEqual(await closed, { code: 4008, reason: 'Too many watchers' });
        });

        it('does not count removed or repeated watchers', async function () {
            connect({ maxWatchers: 1 });
            send('1', ['a'], watch);
            send('1', ['a'], watch);
            send('1', ['a'], unwatch);
            send('1', ['b'], watch);
            await delay(20);

            assert.deepStrictEqual(received.map(m => m.set.value), [5, 6]);
            assert.strictEqual(client.readyState, WebSocket.OPEN);
        });

        it('closes when the path is too long', async function () {
            connect({ maxPathLength: 1 });
            send('1', ['nested', 'a'], watch);

            assert.deepStrictEqual(await closed, { code: 4008, reason: 'Path is too long' });
            assert.strictEqual(created, 0);
        });

        it('allows a path at the limit', async function () {
            connect({ maxPathLength: 2 });
            send('1', ['nested', 'a'], watch);
            await delay(20);

            assert.deepStrictEqual(received.map(m => m.set.value), [5]);
        });

        it('has default limits', async function () {
            connect({});
            send('1', new Array(101).fill('a'), watch);

            assert.deepStrictEqual(await closed, { code: 4008, reason: 'Path is too long' });
        });
    });

    describe('errors', function () {
        let errors: unknown[];
        let unhandled: unknown[];
        let received: any[];
        let closed: Promise<{ code: number; reason: string }>;
        let shared: Ref<any>;
        let connection: Connection;
        let mochaListeners: NodeJS.UnhandledRejectionListener[];
        const onUnhandled = (e: unknown) => unhandled.push(e);

        // mocha would fail the run on its own, but not always in the test that caused it
        beforeEach(function () {
            mochaListeners = process.listeners('unhandledRejection');
            process.removeAllListeners('unhandledRejection');
            process.on('unhandledRejection', onUnhandled);
            errors = [];
            unhandled = [];
            received = [];
        });

        afterEach(function () {
            process.off('unhandledRejection', onUnhandled);
            mochaListeners.forEach(l => process.on('unhandledRejection', l));
        });

        const connect = (options?: ConnectionOptions) => {
            query.connection[Symbol.dispose]();
            client.on('message', data => received.push(JSON.parse(data.toString())));
            closed = new Promise(resolve => client.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));
            const ref = shared = new Ref<any>(5);

            class ErrorLiveQuery extends MyLiveQuery {
                a = ref;
            }

            connection = new Connection(socket, [ErrorLiveQuery], undefined, options);
        };
        const collect = { onError: (e: unknown) => { errors.push(e); } };

        const message = (path: string[], action: object, type = 'MyLiveQuery') => JSON.stringify({
            liveQuery: { type, id: '1' },
            path: path.map(property),
            ...action
        });
        const watch = { watch: true };

        const badMessages = {
            'invalid JSON': 'x',
            'an unknown live query type': message(['a'], watch, 'Unknown'),
            'a path through a missing property': message(['missing', 'a'], watch)
        };

        for (const [name, data] of Object.entries(badMessages)) {
            it(`closes on ${name}`, async function () {
                connect();
                client.send(data);

                assert.deepStrictEqual(await closed, { code: 4011, reason: 'Internal error' });
                await delay(20);
                assert.deepStrictEqual(unhandled, []);
            });

            it(`passes ${name} to onError and stays open`, async function () {
                connect(collect);
                client.send(data);
                client.send(message(['a'], watch));
                await delay(20);

                assert.strictEqual(errors.length, 1);
                assert.ok(errors[0] instanceof Error);
                assert.deepStrictEqual(received.map(m => m.set.value), [5]);
                assert.strictEqual(client.readyState, WebSocket.OPEN);
                assert.deepStrictEqual(unhandled, []);
            });
        }

        it('closes when a value cannot be serialized', async function () {
            connect();
            shared.value = 1n;
            client.send(message(['a'], watch));

            assert.deepStrictEqual(await closed, { code: 4011, reason: 'Internal error' });
            await delay(20);
            assert.deepStrictEqual(unhandled, []);
        });

        it('keeps watching after a value cannot be serialized when onError is given', async function () {
            connect(collect);
            shared.value = 1n;
            client.send(message(['a'], watch));
            await delay(20);
            shared.value = 6;
            await delay(20);

            assert.strictEqual(errors.length, 1);
            assert.deepStrictEqual(received.map(m => m.set.value), [6]);
            assert.deepStrictEqual(unhandled, []);
        });

        it('accepts a rejected value that nobody watches', async function () {
            connect(collect);
            client.send(message(['a'], { set: { type: 'reject', value: 1 } }));
            await delay(20);

            assert.deepStrictEqual(errors, []);
            assert.deepStrictEqual(unhandled, []);
            assert.strictEqual(client.readyState, WebSocket.OPEN);
            await assert.rejects(async () => shared.value, e => e === 1);
        });

        it('allows onError to close the connection', async function () {
            let passed: Connection | undefined;
            connect({
                onError: (_, c) => {
                    passed = c;
                    c.close(4000, 'Bad message');
                }
            });
            client.send('x');

            assert.deepStrictEqual(await closed, { code: 4000, reason: 'Bad message' });
            assert.strictEqual(passed, connection);
        });
    });
});
