import { AsyncLocalStorage } from "node:async_hooks";

import { JsonRpcProvider, makeError } from "ethers";
import type {
    JsonRpcError,
    JsonRpcPayload,
    JsonRpcResult,
    Networkish,
    Subscriber,
    Subscription,
} from "ethers";

import { createRuntime } from "../pool/runtime.js";
import type { RuntimeDependencies } from "../pool/runtime.js";
import { classifyRpcTransportError } from "./classification.js";
import type { RpcErrorClassification } from "./classification.js";
import { isJsonRpcReply } from "./json-rpc.js";
import type { JsonRpcReply } from "./json-rpc.js";
import { RpcRequestTimeoutError } from "./request-timeout-error.js";
import { RpcTransportResponseError } from "./response-error.js";
import { wrapSubscriber } from "./subscriber.js";

export type HttpRequest = (
    input: string,
    init: RequestInit,
) => Promise<Response>;

export interface EndpointJsonRpcProviderOptions {
    readonly requestTimeoutMs: number;
    readonly observer?: RpcTransportObserver;
    readonly request?: HttpRequest;
    readonly runtime?: Partial<RuntimeDependencies>;
}

export interface FinishedRpcRequest {
    readonly method: string;
    readonly startedAt: number;
    readonly finishedAt: number;
    readonly durationMs: number;
}

export interface RpcTransportObserver {
    onError(request: FinishedRpcRequest, failure: RpcErrorClassification): void;
    onRequest(method: string, startedAt: number): void;
    onResponse(request: FinishedRpcRequest): void;
}

export interface RequestContextOptions {
    readonly beforeRequest?: () => void;
    readonly signal?: AbortSignal;
}

interface RequestContext {
    readonly beforeRequest: (() => void) | undefined;
    readonly signal: AbortSignal;
}

interface TransportReply {
    readonly headers: Readonly<Record<string, string>>;
    readonly reply: JsonRpcReply;
    readonly status: number;
}

interface RpcErrorResponse {
    readonly method: string;
    readonly error: Readonly<JsonRpcError["error"]>;
}

interface RpcFailure {
    readonly classification: RpcErrorClassification;
    readonly response?: RpcErrorResponse;
}

const rpcFailures = new WeakMap<object, RpcFailure>();

function findRpcFailure(error: unknown): RpcFailure | undefined {
    return typeof error === "object" && error !== null ? rpcFailures.get(error) : undefined;
}

export function getRpcErrorResponse(error: unknown): RpcErrorResponse | undefined {
    return findRpcFailure(error)?.response;
}

export function getRpcFailure(error: unknown): RpcErrorClassification | undefined {
    return findRpcFailure(error)?.classification;
}

export class EndpointJsonRpcProvider extends JsonRpcProvider {
    readonly #context = new AsyncLocalStorage<RequestContext>();
    readonly #observer: RpcTransportObserver | undefined;
    readonly #request: HttpRequest;
    readonly #requestTimeoutMs: number;
    readonly #runtime: RuntimeDependencies;
    readonly #subscriberWrappers = new WeakMap<Subscriber, Subscriber>();
    readonly #url: string;
    #nextId = 1;

    public constructor(
        url: string,
        network: Networkish,
        options: EndpointJsonRpcProviderOptions,
    ) {
        super(url, network, {
            batchMaxCount: 1,
            cacheTimeout: -1,
            staticNetwork: true,
        });

        this.#url = url;
        this.#observer = options.observer;
        this.#request = options.request ?? globalThis.fetch;
        this.#requestTimeoutMs = options.requestTimeoutMs;
        this.#runtime = createRuntime(options.runtime);
    }

    public async runInContext<Result>(
        operation: () => Promise<Result>,
        { beforeRequest, signal }: RequestContextOptions = {},
    ): Promise<Result> {
        const controller = new AbortController();
        const abort = (): void => { controller.abort(signal?.reason); };
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted === true) {
            abort();
        }
        try {
            return await this.#context.run({ beforeRequest, signal: controller.signal }, operation);
        } finally {
            signal?.removeEventListener("abort", abort);
            controller.abort(new Error("RPC attempt context is no longer active"));
        }
    }

    public override async send(method: string, params: unknown[] | Record<string, unknown>): Promise<unknown> {
        this._start();
        const payload: JsonRpcPayload = {
            id: this.#nextId++,
            jsonrpc: "2.0",
            method,
            params,
        };
        const response = await this.#sendOne(payload);
        return (response as { readonly result: unknown }).result;
    }

    public override async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
        const payloads = Array.isArray(payload) ? payload : [payload];

        return await Promise.all(
            payloads.map(async (singlePayload) => await this.#sendOne(singlePayload)),
        );
    }

    public override _getSubscriber(subscription: Subscription): Subscriber {
        return this.#wrapSubscriber(super._getSubscriber(subscription));
    }

    public override _recoverSubscriber(oldSubscriber: Subscriber, newSubscriber: Subscriber): void {
        super._recoverSubscriber(
            this.#wrapSubscriber(oldSubscriber),
            this.#wrapSubscriber(newSubscriber),
        );
    }

    #wrapSubscriber(subscriber: Subscriber): Subscriber {
        const wrapper = this.#subscriberWrappers.get(subscriber)
            ?? wrapSubscriber(subscriber, (operation) => { this.#context.exit(operation); });
        this.#subscriberWrappers.set(subscriber, wrapper);
        return wrapper;
    }

    async #sendOne(payload: JsonRpcPayload): Promise<JsonRpcResult> {
        if (this.destroyed) {
            throw makeError("provider destroyed", "UNSUPPORTED_OPERATION", { operation: "send" });
        }
        const serializedBody = JSON.stringify(payload);
        const context = this.#context.getStore();
        context?.signal.throwIfAborted();
        context?.beforeRequest?.();

        const { method } = payload;
        const startedAt = this.#runtime.epochNow();
        const startedMonotonic = this.#runtime.monotonicNow();
        const finish = (finishedAt: number): FinishedRpcRequest => ({
            durationMs: this.#runtime.monotonicNow() - startedMonotonic,
            finishedAt,
            method,
            startedAt,
        });
        this.#observer?.onRequest(method, startedAt);
        try {
            const { headers, reply, status } = await this.#requestReply(payload, serializedBody, context?.signal);
            const finishedAt = this.#runtime.epochNow();
            if ("error" in reply) {
                const jsonRpcError = Object.freeze({ ...reply.error });
                const classification = classifyRpcTransportError(
                    new RpcTransportResponseError(status, headers, jsonRpcError),
                    finishedAt,
                );
                const error = super.getRpcError(payload, reply);
                rpcFailures.set(error, { classification, response: { error: jsonRpcError, method } });
                this.#observer?.onError(finish(finishedAt), classification);
                throw error;
            }
            this.#observer?.onResponse(finish(finishedAt));
            return reply;
        } catch (error: unknown) {
            if (getRpcFailure(error) !== undefined) {
                throw error;
            }
            const finishedAt = this.#runtime.epochNow();
            const classification = classifyRpcTransportError(error, finishedAt);
            if (typeof error === "object" && error !== null) {
                rpcFailures.set(error, { classification });
            }
            this.#observer?.onError(finish(finishedAt), classification);
            throw error;
        }
    }

    async #requestReply(
        payload: JsonRpcPayload,
        serializedBody: string,
        contextSignal: AbortSignal | undefined,
    ): Promise<TransportReply> {
        const controller = new AbortController();
        const abort = (): void => { controller.abort(contextSignal?.reason); };
        contextSignal?.addEventListener("abort", abort, { once: true });
        const timeout = this.#runtime.setTimeout(() => {
            controller.abort(new RpcRequestTimeoutError(this.#requestTimeoutMs));
        }, this.#requestTimeoutMs);

        try {
            const response = await this.#request(this.#url, {
                body: serializedBody,
                headers: {
                    "content-type": "application/json",
                },
                method: "POST",
                signal: controller.signal,
            });
            const { ok, status } = response;
            const headers = Object.freeze(Object.fromEntries(response.headers.entries()));
            let body: unknown;

            try {
                body = await response.json();
            } catch (cause) {
                throw new RpcTransportResponseError(status, headers, undefined, { cause }, ok);
            }

            const reply = isJsonRpcReply(body, payload.id) ? body : undefined;
            if (ok && reply !== undefined) {
                return { headers, reply, status };
            }
            const jsonRpcError = reply !== undefined && "error" in reply
                ? Object.freeze({ ...reply.error })
                : undefined;
            throw new RpcTransportResponseError(status, headers, jsonRpcError, undefined, ok);
        } finally {
            contextSignal?.removeEventListener("abort", abort);
            this.#runtime.clearTimeout(timeout);
        }
    }
}
