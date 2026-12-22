import type { RuntimeDependencies } from "./runtime.js";
import type { EndpointState } from "./state.js";

const maximumJitterRatio = 0.2;

interface CooldownPolicy {
    readonly baseDelayMs: number;
    readonly maxDelayMs: number;
    readonly streak: keyof EndpointState["failureStreaks"] | null;
}

const policies = {
    "endpoint-data": { baseDelayMs: 5_000, maxDelayMs: 5_000, streak: null },
    long: { baseDelayMs: 30_000, maxDelayMs: 300_000, streak: "long" },
    short: { baseDelayMs: 5_000, maxDelayMs: 60_000, streak: "short" },
} as const satisfies Readonly<Record<string, CooldownPolicy>>;

export function applyCooldown(
    endpoint: EndpointState,
    policyName: keyof typeof policies,
    nowMs: number,
    runtime: Pick<RuntimeDependencies, "random">,
    retryAfterMs = 0,
): number {
    if (endpoint.status === "excluded") {
        return endpoint.cooldownUntil ?? nowMs;
    }

    const { baseDelayMs, maxDelayMs, streak } = policies[policyName];
    const failureCount = streak === null ? 1 : endpoint.failureStreaks[streak] + 1;
    if (streak !== null) {
        endpoint.failureStreaks[streak] = failureCount;
    }

    const policyDelayMs = Math.min(baseDelayMs * 2 ** (failureCount - 1), maxDelayMs);
    const delayMs = Math.max(policyDelayMs, retryAfterMs) * (1 + maximumJitterRatio * runtime.random());

    endpoint.cooldownUntil = Math.max(endpoint.cooldownUntil ?? 0, nowMs + delayMs);
    endpoint.status = "cooling-down";
    endpoint.version += 1;
    return endpoint.cooldownUntil;
}

export function extendCooldown(
    endpoint: EndpointState,
    nowMs: number,
    runtime: Pick<RuntimeDependencies, "random">,
    retryAfterMs: number,
): number | null {
    if (endpoint.status !== "cooling-down") {
        return null;
    }

    const cooldownUntil = nowMs + retryAfterMs * (1 + maximumJitterRatio * runtime.random());
    if (cooldownUntil <= (endpoint.cooldownUntil ?? Number.NEGATIVE_INFINITY)) {
        return null;
    }

    endpoint.cooldownUntil = cooldownUntil;
    return cooldownUntil;
}

export function excludeEndpoint(endpoint: EndpointState, reason: NonNullable<EndpointState["excludedReason"]>): void {
    if (endpoint.status === "excluded") {
        return;
    }

    endpoint.cooldownUntil = null;
    endpoint.excludedReason = reason;
    endpoint.status = "excluded";
    endpoint.version += 1;
}
