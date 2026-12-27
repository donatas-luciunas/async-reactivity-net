import 'mocha';
import assert from 'assert';
import { Computed, Ref } from 'async-reactivity';

import FetchResponder from './FetchResponder.js';
import Query from '../Query.js';
import { Input, PropertyPathPart } from '../Serializer.js';

let created = 0;

class MyQuery extends Query {
    static readonly type = 'MyQuery';

    constructor() {
        super();
        created++;
    }

    a = new Ref(1);
    double = new Computed(value => value(this.a) * 2);
}

const path = (...names: string[]): PropertyPathPart[] => names.map(name => ({ type: 'property', name }));
const inputs = (count: number): Input[] => Array.from({ length: count }, (_, i) => ({ target: path('a', 'value'), value: i + 1 }));

describe('FetchResponder', function () {
    beforeEach(function () {
        created = 0;
    });

    it('allows a request at the limits', async function () {
        const responder = new FetchResponder([MyQuery], { maxInputs: 2, maxPathLength: 2 });
        const result = await responder.run({ type: 'MyQuery', inputs: inputs(2), output: path('double', 'value') });
        assert.strictEqual(result, 4);
    });

    it('rejects too many inputs', async function () {
        const responder = new FetchResponder([MyQuery], { maxInputs: 2 });
        await assert.rejects(responder.run({ type: 'MyQuery', inputs: inputs(3), output: path('double', 'value') }), /Too many inputs/);
        assert.strictEqual(created, 0);
    });

    it('rejects an output path that is too long', async function () {
        const responder = new FetchResponder([MyQuery], { maxPathLength: 2 });
        await assert.rejects(responder.run({ type: 'MyQuery', inputs: [], output: path('a', 'b', 'value') }), /Path is too long/);
        assert.strictEqual(created, 0);
    });

    it('rejects an input path that is too long', async function () {
        const responder = new FetchResponder([MyQuery], { maxPathLength: 2 });
        await assert.rejects(responder.run({
            type: 'MyQuery',
            inputs: [{ target: path('a', 'b', 'value'), value: 1 }],
            output: path('double', 'value')
        }), /Path is too long/);
        assert.strictEqual(created, 0);
    });

    it('has default limits', async function () {
        const responder = new FetchResponder([MyQuery]);
        await assert.rejects(responder.run({ type: 'MyQuery', inputs: inputs(1001), output: path('double', 'value') }), /Too many inputs/);
        await assert.rejects(responder.run({ type: 'MyQuery', inputs: [], output: path(...new Array(101).fill('a')) }), /Path is too long/);
    });
});
