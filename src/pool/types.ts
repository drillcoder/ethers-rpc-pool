import type { JsonRpcProvider } from "ethers";

import type { RpcPoolLogger } from "../observability/types.js";

export interface RpcNetworkConfig {
    readonly chainId: number;
    readonly rpcUrls: readonly string[];
}

export interface RpcPoolManagerConfig {
    readonly networks: readonly RpcNetworkConfig[];
    readonly requestTimeoutMs: number;
    readonly operationTimeoutMs: number;
    readonly logger?: RpcPoolLogger;
}

export type RpcCallback<Result> = (provider: JsonRpcProvider) => Promise<Result>;

export interface RpcExecutionOptions {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

export interface RpcBroadcastOptions extends RpcExecutionOptions {
    readonly maxCount?: number;
}

export interface RpcEachExecutionOptions extends RpcExecutionOptions {
    readonly maxCount?: number;
}

interface RpcEndpointIdentity {
    readonly endpointNumber: number;
    readonly hostname: string;
}

interface RpcEndpointFulfilledResult<Result> extends RpcEndpointIdentity {
    readonly status: "fulfilled";
    readonly value: Result;
}

interface RpcEndpointRejectedResult extends RpcEndpointIdentity {
    readonly status: "rejected";
    readonly reason: unknown;
}

export type RpcEndpointResult<Result> = RpcEndpointFulfilledResult<Result> | RpcEndpointRejectedResult;
