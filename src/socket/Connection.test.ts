import 'mocha';
import assert from 'assert';
import { createServer } from 'http';
import { AddressInfo } from 'net';
import { Ref } from 'async-reactivity';
import { WebSocket, WebSocketServer } from 'ws';

import Connection from './Connection.js';
import Query from '../Query.js';
import { getQueryProperty, PropertyPathPart } from '../Serializer.js';

class MyLiveQuery extends Query {
    static readonly type = 'MyLiveQuery';

    constructor(readonly connection: Connection, readonly id: string) {
        super();
    }

    a = new Ref(5);
}

const property = (name: string): PropertyPathPart => ({ type: 'property', name });

describe('Connection', function () {
    let query: MyLiveQuery;
    let requests: any[];
    let cleanup: () => void;

    beforeEach(async function () {
        requests = [];
        const server = createServer();
        server.on('request', r => requests.push(r));
        const socketServer = new WebSocketServer({ server });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

        const connected = new Promise<WebSocket>(resolve => socketServer.once('connection', resolve));
        const client = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
        const opened = new Promise(resolve => client.once('open', resolve));
        const [socket] = await Promise.all([connected, opened]);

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
});
