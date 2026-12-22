import type { JsonRpcProvider } from "ethers";
import { Transaction } from "ethers";

import {
    OperationTimeoutError,
    RpcBroadcastError,
    RpcEndpointDataError,
    RpcPoolClosedError,
    UnknownNetworkError,
} from "../errors/errors.js";
import type { RpcBroadcastFailure } from "../errors/errors.js";
import {
    createEndpointCounters,
    createRpcCounters,
    recordRpcError,
    recordRpcRequest,
} from "../observability/counters.js";
import type { RpcErrorCategory, RpcPoolLogger, RpcPoolLoggerEvent, RpcPoolSnapshot } from "../observability/types.js";
import { EndpointChainIdVerifier, RpcChainIdMismatchError } from "../transport/chain-id.js";
import type { RpcCooldownClassification, RpcErrorClassification } from "../transport/classification.js";
import { EndpointJsonRpcProvider, getRpcErrorResponse, getRpcFailure } from "../transport/provider.js";
import { normalizeManagerConfig } from "./config.js";
import { EndpointReservationUnavailableError } from "./attempt.js";
import {
    applyEndpointDataCooldown,
    applyLongCooldown,
    applyShortCooldown,
    excludeEndpoint,
    extendCooldown,
} from "./cooldown.js";
import { createRuntime } from "./runtime.js";
import type { RuntimeDependencies, TimerHandle } from "./runtime.js";
import {
    isEndpointReservationCurrent,
    notifyNetworkStateChanged,
    reserveEndpoint,
    runEndpointReservation,
    updateEndpointLatency,
    waitForEndpointAvailability,
} from "./state.js";
import type { EndpointFailureStreaks, EndpointReservation, EndpointState, NetworkState, PoolState } from "./state.js";
import type {
    RpcBroadcastOptions,
    RpcEachExecutionOptions,
    RpcEndpointResult,
    RpcExecutionOptions,
    RpcPoolManagerConfig,
} from "./types.js";

class ManagedEndpoint implements EndpointState {
    public activeGroups = 0;
    public cooldownUntil: number | null = null;
    public readonly counters = createEndpointCounters();
    public excludedReason: EndpointState["excludedReason"] = null;
    public readonly failureStreaks: EndpointFailureStreaks = { long: 0, short: 0 };
    public latencyEwmaMs: number | null = null;
    public lastReserved = 0;
    public probeToken: EndpointState["probeToken"] = null;
    public readonly provider: EndpointJsonRpcProvider;
    public status: EndpointState["status"] = "available";
    public readonly verifier: EndpointChainIdVerifier;
    public version = 0;
    readonly #chainId: number;
    public readonly hostname: string;
    readonly #logger: RpcPoolLogger | undefined;
    readonly #runtime: RuntimeDependencies;

    public constructor(
        public readonly endpointNumber: number,
        rpcUrl: string,
        chainId: number,
        requestTimeoutMs: number,
        counters: PoolState["counters"],
        runtime: RuntimeDependencies,
        logger: RpcPoolLogger | undefined,
    ) {
        this.#chainId = chainId;
        this.hostname = new URL(rpcUrl).hostname;
        this.#logger = logger;
        this.#runtime = runtime;
        this.provider = new EndpointJsonRpcProvider(rpcUrl, chainId, {
            observer: {
                onError: (method, _error, classification, startedAt, finishedAt, durationMs) => {
                    recordRpcError(counters, this.counters, classification.category);
                    updateEndpointLatency(this, durationMs);
                    if (this.#logger === undefined) {
                        return;
                    }
                    this.#emit({
                        ...this.#transportEvent("error", method, startedAt, finishedAt),
                        category: classification.category,
                        durationMs,
                        ...(classification.httpStatus === null ? {} : { httpStatus: classification.httpStatus }),
                        ...("retryAfterMs" in classification
                            ? { retryAfterMs: classification.retryAfterMs }
                            : {}),
                    });
                },
                onRequest: (method, startedAt) => {
                    recordRpcRequest(counters, this.counters, method);
                    if (this.#logger === undefined) {
                        return;
                    }
                    this.#emit({
                        ...this.#baseEvent("request", startedAt),
                        method,
                        startedAt,
                    });
                },
                onResponse: (method, startedAt, finishedAt, durationMs) => {
                    updateEndpointLatency(this, durationMs);
                    if (this.#logger === undefined) {
                        return;
                    }
                    this.#emit({
                        ...this.#transportEvent("response", method, startedAt, finishedAt),
                        durationMs,
                    });
                },
            },
            requestTimeoutMs,
        });
        this.verifier = new EndpointChainIdVerifier(this.provider, chainId);
    }

    public emit(event: RpcPoolLoggerEvent): void {
        this.#emit(event);
    }

    public get loggingEnabled(): boolean {
        return this.#logger !== undefined;
    }

    public eventBase<Type extends RpcPoolLoggerEvent["type"]>(type: Type): {
        readonly chainId: number;
        readonly hostname: string;
        readonly endpointNumber: number;
        readonly timestamp: number;
        readonly type: Type;
    } {
        return this.#baseEvent(type, this.#runtime.epochNow());
    }

    #baseEvent<Type extends RpcPoolLoggerEvent["type"]>(type: Type, timestamp: number) {
        return {
            chainId: this.#chainId,
            hostname: this.hostname,
            endpointNumber: this.endpointNumber,
            timestamp,
            type,
        } as const;
    }

    #emit(event: RpcPoolLoggerEvent): void {
        try {
            void Promise.resolve(this.#logger?.(Object.freeze(event))).catch(() => undefined);
        } catch {
            // Logging is observational and must not affect pool control flow.
        }
    }

    #transportEvent<Type extends "error" | "response">(
        type: Type,
        method: string,
        startedAt: number,
        finishedAt: number,
    ) {
        return { ...this.#baseEvent(type, finishedAt), finishedAt, method, startedAt } as const;
    }
}

interface RetryDecision {
    readonly category: RpcErrorCategory;
    readonly error: unknown;
    readonly retry: boolean;
}

interface PreviousFailure {
    readonly category: RpcErrorCategory;
    readonly endpoint: ManagedEndpoint;
}

type OperationOptions = Omit<RpcExecutionOptions, "signal"> & { readonly signal: AbortSignal };
type ExecutionMode = "once" | "retry";

const deadlineEnforcedBySignalMs = Number.POSITIVE_INFINITY;

interface OperationDeadline {
    readonly chainId: number;
    readonly deadlineMs: number;
    readonly timeoutMs: number;
}

class OperationCancellation {
    public readonly signal: AbortSignal;
    readonly #controller = new AbortController();
    readonly #deadline: OperationDeadline | undefined;
    readonly #runtime: RuntimeDependencies;
    readonly #sourcesByPriority: readonly AbortSignal[];
    readonly #timer: TimerHandle | null;

    public constructor(
        runtime: RuntimeDependencies,
        sourcesByPriority: readonly AbortSignal[],
        deadline?: OperationDeadline,
    ) {
        this.#runtime = runtime;
        this.#deadline = deadline;
        this.signal = this.#controller.signal;
        this.#sourcesByPriority = sourcesByPriority;
        for (const source of sourcesByPriority) {
            source.addEventListener("abort", this.#abortWithHighestPriorityReason, { once: true });
        }
        this.#timer = deadline === undefined ? null : runtime.setTimeout(() => {
            this.#abortWithTimeout(deadline);
        }, Math.max(0, deadline.deadlineMs - runtime.monotonicNow()));
    }

    public throwIfAbortedOrExpired(): void {
        if (this.#deadline !== undefined && this.#runtime.monotonicNow() >= this.#deadline.deadlineMs) {
            this.#abortWithTimeout(this.#deadline);
        }
        this.signal.throwIfAborted();
    }

    public dispose(): void {
        if (this.#timer !== null) {
            this.#runtime.clearTimeout(this.#timer);
        }
        for (const source of this.#sourcesByPriority) {
            source.removeEventListener("abort", this.#abortWithHighestPriorityReason);
        }
    }

    #abortWithTimeout(deadline: OperationDeadline): void {
        this.#controller.abort(new OperationTimeoutError(deadline.chainId, deadline.timeoutMs));
    }

    readonly #abortWithHighestPriorityReason = (): void => {
        const abortedSource = this.#sourcesByPriority.find(({ aborted }) => aborted);
        this.#controller.abort(abortedSource?.reason);
    };
}

function assertOperationTimeout(timeoutMs: number): void {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
        throw new RangeError("timeoutMs must be a positive safe integer");
    }
}

function assertMaxCount(maxCount: number): void {
    if (!Number.isSafeInteger(maxCount) || maxCount <= 0) {
        throw new RangeError("maxCount must be a positive safe integer");
    }
}

async function raceWithAbort<Result>(startOperation: () => Promise<Result>, signal: AbortSignal): Promise<Result> {
    signal.throwIfAborted();

    let abort!: () => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
        abort = (): void => {
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Preserve signal.reason.
            reject(signal.reason);
        };
        signal.addEventListener("abort", abort, { once: true });
    });

    let operation: Promise<Result>;
    try {
        operation = Promise.resolve(startOperation());
    } catch (error) {
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Preserve callback rejection.
        operation = Promise.reject(error);
    }
    if (signal.aborted) {
        void operation.catch(() => undefined);
        void cancellation.catch(() => undefined);
        signal.throwIfAborted();
    }

    return await Promise.race([operation, cancellation]).finally(() => {
        signal.removeEventListener("abort", abort);
    });
}

export class RpcPoolManager {
    readonly #closeController = new AbortController();
    #closed = false;
    #closePromise: Promise<void> | null = null;
    readonly #operationTimeoutMs: number;
    readonly #runtime: RuntimeDependencies;
    readonly #state: PoolState<ManagedEndpoint>;

    public constructor(config: RpcPoolManagerConfig) {
        const normalized = normalizeManagerConfig(config);
        this.#operationTimeoutMs = normalized.operationTimeoutMs;
        this.#runtime = createRuntime();
        const counters = createRpcCounters();
        this.#state = {
            counters,
            networks: new Map(normalized.networks.map((network) => {
                const endpoints = network.rpcUrls.map((rpcUrl, index) => new ManagedEndpoint(
                    index + 1,
                    rpcUrl,
                    network.chainId,
                    normalized.requestTimeoutMs,
                    counters,
                    this.#runtime,
                    normalized.logger,
                ));
                const state: NetworkState<ManagedEndpoint> = {
                    chainId: network.chainId,
                    endpoints,
                    primaryRetrySelections: 0,
                    reservationClock: 0,
                    selectionCursor: 0,
                };
                return [network.chainId, state];
            })),
        };
    }

    public async executeWithRetry<Result>(
        chainId: number,
        callback: (provider: JsonRpcProvider) => Promise<Result>,
        options: RpcExecutionOptions = {},
    ): Promise<Result> {
        return await this.#execute(
            chainId,
            callback,
            options,
            "retry",
        );
    }

    public async executeOnce<Result>(
        chainId: number,
        callback: (provider: JsonRpcProvider) => Promise<Result>,
        options: RpcExecutionOptions = {},
    ): Promise<Result> {
        return await this.#execute(
            chainId,
            callback,
            options,
            "once",
        );
    }

    public async executeOnEach<Result>(
        chainId: number,
        callback: (provider: JsonRpcProvider) => Promise<Result>,
        options: RpcEachExecutionOptions = {},
    ): Promise<readonly RpcEndpointResult<Result>[]> {
        this.#assertOpen();
        const network = this.#network(chainId);
        const maxCount = options.maxCount ?? network.endpoints.length;
        assertMaxCount(maxCount);
        const timeoutMs = options.timeoutMs ?? this.#operationTimeoutMs;
        assertOperationTimeout(timeoutMs);
        options.signal?.throwIfAborted();
        const deadlineMs = this.#runtime.monotonicNow() + timeoutMs;
        const callCancellation = this.#operationCancellation(options);
        const branchCancellation = new OperationCancellation(
            this.#runtime,
            [callCancellation.signal],
            { chainId, deadlineMs, timeoutMs },
        );
        const branchOptions: OperationOptions = { signal: branchCancellation.signal };
        try {
            const branches = await this.#launchOnDistinctEndpoints(network, maxCount, branchOptions, (reservation) =>
                this.#executeBranch(network, reservation, callback, branchCancellation));
            const results = await raceWithAbort(() => Promise.all(branches), callCancellation.signal);
            return Object.freeze(results.sort((left, right) => left.endpointNumber - right.endpointNumber));
        } finally {
            branchCancellation.dispose();
            callCancellation.dispose();
        }
    }

    public async broadcastTransaction(
        chainId: number,
        signedTx: string,
        options: RpcBroadcastOptions = {},
    ): Promise<string> {
        this.#assertOpen();
        const network = this.#network(chainId);
        const maxCount = options.maxCount ?? 3;
        assertMaxCount(maxCount);
        const timeoutMs = options.timeoutMs ?? this.#operationTimeoutMs;
        assertOperationTimeout(timeoutMs);
        options.signal?.throwIfAborted();
        const transaction = Transaction.from(signedTx);
        const hash = transaction.hash;
        if (transaction.signature === null || hash === null) {
            throw new TypeError("signedTx must contain a signed transaction");
        }
        if (transaction.chainId !== BigInt(chainId)) {
            throw new TypeError("signedTx chain ID must match the requested network");
        }
        const deadlineMs = this.#runtime.monotonicNow() + timeoutMs;
        const cancellation = this.#operationCancellation(options, { chainId, deadlineMs, timeoutMs });
        const operationOptions: OperationOptions = { ...options, signal: cancellation.signal };
        let launched = false;
        try {
            const failures: RpcBroadcastFailure[] = [];
            const branches = await this.#launchOnDistinctEndpoints(
                network,
                maxCount,
                operationOptions,
                (reservation, index) => this.#broadcastBranch(
                    network,
                    reservation,
                    signedTx,
                    hash,
                    operationOptions,
                    cancellation,
                    (failure) => { failures[index] = failure; },
                ),
            );
            launched = true;
            void Promise.allSettled(branches).then(() => { cancellation.dispose(); });
            try {
                return await raceWithAbort(() => Promise.any(branches), operationOptions.signal);
            } catch {
                operationOptions.signal.throwIfAborted();
                throw new RpcBroadcastError(chainId, hash, failures);
            }
        } finally {
            if (!launched) cancellation.dispose();
        }
    }

    public close(): Promise<void> {
        if (this.#closePromise !== null) {
            return this.#closePromise;
        }

        this.#closed = true;
        this.#closeController.abort(new RpcPoolClosedError());
        for (const network of this.#state.networks.values()) {
            for (const endpoint of network.endpoints) {
                endpoint.provider.destroy();
            }
        }
        this.#closePromise = Promise.resolve();
        return this.#closePromise;
    }

    public getSnapshot(): RpcPoolSnapshot {
        const monotonicNow = this.#runtime.monotonicNow();
        const epochNow = this.#runtime.epochNow();
        const requestsByMethod = Object.freeze(Object.fromEntries(this.#state.counters.requestsByMethod));
        const errorsByCategory = Object.freeze(Object.fromEntries(this.#state.counters.errorsByCategory));
        const networks = [...this.#state.networks.values()].map((network) => Object.freeze({
            chainId: network.chainId,
            endpoints: Object.freeze(network.endpoints.map((endpoint) => Object.freeze({
                activeGroups: endpoint.activeGroups,
                cooldownUntil: endpoint.cooldownUntil === null
                    ? null
                    : epochNow + endpoint.cooldownUntil - monotonicNow,
                hostname: endpoint.hostname,
                endpointNumber: endpoint.endpointNumber,
                errorCount: endpoint.counters.errorCount,
                excludedReason: endpoint.excludedReason,
                latencyEwmaMs: endpoint.latencyEwmaMs,
                requestCount: endpoint.counters.requestCount,
                status: endpoint.status,
            }))),
        }));

        return Object.freeze({
            closed: this.#closed,
            errorsByCategory,
            networks: Object.freeze(networks),
            requestsByMethod,
            totalActiveGroups: [...this.#state.networks.values()].reduce((total, network) =>
                total + network.endpoints.reduce((networkTotal, endpoint) =>
                    networkTotal + endpoint.activeGroups, 0), 0),
            totalRequests: this.#state.counters.totalRequests,
        });
    }

    async #execute<Result>(
        chainId: number,
        callback: (client: EndpointJsonRpcProvider) => Promise<Result>,
        options: RpcExecutionOptions,
        mode: ExecutionMode,
    ): Promise<Result> {
        this.#assertOpen();
        const network = this.#network(chainId);
        const timeoutMs = options.timeoutMs ?? this.#operationTimeoutMs;
        assertOperationTimeout(timeoutMs);
        options.signal?.throwIfAborted();
        const deadlineMs = this.#runtime.monotonicNow() + timeoutMs;
        const cancellation = this.#operationCancellation(options, { chainId, deadlineMs, timeoutMs });
        const operationOptions: OperationOptions = { ...options, signal: cancellation.signal };

        try {
            return await this.#executeAttempts(
                network,
                callback,
                operationOptions,
                cancellation,
                mode,
            );
        } finally {
            cancellation.dispose();
        }
    }

    async #executeAttempts<Result>(
        network: NetworkState<ManagedEndpoint>,
        callback: (client: EndpointJsonRpcProvider) => Promise<Result>,
        options: OperationOptions,
        cancellation: OperationCancellation,
        mode: ExecutionMode,
    ): Promise<Result> {
        let previousFailure: PreviousFailure | undefined;
        let primaryAttempt = true;
        for (;;) {
            options.signal.throwIfAborted();
            const reservation = reserveEndpoint(network, this.#runtime.monotonicNow(), mode, primaryAttempt);
            if (reservation === null) {
                await this.#waitForEndpoint(network, options);
                continue;
            }

            const endpoint = reservation.endpoint;
            this.#emitSwitch(previousFailure, endpoint);
            let callbackStarted = false;
            try {
                const result = await runEndpointReservation(network, reservation, async () =>
                    await endpoint.provider.runWithDeadline(deadlineEnforcedBySignalMs, async () => {
                        await endpoint.verifier.verify();
                        options.signal.throwIfAborted();
                        callbackStarted = true;
                        return await raceWithAbort(() => callback(endpoint.provider), options.signal);
                    }, options.signal, () => {
                        cancellation.throwIfAbortedOrExpired();
                        return isEndpointReservationCurrent(reservation);
                    }));
                this.#emitRecovery(reservation.requiresProbe, endpoint);
                return result;
            } catch (error: unknown) {
                options.signal.throwIfAborted();
                const decision = this.#handleFailure(reservation, error, callbackStarted, mode);
                notifyNetworkStateChanged(network);
                if (!decision.retry) {
                    throw decision.error;
                }
                previousFailure = { category: decision.category, endpoint };
                primaryAttempt = false;
            }
        }
    }

    async #launchOnDistinctEndpoints<Branch>(
        network: NetworkState<ManagedEndpoint>,
        maxCount: number,
        options: OperationOptions,
        launch: (reservation: EndpointReservation<ManagedEndpoint>, index: number) => Branch,
    ): Promise<readonly Branch[]> {
        const reservations: EndpointReservation<ManagedEndpoint>[] = [];
        const excluded = new Set<ManagedEndpoint>();
        for (;;) {
            options.signal.throwIfAborted();
            while (reservations.length < maxCount) {
                const reservation = reserveEndpoint(network, this.#runtime.monotonicNow(), "once", false, excluded);
                if (reservation === null) break;
                reservations.push(reservation);
                excluded.add(reservation.endpoint);
            }
            if (reservations.length > 0) return reservations.map(launch);
            await this.#waitForEndpoint(network, options);
        }
    }

    async #executeBranch<Result>(
        network: NetworkState<ManagedEndpoint>,
        reservation: EndpointReservation<ManagedEndpoint>,
        callback: (provider: JsonRpcProvider) => Promise<Result>,
        cancellation: OperationCancellation,
    ): Promise<RpcEndpointResult<Result>> {
        const endpoint = reservation.endpoint;
        const { signal } = cancellation;
        const { endpointNumber, hostname } = endpoint;
        let callbackStarted = false;
        try {
            const value = await runEndpointReservation(network, reservation, async () =>
                await endpoint.provider.runWithDeadline(deadlineEnforcedBySignalMs, async () => {
                    await endpoint.verifier.verify();
                    signal.throwIfAborted();
                    callbackStarted = true;
                    return await raceWithAbort(() => callback(endpoint.provider), signal);
                }, signal, () => {
                    cancellation.throwIfAbortedOrExpired();
                    return isEndpointReservationCurrent(reservation);
                }));
            this.#emitRecovery(reservation.requiresProbe, endpoint);
            return Object.freeze({ endpointNumber, hostname, status: "fulfilled", value });
        } catch (error: unknown) {
            if (signal.aborted) {
                const reason: unknown = signal.reason;
                return Object.freeze({ endpointNumber, hostname, status: "rejected", reason });
            }
            this.#handleFailure(reservation, error, callbackStarted, "once");
            notifyNetworkStateChanged(network);
            return Object.freeze({ endpointNumber, hostname, status: "rejected", reason: error });
        }
    }

    #handleFailure(
        reservation: EndpointReservation<ManagedEndpoint>,
        error: unknown,
        callbackStarted: boolean,
        mode: ExecutionMode,
    ): RetryDecision {
        const endpoint = reservation.endpoint;
        if (error instanceof EndpointReservationUnavailableError) {
            return { category: "unknown", error, retry: mode === "retry" };
        }
        if (error instanceof RpcEndpointDataError) {
            recordRpcError(this.#state.counters, endpoint.counters, "endpoint-data");
            if (reservation.version === endpoint.version) {
                const cooldownUntil = applyEndpointDataCooldown(endpoint, this.#runtime.monotonicNow(), this.#runtime);
                this.#emitCooldown(endpoint, "endpoint-data", cooldownUntil);
            }
            return { category: "endpoint-data", error, retry: mode === "retry" };
        }
        if (error instanceof RpcChainIdMismatchError) {
            excludeEndpoint(endpoint, "chain-id-mismatch");
            return { category: "endpoint-data", error, retry: true };
        }
        const failure = getRpcFailure(error);
        if (failure === undefined) {
            return { category: "unknown", error, retry: false };
        }
        const decision = this.#applyTransportFailure(reservation, error, failure);
        return mode === "once" && callbackStarted ? { ...decision, retry: false } : decision;
    }

    #applyTransportFailure(
        reservation: EndpointReservation<ManagedEndpoint>,
        error: unknown,
        classification: RpcErrorClassification,
    ): RetryDecision {
        if (classification.action === "none") {
            return { category: classification.category, error, retry: false };
        }
        if (classification.action === "exclude") {
            excludeEndpoint(reservation.endpoint, "authorization");
        } else {
            this.#applyTransportCooldown(reservation, classification);
        }
        return { category: classification.category, error, retry: true };
    }

    #applyTransportCooldown(
        reservation: EndpointReservation<ManagedEndpoint>,
        classification: RpcCooldownClassification,
    ): void {
        const endpoint = reservation.endpoint;
        const nowMs = this.#runtime.monotonicNow();
        const retryAfterMs = classification.retryAfterMs ?? null;
        let cooldownUntil: number | null;
        if (reservation.version !== endpoint.version) {
            cooldownUntil = retryAfterMs === null
                ? null
                : extendCooldown(endpoint, nowMs, this.#runtime, retryAfterMs);
        } else if (classification.category === "rate-limit" || classification.category === "quota-limit") {
            cooldownUntil = applyLongCooldown(endpoint, nowMs, this.#runtime, retryAfterMs);
        } else {
            cooldownUntil = applyShortCooldown(endpoint, nowMs, this.#runtime, retryAfterMs);
        }
        if (cooldownUntil !== null) {
            this.#emitCooldown(endpoint, classification.category, cooldownUntil);
        }
    }

    #emitCooldown(endpoint: ManagedEndpoint, category: RpcErrorCategory, cooldownUntil: number): void {
        if (!endpoint.loggingEnabled) {
            return;
        }
        endpoint.emit({
            ...endpoint.eventBase("cooldown"),
            category,
            cooldownUntil: this.#runtime.epochNow() + cooldownUntil - this.#runtime.monotonicNow(),
        });
    }

    #emitRecovery(requiresProbe: boolean, endpoint: ManagedEndpoint): void {
        if (requiresProbe && endpoint.status === "available" && endpoint.loggingEnabled) {
            endpoint.emit(endpoint.eventBase("recovery"));
        }
    }

    #emitSwitch(previousFailure: PreviousFailure | undefined, endpoint: ManagedEndpoint): void {
        if (
            previousFailure === undefined
            || previousFailure.endpoint === endpoint
            || !previousFailure.endpoint.loggingEnabled
        ) {
            return;
        }
        previousFailure.endpoint.emit({
            ...previousFailure.endpoint.eventBase("switch"),
            category: previousFailure.category,
            nextHostname: endpoint.hostname,
            nextEndpointNumber: endpoint.endpointNumber,
        });
    }

    async #waitForEndpoint(network: NetworkState<ManagedEndpoint>, options: OperationOptions): Promise<void> {
        await waitForEndpointAvailability(network, {
            runtime: this.#runtime,
            signal: options.signal,
        });
    }

    #network(chainId: number): NetworkState<ManagedEndpoint> {
        const network = this.#state.networks.get(chainId);
        if (network === undefined) {
            throw new UnknownNetworkError(chainId);
        }

        return network;
    }

    #assertOpen(): void {
        if (this.#closed) {
            throw new RpcPoolClosedError();
        }
    }

    #operationCancellation(
        options: RpcExecutionOptions,
        deadline?: OperationDeadline,
    ): OperationCancellation {
        const closeSignal = this.#closeController.signal;
        return new OperationCancellation(
            this.#runtime,
            options.signal === undefined ? [closeSignal] : [options.signal, closeSignal],
            deadline,
        );
    }

    async #broadcastBranch(
        network: NetworkState<ManagedEndpoint>,
        reservation: EndpointReservation<ManagedEndpoint>,
        signedTx: string,
        hash: string,
        options: OperationOptions,
        cancellation: OperationCancellation,
        reportFailure: (failure: RpcBroadcastFailure) => void,
    ): Promise<string> {
        const endpoint = reservation.endpoint;
        let sent = false;
        try {
            const result = await runEndpointReservation(network, reservation, async () =>
                await endpoint.provider.runWithDeadline(deadlineEnforcedBySignalMs, async () =>
                    await raceWithAbort(async () => {
                        await endpoint.verifier.verify();
                        options.signal.throwIfAborted();
                        if (!isEndpointReservationCurrent(reservation)) throw new EndpointReservationUnavailableError();
                        sent = true;
                        let response: unknown;
                        try {
                            response = await endpoint.provider.send("eth_sendRawTransaction", [signedTx]);
                        } catch (error: unknown) {
                            options.signal.throwIfAborted();
                            const rpcResponse = getRpcErrorResponse(error);
                            const failure = getRpcFailure(error);
                            if (
                                rpcResponse?.method !== "eth_sendRawTransaction"
                                || rpcResponse.error.message?.trim().toLowerCase() !== "already known"
                                || failure?.action !== "none"
                                || failure.category !== "unknown"
                            ) {
                                throw error;
                            }
                            return hash;
                        }
                        options.signal.throwIfAborted();
                        if (typeof response !== "string" || response.toLowerCase() !== hash.toLowerCase()) {
                            throw new RpcEndpointDataError("RPC endpoint returned an invalid transaction hash");
                        }
                        return hash;
                    }, options.signal), options.signal, () => {
                        cancellation.throwIfAbortedOrExpired();
                        return isEndpointReservationCurrent(reservation);
                    }));
            this.#emitRecovery(reservation.requiresProbe, endpoint);
            return result;
        } catch (error: unknown) {
            options.signal.throwIfAborted();
            this.#handleFailure(reservation, error, sent, "once");
            notifyNetworkStateChanged(network);
            reportFailure({
                endpointNumber: endpoint.endpointNumber,
                error,
                outcome: this.#broadcastOutcome(sent, error),
            });
            throw error;
        }
    }

    #broadcastOutcome(sent: boolean, error: unknown): RpcBroadcastFailure["outcome"] {
        if (!sent) {
            return "not-sent";
        }
        return getRpcErrorResponse(error) === undefined ? "unknown" : "rejected";
    }
}
