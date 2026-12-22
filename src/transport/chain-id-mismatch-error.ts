export class RpcChainIdMismatchError extends Error {
    public override readonly name = "RpcChainIdMismatchError";
    public readonly excludedReason = "chain-id-mismatch" as const;

    public constructor(public readonly expectedChainId: number, public readonly actualChainId: number) {
        super(
            `RPC endpoint uses chain ID ${String(actualChainId)} instead of expected `
            + `chain ID ${String(expectedChainId)}`,
        );
    }
}
