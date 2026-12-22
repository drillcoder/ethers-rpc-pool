import { RpcBroadcastError, RpcPoolClosedError, UnknownNetworkError } from "../errors/errors.js";
import type { RpcBroadcastFailure } from "../errors/errors.js";
import { createRpcCounters } from "../observability/counters.js";
import type { RpcErrorCategory, RpcPoolSnapshot } from "../observability/types.js";
import { assertReservationCurrent, runAttempt } from "./attempt.js";
import { getBroadcastOutcome, getSignedTransactionHash, sendSignedTransaction } from "./broadcast.js";
import { OperationCancellation } from "./cancellation.js";
import type { OperationDeadline } from "./cancellation.js";
import { assertPositiveSafeInteger, normalizeManagerConfig } from "./config.js";
import { ManagedEndpoint } from "./endpoint.js";
import { createRuntime } from "./runtime.js";
import type { RuntimeDependencies } from "./runtime.js";
import { reserveEndpoint, waitForEndpointAvailability } from "./state.js";
import type { EndpointReservation, EndpointSelectionMode, NetworkState, PoolState } from "./state.js";
import type {
    RpcBroadcastOptions,
    RpcCallback,
    RpcEachExecutionOptions,
    RpcEndpointResult,
    RpcExecutionOptions,
    RpcPoolManagerConfig,
} from "./types.js";

interface PreviousFailure {
    readonly category: RpcErrorCategory;
    readonly endpoint: ManagedEndpoint;
}

const defaultBroadcastCount = 3;

export class RpcPoolManager {
    readonly #closeCompletion = Promise.resolve();
    readonly #closeController = new AbortController();
    readonly #operationTimeoutMs: number;
    readonly #runtime: RuntimeDependencies;
    readonly #state: PoolState<ManagedEndpoint>;

    public constructor(config: RpcPoolManagerConfig) {
        const { logger, networks, operationTimeoutMs, requestTimeoutMs } = normalizeManagerConfig(config);
        const runtime = createRuntime();
        const counters = createRpcCounters();
        this.#operationTimeoutMs = operationTimeoutMs;
        this.#runtime = runtime;
        this.#state = {
            counters,
            networks: new Map(networks.map(({ chainId, rpcUrls }) => [chainId, {
                chainId,
                endpoints: rpcUrls.map((rpcUrl, index) => new ManagedEndpoint({
                    chainId,
                    counters,
                    endpointNumber: index + 1,
                    logger,
                    requestTimeoutMs,
                    rpcUrl,
                    runtime,
                })),
                primaryRetrySelections: 0,
                reservationClock: 0,
                selectionCursor: 0,
            }])),
        };
    }

    public async executeWithRetry<Result>(
        chainId: number,
        callback: RpcCallback<Result>,
        options: RpcExecutionOptions = {},
    ): Promise<Result> {
        return await this.#execute(chainId, callback, options, "retry");
    }

    public async executeOnce<Result>(
        chainId: number,
        callback: RpcCallback<Result>,
        options: RpcExecutionOptions = {},
    ): Promise<Result> {
        return await this.#execute(chainId, callback, options, "once");
    }

    public async executeOnEach<Result>(
        chainId: number,
        callback: RpcCallback<Result>,
        options: RpcEachExecutionOptions = {},
    ): Promise<readonly RpcEndpointResult<Result>[]> {
        const network = this.#openNetwork(chainId);
        const maxCount = options.maxCount ?? network.endpoints.length;
        assertPositiveSafeInteger(maxCount, "maxCount");
        const deadline = this.#startDeadline(chainId, options);
        const callCancellation = this.#createCancellation(options);
        const branchCancellation = new OperationCancellation(this.#runtime, [callCancellation.signal], deadline);
        try {
            const branches = await this.#launchOnDistinctEndpoints(
                network,
                maxCount,
                branchCancellation,
                async (reservation) => await this.#executeBranch(network, reservation, branchCancellation, callback),
            );
            const results = await callCancellation.race(Promise.all(branches));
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
        const network = this.#openNetwork(chainId);
        const maxCount = options.maxCount ?? defaultBroadcastCount;
        assertPositiveSafeInteger(maxCount, "maxCount");
        const deadline = this.#startDeadline(chainId, options);
        const hash = getSignedTransactionHash(signedTx, chainId);
        const cancellation = this.#createCancellation(options, deadline);
        const failures: RpcBroadcastFailure[] = [];
        let branches: readonly Promise<string>[] = [];
        try {
            branches = await this.#launchOnDistinctEndpoints(
                network,
                maxCount,
                cancellation,
                async (reservation, index) => {
                    const failure = await this.#broadcastBranch(network, reservation, cancellation, signedTx, hash);
                    if (failure === null) {
                        return hash;
                    }
                    failures[index] = failure;
                    throw failure.error;
                },
            );
            return await cancellation.race(Promise.any(branches));
        } catch (error: unknown) {
            cancellation.signal.throwIfAborted();
            throw error instanceof AggregateError ? new RpcBroadcastError(chainId, hash, failures) : error;
        } finally {
            void Promise.allSettled(branches).then(() => { cancellation.dispose(); });
        }
    }

    public close(): Promise<void> {
        if (!this.#closeController.signal.aborted) {
            this.#closeController.abort(new RpcPoolClosedError());
            for (const network of this.#state.networks.values()) {
                for (const endpoint of network.endpoints) {
                    endpoint.provider.destroy();
                }
            }
        }
        return this.#closeCompletion;
    }

    public getSnapshot(): RpcPoolSnapshot {
        const monotonicNow = this.#runtime.monotonicNow();
        const epochNow = this.#runtime.epochNow();
        const { counters } = this.#state;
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
            closed: this.#closeController.signal.aborted,
            errorsByCategory: Object.freeze(Object.fromEntries(counters.errorsByCategory)),
            networks: Object.freeze(networks),
            requestsByMethod: Object.freeze(Object.fromEntries(counters.requestsByMethod)),
            totalActiveGroups: networks
                .flatMap(({ endpoints }) => endpoints)
                .reduce((total, { activeGroups }) => total + activeGroups, 0),
            totalRequests: counters.totalRequests,
        });
    }

    async #execute<Result>(
        chainId: number,
        callback: RpcCallback<Result>,
        options: RpcExecutionOptions,
        mode: EndpointSelectionMode,
    ): Promise<Result> {
        const network = this.#openNetwork(chainId);
        const cancellation = this.#createCancellation(options, this.#startDeadline(chainId, options));
        try {
            return await this.#executeAttempts(network, callback, cancellation, mode);
        } finally {
            cancellation.dispose();
        }
    }

    async #executeAttempts<Result>(
        network: NetworkState<ManagedEndpoint>,
        callback: RpcCallback<Result>,
        cancellation: OperationCancellation,
        mode: EndpointSelectionMode,
    ): Promise<Result> {
        let previousFailure: PreviousFailure | undefined;
        for (;;) {
            cancellation.signal.throwIfAborted();
            const primaryAttempt = previousFailure === undefined;
            const reservation = reserveEndpoint(network, this.#runtime.monotonicNow(), mode, primaryAttempt);
            if (reservation === null) {
                await this.#waitForEndpoint(network, cancellation);
                continue;
            }

            const { endpoint } = reservation;
            if (previousFailure !== undefined && previousFailure.endpoint !== endpoint) {
                previousFailure.endpoint.emit({
                    category: previousFailure.category,
                    nextEndpointNumber: endpoint.endpointNumber,
                    nextHostname: endpoint.hostname,
                    type: "switch",
                });
            }
            const outcome = await runAttempt(network, reservation, cancellation, mode, callback);
            if (outcome.status === "fulfilled") {
                return outcome.value;
            }
            if (!outcome.retry) {
                throw outcome.reason;
            }
            previousFailure = { category: outcome.category, endpoint };
        }
    }

    async #launchOnDistinctEndpoints<Branch>(
        network: NetworkState<ManagedEndpoint>,
        maxCount: number,
        cancellation: OperationCancellation,
        launch: (reservation: EndpointReservation<ManagedEndpoint>, index: number) => Branch,
    ): Promise<readonly Branch[]> {
        const reservations: EndpointReservation<ManagedEndpoint>[] = [];
        const reserved = new Set<ManagedEndpoint>();
        for (;;) {
            cancellation.signal.throwIfAborted();
            while (reservations.length < maxCount) {
                const reservation = reserveEndpoint(network, this.#runtime.monotonicNow(), "once", false, reserved);
                if (reservation === null) {
                    break;
                }
                reservations.push(reservation);
                reserved.add(reservation.endpoint);
            }
            if (reservations.length > 0) {
                return reservations.map(launch);
            }
            await this.#waitForEndpoint(network, cancellation);
        }
    }

    async #executeBranch<Result>(
        network: NetworkState<ManagedEndpoint>,
        reservation: EndpointReservation<ManagedEndpoint>,
        cancellation: OperationCancellation,
        callback: RpcCallback<Result>,
    ): Promise<RpcEndpointResult<Result>> {
        const { endpointNumber, hostname } = reservation.endpoint;
        const outcome = await runAttempt(network, reservation, cancellation, "once", callback);
        return outcome.status === "fulfilled"
            ? Object.freeze({ endpointNumber, hostname, status: "fulfilled", value: outcome.value })
            : Object.freeze({ endpointNumber, hostname, status: "rejected", reason: outcome.reason });
    }

    async #broadcastBranch(
        network: NetworkState<ManagedEndpoint>,
        reservation: EndpointReservation<ManagedEndpoint>,
        cancellation: OperationCancellation,
        signedTx: string,
        hash: string,
    ): Promise<RpcBroadcastFailure | null> {
        let sent = false;
        const outcome = await runAttempt(network, reservation, cancellation, "once", async (provider) => {
            assertReservationCurrent(reservation);
            sent = true;
            await sendSignedTransaction(provider, signedTx, hash);
        });
        if (outcome.status === "fulfilled") {
            return null;
        }
        const { reason: error } = outcome;
        return {
            endpointNumber: reservation.endpoint.endpointNumber,
            error,
            outcome: getBroadcastOutcome(sent, error),
        };
    }

    async #waitForEndpoint(
        network: NetworkState<ManagedEndpoint>,
        { signal }: OperationCancellation,
    ): Promise<void> {
        await waitForEndpointAvailability(network, { runtime: this.#runtime, signal });
    }

    #openNetwork(chainId: number): NetworkState<ManagedEndpoint> {
        if (this.#closeController.signal.aborted) {
            throw new RpcPoolClosedError();
        }
        const network = this.#state.networks.get(chainId);
        if (network === undefined) {
            throw new UnknownNetworkError(chainId);
        }

        return network;
    }

    #startDeadline(chainId: number, options: RpcExecutionOptions): OperationDeadline {
        const timeoutMs = options.timeoutMs ?? this.#operationTimeoutMs;
        assertPositiveSafeInteger(timeoutMs, "timeoutMs");
        options.signal?.throwIfAborted();
        return { chainId, deadlineMs: this.#runtime.monotonicNow() + timeoutMs, timeoutMs };
    }

    #createCancellation(options: RpcExecutionOptions, deadline?: OperationDeadline): OperationCancellation {
        const closeSignal = this.#closeController.signal;
        return new OperationCancellation(
            this.#runtime,
            options.signal === undefined ? [closeSignal] : [options.signal, closeSignal],
            deadline,
        );
    }
}
