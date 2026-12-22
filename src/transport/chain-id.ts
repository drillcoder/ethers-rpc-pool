import { RpcEndpointDataError } from "../errors/errors.js";
import { RpcChainIdMismatchError } from "./chain-id-mismatch-error.js";
import type { EndpointJsonRpcProvider } from "./provider.js";

function parseChainId(value: unknown): number {
    if (typeof value !== "string" || !/^0x[0-9a-f]+$/iu.test(value)) {
        throw new RpcEndpointDataError("RPC endpoint returned an invalid eth_chainId");
    }

    const chainId = BigInt(value);
    if (chainId <= 0n || chainId > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new RpcEndpointDataError("RPC endpoint returned an invalid eth_chainId");
    }

    return Number(chainId);
}

export class EndpointChainIdVerifier {
    readonly #expectedChainId: number;
    readonly #provider: EndpointJsonRpcProvider;
    #mismatch: RpcChainIdMismatchError | undefined;
    #verified = false;

    public constructor(provider: EndpointJsonRpcProvider, expectedChainId: number) {
        this.#provider = provider;
        this.#expectedChainId = expectedChainId;
    }

    public async verify(): Promise<void> {
        if (this.#mismatch !== undefined) {
            throw this.#mismatch;
        }

        if (this.#verified) {
            return;
        }

        const actualChainId = parseChainId(await this.#provider.send("eth_chainId", []));
        if (actualChainId !== this.#expectedChainId) {
            this.#mismatch = new RpcChainIdMismatchError(this.#expectedChainId, actualChainId);
            throw this.#mismatch;
        }

        this.#verified = true;
    }
}
