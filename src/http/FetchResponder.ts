import { QueryConstructor } from "../Query.js";
import { getQueryProperty } from "../Serializer.js";
import { FetchBody } from "./FetchQuery.js";

// use Infinity to turn a limit off
export interface FetchLimits {
    maxInputs?: number;
    maxPathLength?: number;
}

export default class FetchResponder {
    private queryTypes: Map<string, QueryConstructor>;

    #limits: Required<FetchLimits>;

    constructor(queryTypes: QueryConstructor[], { maxInputs = 1_000, maxPathLength = 100 }: FetchLimits = {}) {
        this.#limits = { maxInputs, maxPathLength };
        this.queryTypes = new Map(queryTypes.map(t => [t.type, t]));
    }

    async run(body: FetchBody) {
        if (body.inputs.length > this.#limits.maxInputs) {
            throw new Error('Too many inputs');
        }
        for (const path of [body.output, ...body.inputs.map(i => i.target)]) {
            if (path.length > this.#limits.maxPathLength) {
                throw new Error('Path is too long');
            }
        }

        const type = this.queryTypes.get(body.type)!;
        const query = new type();

        try {
            for (const input of body.inputs) {
                {
                    const lastPathPart = input.target.pop();
                    if (lastPathPart?.type !== 'property' || lastPathPart?.name !== 'value') {
                        throw new Error('Last path part must be property "value"');
                    }
                }

                const target = await getQueryProperty(query, input.target);
                target.value = input.value;
            }

            {
                const lastPathPart = body.output.pop();
                if (lastPathPart?.type !== 'property' || lastPathPart?.name !== 'value') {
                    throw new Error('Last path part must be property "value"');
                }

                const target = await getQueryProperty(query, body.output);
                const result = await target.value;

                return result;
            }
        } finally {
            query[Symbol.dispose]();
        }
    }
}