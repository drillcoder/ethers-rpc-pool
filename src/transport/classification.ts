import type { RpcErrorCategory } from "../observability/types.js";
import { RpcRequestTimeoutError } from "./request-timeout-error.js";
import { RpcTransportResponseError } from "./response-error.js";

type RpcErrorAction = "cooldown" | "exclude" | "none";

export interface RpcErrorClassification {
    readonly action: RpcErrorAction;
    readonly category: RpcErrorCategory;
    readonly httpStatus: number | null;
    readonly retryAfterMs?: number;
}

const actionByCategory: Readonly<Record<RpcErrorCategory, RpcErrorAction>> = {
    authorization: "exclude",
    "contract-execution": "none",
    "endpoint-data": "cooldown",
    "http-5xx": "cooldown",
    "invalid-params": "none",
    network: "cooldown",
    "quota-limit": "cooldown",
    "rate-limit": "cooldown",
    timeout: "cooldown",
    unknown: "none",
    "unsupported-method": "none",
};

const authorizationPattern = /\b(?:access denied|authentication required|forbidden|invalid api key|unauthorized)\b/iu;
const contractExecutionPattern = /\b(?:execution reverted|revert)\b/iu;
const authorizationCodes = new Set([401, 403]);

export const jsonRpcLimitSignatures = Object.freeze({
    quotaLimitCodes: Object.freeze([402]),
    quotaLimitPattern:
        /\b(?:(?:compute units?|credits?|quota) exhausted|monthly capacity limit exceeded|quota exceeded)\b/iu,
    rateLimitCodes: Object.freeze([-32_005, 429]),
    rateLimitPattern: /\b(?:rate limit(?:ed| exceeded| reached)?|too many requests)\b/iu,
});

export function parseRetryAfter(value: string | undefined, nowMs: number): number | null {
    if (value === undefined) {
        return null;
    }

    const normalized = value.trim();
    if (/^[+-]?\d+(?:\.\d+)?$/u.test(normalized)) {
        const seconds = Number(normalized);
        const milliseconds = seconds * 1_000;

        return seconds >= 0 && Number.isFinite(milliseconds) ? milliseconds : null;
    }

    const timestamp = Date.parse(normalized);
    return Number.isNaN(timestamp) ? null : Math.max(0, timestamp - nowMs);
}

function categorizeJsonRpcError(error: NonNullable<RpcTransportResponseError["jsonRpcError"]>): RpcErrorCategory {
    const message = error.message ?? "";

    switch (error.code) {
        case -32_602:
            return "invalid-params";
        case -32_601:
            return "unsupported-method";
        case 3:
            return "contract-execution";
        default:
            break;
    }

    if (authorizationCodes.has(error.code)) {
        return "authorization";
    }
    if (jsonRpcLimitSignatures.quotaLimitCodes.includes(error.code)) {
        return "quota-limit";
    }
    if (jsonRpcLimitSignatures.rateLimitCodes.includes(error.code)) {
        return "rate-limit";
    }
    if (contractExecutionPattern.test(message)) {
        return "contract-execution";
    }
    if (authorizationPattern.test(message)) {
        return "authorization";
    }
    if (jsonRpcLimitSignatures.quotaLimitPattern.test(message)) {
        return "quota-limit";
    }
    return jsonRpcLimitSignatures.rateLimitPattern.test(message) ? "rate-limit" : "unknown";
}

function categorizeResponse(error: RpcTransportResponseError): RpcErrorCategory {
    switch (error.status) {
        case 401:
        case 403:
            return "authorization";
        case 402:
            return "quota-limit";
        case 429:
            return "rate-limit";
        default:
            break;
    }

    const jsonRpcCategory = error.jsonRpcError === undefined ? "unknown" : categorizeJsonRpcError(error.jsonRpcError);
    if (jsonRpcCategory !== "unknown") {
        return jsonRpcCategory;
    }
    if (Math.trunc(error.status / 100) === 5) {
        return "http-5xx";
    }
    return error.invalidResponse ? "endpoint-data" : "unknown";
}

export function classifyRpcTransportError(error: unknown, nowMs = Date.now()): RpcErrorClassification {
    if (!(error instanceof RpcTransportResponseError)) {
        const category = error instanceof RpcRequestTimeoutError ? "timeout" : "network";
        return Object.freeze({ action: actionByCategory[category], category, httpStatus: null });
    }

    const category = categorizeResponse(error);
    const action = actionByCategory[category];
    const retryAfterMs = action === "cooldown" ? parseRetryAfter(error.headers["retry-after"], nowMs) : null;
    return Object.freeze({
        action,
        category,
        httpStatus: error.status,
        ...(retryAfterMs === null ? {} : { retryAfterMs }),
    });
}
