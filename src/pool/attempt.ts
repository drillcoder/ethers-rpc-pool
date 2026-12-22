import type { OperationCancellation } from "./cancellation.js";
import type { ManagedEndpoint } from "./endpoint.js";
import { handleAttemptFailure } from "./failure.js";
import type { FailureDecision } from "./failure.js";
import { EndpointReservationUnavailableError } from "./reservation-unavailable-error.js";
import { isEndpointReservationCurrent, notifyNetworkStateChanged, runEndpointReservation } from "./state.js";
import type { EndpointReservation, EndpointSelectionMode, NetworkState } from "./state.js";
import type { RpcCallback } from "./types.js";

export type AttemptOutcome<Result> =
    | { readonly status: "fulfilled"; readonly value: Result }
    | FailureDecision & { readonly status: "rejected"; readonly reason: unknown };

export function assertReservationCurrent(reservation: EndpointReservation): void {
    if (!isEndpointReservationCurrent(reservation)) {
        throw new EndpointReservationUnavailableError();
    }
}

export async function runAttempt<Result>(
    network: NetworkState<ManagedEndpoint>,
    reservation: EndpointReservation<ManagedEndpoint>,
    cancellation: OperationCancellation,
    mode: EndpointSelectionMode,
    callback: RpcCallback<Result>,
): Promise<AttemptOutcome<Result>> {
    const { endpoint } = reservation;
    const { signal } = cancellation;
    let callbackStarted = false;
    const verifyAndCall = async (): Promise<Result> => {
        await endpoint.verifier.verify();
        signal.throwIfAborted();
        callbackStarted = true;
        return await callback(endpoint.provider);
    };
    const beforeRequest = (): void => {
        cancellation.throwIfAbortedOrExpired();
        assertReservationCurrent(reservation);
    };
    try {
        const value = await runEndpointReservation(network, reservation, async () =>
            await endpoint.provider.runInContext(
                async () => await cancellation.race(verifyAndCall()),
                { beforeRequest, signal },
            ));
        if (reservation.requiresProbe && endpoint.status === "available") {
            endpoint.emit({ type: "recovery" });
        }
        return { status: "fulfilled", value };
    } catch (error: unknown) {
        if (signal.aborted) {
            return { category: "unknown", reason: signal.reason, retry: false, status: "rejected" };
        }
        const decision = handleAttemptFailure(reservation, error, callbackStarted, mode);
        notifyNetworkStateChanged(network);
        return { ...decision, reason: error, status: "rejected" };
    }
}
