import { RpcEndpointDataError } from "../errors/errors.js";
import type { RpcErrorCategory } from "../observability/types.js";
import { RpcChainIdMismatchError } from "../transport/chain-id-mismatch-error.js";
import type { RpcErrorClassification } from "../transport/classification.js";
import { getRpcFailure } from "../transport/provider.js";
import { applyCooldown, excludeEndpoint, extendCooldown } from "./cooldown.js";
import type { ManagedEndpoint } from "./endpoint.js";
import { EndpointReservationUnavailableError } from "./reservation-unavailable-error.js";
import type { EndpointReservation, EndpointSelectionMode } from "./state.js";

export interface FailureDecision {
    readonly category: RpcErrorCategory;
    readonly retry: boolean;
}

function emitCooldown(endpoint: ManagedEndpoint, category: RpcErrorCategory, cooldownUntil: number): void {
    const { runtime } = endpoint;
    endpoint.emit({
        category,
        cooldownUntil: runtime.epochNow() + cooldownUntil - runtime.monotonicNow(),
        type: "cooldown",
    });
}

function coolAfterTransportFailure(
    { endpoint, version }: EndpointReservation<ManagedEndpoint>,
    { category, retryAfterMs }: RpcErrorClassification,
): void {
    const { runtime } = endpoint;
    const nowMs = runtime.monotonicNow();
    let cooldownUntil: number | null;
    if (version === endpoint.version) {
        const policy = category === "rate-limit" || category === "quota-limit" ? "long" : "short";
        cooldownUntil = applyCooldown(endpoint, policy, nowMs, runtime, retryAfterMs);
    } else {
        cooldownUntil = retryAfterMs === undefined ? null : extendCooldown(endpoint, nowMs, runtime, retryAfterMs);
    }
    if (cooldownUntil !== null) {
        emitCooldown(endpoint, category, cooldownUntil);
    }
}

export function handleAttemptFailure(
    reservation: EndpointReservation<ManagedEndpoint>,
    error: unknown,
    callbackStarted: boolean,
    mode: EndpointSelectionMode,
): FailureDecision {
    const { endpoint, version } = reservation;
    if (error instanceof EndpointReservationUnavailableError) {
        return { category: "unknown", retry: mode === "retry" };
    }
    if (error instanceof RpcEndpointDataError) {
        endpoint.recordError("endpoint-data");
        if (version === endpoint.version) {
            const nowMs = endpoint.runtime.monotonicNow();
            emitCooldown(
                endpoint,
                "endpoint-data",
                applyCooldown(endpoint, "endpoint-data", nowMs, endpoint.runtime),
            );
        }
        return { category: "endpoint-data", retry: mode === "retry" };
    }
    if (error instanceof RpcChainIdMismatchError) {
        excludeEndpoint(endpoint, "chain-id-mismatch");
        return { category: "endpoint-data", retry: true };
    }
    const failure = getRpcFailure(error);
    if (failure === undefined || failure.action === "none") {
        return { category: failure?.category ?? "unknown", retry: false };
    }
    if (failure.action === "exclude") {
        excludeEndpoint(endpoint, "authorization");
    } else {
        coolAfterTransportFailure(reservation, failure);
    }
    return { category: failure.category, retry: mode === "retry" || !callbackStarted };
}
