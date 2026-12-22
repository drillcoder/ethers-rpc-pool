import { describe, expect, it, vi } from "vitest";

import { RpcEndpointDataError } from "../../src/errors/errors.js";
import { RpcChainIdMismatchError } from "../../src/transport/chain-id-mismatch-error.js";
import { EndpointChainIdVerifier } from "../../src/transport/chain-id.js";
import { classifyRpcTransportError } from "../../src/transport/classification.js";
import { EndpointJsonRpcProvider } from "../../src/transport/provider.js";
import type { HttpRequest } from "../../src/transport/provider.js";

const rpcUrl = "https://rpc.example/";

function createProvider(request: HttpRequest): EndpointJsonRpcProvider {
    return new EndpointJsonRpcProvider(rpcUrl, 1, { request, requestTimeoutMs: 1_000 });
}

function responseForRequest(init: RequestInit, chainId = "0x1"): Response {
    const payload = JSON.parse(init.body as string) as { id: number; method: string };
    const result = payload.method === "eth_chainId" ? chainId : "0x2a";
    return Response.json({ id: payload.id, jsonrpc: "2.0", result });
}

describe("EndpointChainIdVerifier", () => {
    it("checks before use and caches a successful chain ID match", async () => {
        const methods: string[] = [];
        const request = vi.fn<HttpRequest>((_input, init) => {
            const payload = JSON.parse(init.body as string) as { method: string };
            methods.push(payload.method);
            return Promise.resolve(responseForRequest(init));
        });
        const provider = createProvider(request);
        const verifier = new EndpointChainIdVerifier(provider, 1);

        await expect(verifier.verify()).resolves.toBeUndefined();
        await expect(provider.getBlockNumber()).resolves.toBe(42);
        await expect(verifier.verify()).resolves.toBeUndefined();
        await expect(provider.getBlockNumber()).resolves.toBe(42);

        expect(methods).toEqual(["eth_chainId", "eth_blockNumber", "eth_blockNumber"]);
        provider.destroy();
    });

    it("keeps concurrent first checks independent", async () => {
        const requests: { id: number; resolve: (response: Response) => void }[] = [];
        const request = vi.fn<HttpRequest>(
            (_input, init) =>
                new Promise((resolve) => {
                    const payload = JSON.parse(init.body as string) as { id: number; method: string };
                    requests.push({ id: payload.id, resolve });
                    expect(payload.method).toBe("eth_chainId");
                }),
        );
        const provider = createProvider(request);
        const verifier = new EndpointChainIdVerifier(provider, 1);

        const first = verifier.verify();
        const second = verifier.verify();
        await vi.waitFor(() => {
            expect(request).toHaveBeenCalledTimes(2);
        });
        for (const pending of requests) {
            pending.resolve(Response.json({ id: pending.id, jsonrpc: "2.0", result: "0x1" }));
        }

        await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
        expect(request).toHaveBeenCalledTimes(2);
        provider.destroy();
    });

    it("permanently excludes a mismatched endpoint without another request", async () => {
        const request = vi.fn<HttpRequest>((_input, init) => Promise.resolve(responseForRequest(init, "0x2")));
        const provider = createProvider(request);
        const verifier = new EndpointChainIdVerifier(provider, 1);
        const mismatch = new RpcChainIdMismatchError(1, 2);

        await expect(verifier.verify()).rejects.toEqual(mismatch);
        await expect(verifier.verify()).rejects.toEqual(mismatch);

        expect(mismatch.excludedReason).toBe("chain-id-mismatch");
        expect(request).toHaveBeenCalledOnce();
        provider.destroy();
    });

    it("does not cache a temporary check failure and exposes it to normal classification", async () => {
        const failure = new TypeError("connection reset");
        const request = vi
            .fn<HttpRequest>()
            .mockRejectedValueOnce(failure)
            .mockImplementationOnce((_input, init) => Promise.resolve(responseForRequest(init)));
        const provider = createProvider(request);
        const verifier = new EndpointChainIdVerifier(provider, 1);

        await expect(verifier.verify()).rejects.toBe(failure);
        expect(classifyRpcTransportError(failure)).toMatchObject({
            action: "cooldown",
            category: "network",
        });
        await expect(verifier.verify()).resolves.toBeUndefined();

        expect(request).toHaveBeenCalledTimes(2);
        provider.destroy();
    });

    it.each([null, 1, "1", "0x", "0x0", "0x20000000000000"])(
        "rejects invalid eth_chainId value %s without caching it",
        async (chainId) => {
            const request = vi.fn<HttpRequest>((_input, init) =>
                Promise.resolve(responseForRequest(init, chainId as string)),
            );
            const provider = createProvider(request);
            const verifier = new EndpointChainIdVerifier(provider, 1);

            await expect(verifier.verify()).rejects.toBeInstanceOf(RpcEndpointDataError);
            provider.destroy();
        },
    );
});
