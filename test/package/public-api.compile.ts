import type * as publicApi from "../../src/index.js";
import type {
    RpcBroadcastOptions,
    RpcBroadcastFailure,
    RpcCooldownLoggerEvent,
    RpcEachExecutionOptions,
    RpcEndpointExcludedReason,
    RpcEndpointResult,
    RpcEndpointSnapshot,
    RpcEndpointStatus,
    RpcErrorCategory,
    RpcErrorLoggerEvent,
    RpcExecutionOptions,
    RpcNetworkConfig,
    RpcNetworkSnapshot,
    RpcPoolLogger,
    RpcPoolLoggerEvent,
    RpcPoolManagerConfig,
    RpcPoolSnapshot,
    RpcRecoveryLoggerEvent,
    RpcRequestLoggerEvent,
    RpcResponseLoggerEvent,
    RpcSwitchLoggerEvent,
} from "../../src/index.js";

type Equal<Left, Right> = [Left] extends [Right]
    ? [Right] extends [Left]
        ? true
        : false
    : false;

type Expect<Value extends true> = Value;

type RuntimeExportName =
    | "NoUsableRpcEndpointError"
    | "OperationTimeoutError"
    | "RpcBroadcastError"
    | "RpcEndpointDataError"
    | "RpcPoolClosedError"
    | "RpcPoolManager"
    | "UnknownNetworkError";

type TypeOnlyExportName =
    | "RpcBroadcastOptions"
    | "RpcBroadcastFailure"
    | "RpcCooldownLoggerEvent"
    | "RpcEachExecutionOptions"
    | "RpcEndpointExcludedReason"
    | "RpcEndpointResult"
    | "RpcEndpointSnapshot"
    | "RpcEndpointStatus"
    | "RpcErrorCategory"
    | "RpcErrorLoggerEvent"
    | "RpcExecutionOptions"
    | "RpcNetworkConfig"
    | "RpcNetworkSnapshot"
    | "RpcPoolLogger"
    | "RpcPoolLoggerEvent"
    | "RpcPoolManagerConfig"
    | "RpcPoolSnapshot"
    | "RpcRecoveryLoggerEvent"
    | "RpcRequestLoggerEvent"
    | "RpcResponseLoggerEvent"
    | "RpcSwitchLoggerEvent";

export type PublicTypeImports = [
    RpcBroadcastOptions,
    RpcBroadcastFailure,
    RpcCooldownLoggerEvent,
    RpcEachExecutionOptions,
    RpcEndpointExcludedReason,
    RpcEndpointResult<number>,
    RpcEndpointSnapshot,
    RpcEndpointStatus,
    RpcErrorCategory,
    RpcErrorLoggerEvent,
    RpcExecutionOptions,
    RpcNetworkConfig,
    RpcNetworkSnapshot,
    RpcPoolLogger,
    RpcPoolLoggerEvent,
    RpcPoolManagerConfig,
    RpcPoolSnapshot,
    RpcRecoveryLoggerEvent,
    RpcRequestLoggerEvent,
    RpcResponseLoggerEvent,
    RpcSwitchLoggerEvent,
];

export type RuntimeExportsAreExact = Expect<
    Equal<keyof typeof publicApi, RuntimeExportName>
>;

export type TypeOnlyExportsHaveNoRuntimeValues = Expect<
    Equal<Extract<TypeOnlyExportName, keyof typeof publicApi>, never>
>;

export type BroadcastReturnsHash = Expect<
    Equal<ReturnType<publicApi.RpcPoolManager["broadcastTransaction"]>, Promise<string>>
>;

type ExecuteOnEach = publicApi.RpcPoolManager["executeOnEach"];

export type ExecuteOnEachReturnsEndpointResults = Expect<
    Equal<ReturnType<ExecuteOnEach>, Promise<readonly RpcEndpointResult<unknown>[]>>
>;

export type ExecuteOnEachAcceptsEachOptions = Expect<
    Equal<Parameters<ExecuteOnEach>[2], RpcEachExecutionOptions | undefined>
>;

export type FulfilledResultHasTypedValue = Expect<
    Equal<Extract<RpcEndpointResult<number>, { status: "fulfilled" }>["value"], number>
>;

export type RejectedResultHasUnknownReason = Expect<
    Equal<unknown, Extract<RpcEndpointResult<number>, { status: "rejected" }>["reason"]>
>;
