import type { JsonRpcProvider } from "ethers";
import { Transaction } from "ethers";

import { RpcEndpointDataError } from "../errors/errors.js";
import type { RpcBroadcastFailure } from "../errors/errors.js";
import { getRpcErrorResponse, getRpcFailure } from "../transport/provider.js";

const sendMethod = "eth_sendRawTransaction";

export function getSignedTransactionHash(signedTx: string, chainId: number): string {
    const transaction = Transaction.from(signedTx);
    if (transaction.signature === null || transaction.hash === null) {
        throw new TypeError("signedTx must contain a signed transaction");
    }
    if (transaction.chainId !== BigInt(chainId)) {
        throw new TypeError("signedTx chain ID must match the requested network");
    }
    return transaction.hash;
}

function isAlreadyKnown(error: unknown): boolean {
    const response = getRpcErrorResponse(error);
    return response?.method === sendMethod
        && response.error.message?.trim().toLowerCase() === "already known"
        && getRpcFailure(error)?.category === "unknown";
}

export async function sendSignedTransaction(provider: JsonRpcProvider, signedTx: string, hash: string): Promise<void> {
    let response: unknown;
    try {
        response = await provider.send(sendMethod, [signedTx]);
    } catch (error: unknown) {
        if (isAlreadyKnown(error)) {
            return;
        }
        throw error;
    }
    if (typeof response !== "string" || response.toLowerCase() !== hash.toLowerCase()) {
        throw new RpcEndpointDataError("RPC endpoint returned an invalid transaction hash");
    }
}

export function getBroadcastOutcome(sent: boolean, error: unknown): RpcBroadcastFailure["outcome"] {
    if (!sent) {
        return "not-sent";
    }
    return getRpcErrorResponse(error) === undefined ? "unknown" : "rejected";
}
