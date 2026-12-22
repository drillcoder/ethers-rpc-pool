import type { JsonRpcError, JsonRpcResult } from "ethers";

export type JsonRpcReply = JsonRpcResult | JsonRpcError;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isJsonRpcReply(body: unknown, expectedId: number | string): body is JsonRpcReply {
    if (!isRecord(body) || body.jsonrpc !== "2.0" || body.id !== expectedId) {
        return false;
    }
    const hasError = Object.hasOwn(body, "error");
    if (Object.hasOwn(body, "result") === hasError) {
        return false;
    }
    return !hasError
        || (isRecord(body.error) && Number.isInteger(body.error.code) && typeof body.error.message === "string");
}
