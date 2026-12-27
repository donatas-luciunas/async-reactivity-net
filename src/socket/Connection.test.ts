import 'mocha';
import assert from 'assert';
import { createServer } from 'http';
import { AddressInfo } from 'net';
import { Computed, Ref } from 'async-reactivity';
import { WebSocket, WebSocketServer } from 'ws';

import Connection from './Connection.js';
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

    for (const name of ['socket', 'serializer', 'liveQueries', 'onMessage', 'onClose', 'add', 'watch', 'unwatch']) {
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
});
