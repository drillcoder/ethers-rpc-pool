import { createEndpointCounters, recordRpcError, recordRpcRequest } from "../observability/counters.js";
import type { RpcCounters } from "../observability/counters.js";
import type { RpcErrorCategory, RpcPoolLogger, RpcPoolLoggerEvent } from "../observability/types.js";
import { EndpointChainIdVerifier } from "../transport/chain-id.js";
import { EndpointJsonRpcProvider } from "../transport/provider.js";
import type { RuntimeDependencies } from "./runtime.js";
import { updateEndpointLatency } from "./state.js";
import type { EndpointFailureStreaks, EndpointState } from "./state.js";

type EventDetails<Event> = Event extends RpcPoolLoggerEvent
    ? Omit<Event, "chainId" | "endpointNumber" | "hostname" | "timestamp">
    : never;

export interface ManagedEndpointOptions {
    readonly chainId: number;
    readonly counters: RpcCounters;
    readonly endpointNumber: number;
    readonly logger: RpcPoolLogger | undefined;
    readonly requestTimeoutMs: number;
    readonly rpcUrl: string;
    readonly runtime: RuntimeDependencies;
}

export class ManagedEndpoint implements EndpointState {
    public activeGroups = 0;
    public cooldownUntil: number | null = null;
    public readonly counters = createEndpointCounters();
    public readonly endpointNumber: number;
    public excludedReason: EndpointState["excludedReason"] = null;
    public readonly failureStreaks: EndpointFailureStreaks = { long: 0, short: 0 };
    public readonly hostname: string;
    public latencyEwmaMs: number | null = null;
    public lastReserved = 0;
    public probeToken: EndpointState["probeToken"] = null;
    public readonly provider: EndpointJsonRpcProvider;
    public readonly runtime: RuntimeDependencies;
    public status: EndpointState["status"] = "available";
    public readonly verifier: EndpointChainIdVerifier;
    public version = 0;
    readonly #chainId: number;
    readonly #logger: RpcPoolLogger | undefined;
    readonly #poolCounters: RpcCounters;

    public constructor(options: ManagedEndpointOptions) {
        const { chainId, counters, endpointNumber, logger, requestTimeoutMs, rpcUrl, runtime } = options;
        this.endpointNumber = endpointNumber;
        this.hostname = new URL(rpcUrl).hostname;
        this.runtime = runtime;
        this.#chainId = chainId;
        this.#logger = logger;
        this.#poolCounters = counters;
        this.provider = new EndpointJsonRpcProvider(rpcUrl, chainId, {
            observer: {
                onError: (request, { category, httpStatus, retryAfterMs }) => {
                    this.recordError(category);
                    updateEndpointLatency(this, request.durationMs);
                    this.emit({
                        ...request,
                        category,
                        type: "error",
                        ...(httpStatus === null ? {} : { httpStatus }),
                        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
                    }, request.finishedAt);
                },
                onRequest: (method, startedAt) => {
                    recordRpcRequest(counters, this.counters, method);
                    this.emit({ method, startedAt, type: "request" }, startedAt);
                },
                onResponse: (request) => {
                    updateEndpointLatency(this, request.durationMs);
                    this.emit({ ...request, type: "response" }, request.finishedAt);
                },
            },
            requestTimeoutMs,
        });
        this.verifier = new EndpointChainIdVerifier(this.provider, chainId);
    }

    public recordError(category: RpcErrorCategory): void {
        recordRpcError(this.#poolCounters, this.counters, category);
    }

    public emit(details: EventDetails<RpcPoolLoggerEvent>, timestamp = this.runtime.epochNow()): void {
        const logger = this.#logger;
        if (logger === undefined) {
            return;
        }
        const event: RpcPoolLoggerEvent = Object.freeze({
            ...details,
            chainId: this.#chainId,
            endpointNumber: this.endpointNumber,
            hostname: this.hostname,
            timestamp,
        });
        const log = async (): Promise<void> => { await logger(event); };
        void log().catch(() => undefined);
    }
}
