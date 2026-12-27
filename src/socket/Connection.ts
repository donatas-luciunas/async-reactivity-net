import { WebSocket, MessageEvent, Data } from 'ws';
import { Dependency, Ref, Watcher } from 'async-reactivity';
import { LiveQuery, LiveQueryConstructor } from "./LiveQuery.js";
import { getQueryProperty, PropertyPathPart } from '../Serializer.js';

export interface Message {
    liveQuery: {
        type: string;
        id: string;
    };
    path: PropertyPathPart[];
    set?: any;
    watch?: boolean;
    unwatch?: boolean;
}

const getLiveQueryKey = (type: string, id: string) => `${type}-${id}`;

interface Serializer {
    parse(data: Data): any;
    stringify(value: any): Data;
}

export interface ConnectionOptions {
    // use Infinity to turn a limit off
    maxLiveQueries?: number;
    maxWatchers?: number;
    maxPathLength?: number;
    // called when a message cannot be processed or a value cannot be sent
    // the connection stays open unless the handler closes it, without a handler it is always closed
    onError?: (error: unknown, connection: Connection) => void;
}

// 1008 and 1011 would be the standard codes, but browsers only allow 1000 and 3000-4999
const limitExceededCode = 4008;
const internalErrorCode = 4011;

export default class Connection {
    #socket: WebSocket;
    #liveQueryTypes: Map<string, LiveQueryConstructor>;
    #liveQueries = new Map<string, LiveQuery>();
    #watchers = new Map<Dependency<any>, Watcher<any>>();
    #serializer: Serializer;
    #maxLiveQueries: number;
    #maxWatchers: number;
    #maxPathLength: number;
    #onError: ConnectionOptions['onError'];
    #disposed = false;

    constructor(
        socket: WebSocket,
        liveQueryTypes: LiveQueryConstructor[],
        serializer: Serializer = JSON,
        { maxLiveQueries = 10_000, maxWatchers = 10_000, maxPathLength = 100, onError }: ConnectionOptions = {}
    ) {
        this.#maxLiveQueries = maxLiveQueries;
        this.#maxWatchers = maxWatchers;
        this.#maxPathLength = maxPathLength;
        this.#onError = onError;
        this.#serializer = serializer;
        this.#socket = socket;
        this.#liveQueryTypes = new Map(liveQueryTypes.map(t => [t.type, t]));
        socket.addEventListener('message', this.#onMessage);
        socket.addEventListener('close', this.#onClose);
    }

    // nothing awaits event listeners, so an error that escapes here would be an unhandled rejection
    #onMessage = async (event: MessageEvent) => {
        try {
            await this.#processMessage(event);
        } catch (e) {
            this.#handleError(e);
        }
    };

    async #processMessage(event: MessageEvent) {
        const message: Message = this.#serializer.parse(event.data);

        if (message.path.length > this.#maxPathLength) {
            this.#closeOnLimit('Path is too long');
            return;
        }

        const liveQuery = this.#getOrCreateLiveQuery(message.liveQuery);
        if (!liveQuery) {
            this.#closeOnLimit('Too many live queries');
            return;
        }

        const property: Dependency<any> = await getQueryProperty(liveQuery, message.path);

        if (message.watch) {
            if (!this.#disposed && !this.#watchers.has(property)) {
                if (this.#watchers.size >= this.#maxWatchers) {
                    this.#closeOnLimit('Too many watchers');
                    return;
                }

                let previousData: Data;
                this.#watchers.set(property, new Watcher(property, async (value) => {
                    let set;
                    try {
                        set = {
                            type: 'resolve',
                            value: await value
                        };
                    } catch (e) {
                        set = {
                            type: 'reject',
                            value: e
                        };
                    }
                    if (this.#disposed) {
                        return;
                    }
                    try {
                        const data = this.#serializer.stringify({
                            liveQuery: {
                                type: (liveQuery.constructor as LiveQueryConstructor).type,
                                id: liveQuery.id,
                            },
                            path: message.path,
                            set
                        });
                        if (data === previousData) {
                            return;
                        }
                        this.#socket.send(data);
                        previousData = data;
                    } catch (e) {
                        this.#handleError(e);
                    }
                }));
            }
        } else if (message.unwatch) {
            const w = this.#watchers.get(property);
            this.#watchers.delete(property);
            w?.dispose();
        } else if (message.set) {
            const value = message.set.type === 'resolve' ? Promise.resolve(message.set.value) : Promise.reject(message.set.value);
            // a rejected value is valid even if nobody reads it, readers still get the rejection
            value.catch(() => { });
            (property as Ref<any>).value = value;
        }
    }

    #onClose = () => {
        this[Symbol.dispose]()
    };

    #handleError(error: unknown) {
        if (this.#onError) {
            this.#onError(error, this);
        } else {
            this.close(internalErrorCode, 'Internal error');
        }
    }

    #closeOnLimit(reason: string) {
        this.close(limitExceededCode, reason);
    }

    close(code?: number, reason?: string) {
        this[Symbol.dispose]();
        this.#socket.close(code, reason);
    }

    // returns undefined when a new live query would exceed the limit
    #getOrCreateLiveQuery(liveQueryHead: { type: string; id: string }) {
        const key = getLiveQueryKey(liveQueryHead.type, liveQueryHead.id);
        let liveQuery = this.#liveQueries.get(key);
        if (!liveQuery) {
            if (this.#liveQueries.size >= this.#maxLiveQueries) {
                return undefined;
            }
            const type = this.#liveQueryTypes.get(liveQueryHead.type)!;
            liveQuery = new type(this, liveQueryHead.id) as LiveQuery;
            this.#liveQueries.set(key, liveQuery);
        }
        return liveQuery;
    }

    add(liveQuery: LiveQuery) {
        const key = getLiveQueryKey((liveQuery.constructor as LiveQueryConstructor).type, liveQuery.id);
        this.#liveQueries.set(key, liveQuery);
    }

    watch(liveQuery: LiveQuery, path: PropertyPathPart[]) {
        this.#socket.send(this.#serializer.stringify({
            liveQuery: {
                type: (liveQuery.constructor as LiveQueryConstructor).type,
                id: liveQuery.id
            },
            path,
            watch: true
        }));
    }

    unwatch(liveQuery: LiveQuery, path: PropertyPathPart[]) {
        this.#socket.send(this.#serializer.stringify({
            liveQuery: {
                type: (liveQuery.constructor as LiveQueryConstructor).type,
                id: liveQuery.id
            },
            path,
            unwatch: true
        }));
    }

    [Symbol.dispose]() {
        this.#disposed = true;
        this.#socket.removeEventListener('message', this.#onMessage);
        this.#socket.removeEventListener('close', this.#onClose);
        for (const watcher of this.#watchers.values()) {
            watcher.dispose();
        }
        for (const liveQuery of this.#liveQueries.values()) {
            liveQuery[Symbol.dispose]();
        }
    }
}