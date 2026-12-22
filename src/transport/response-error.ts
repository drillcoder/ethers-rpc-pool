import type { JsonRpcError } from "ethers";

export class RpcTransportResponseError extends Error {
    public override readonly name = "RpcTransportResponseError";

    public constructor(
        public readonly status: number,
        public readonly headers: Readonly<Record<string, string>>,
        public readonly jsonRpcError: Readonly<JsonRpcError["error"]> | undefined,
        options?: ErrorOptions,
        public readonly invalidResponse = false,
    ) {
        super("RPC transport received an error response", options);
    }
}
