export class RpcRequestTimeoutError extends Error {
    public override readonly name = "RpcRequestTimeoutError";

    public constructor(public readonly timeoutMs: number) {
        super(`RPC request timed out after ${String(timeoutMs)} ms`);
    }
}
