import { afterEach, describe, expect, it, vi } from "vitest";

import { OperationTimeoutError, RpcPoolManager } from "../../src/index.js";
import type { RpcPoolLoggerEvent } from "../../src/index.js";
import { createRpcTestServer, enqueueRpcResult, rpcRequestId } from "./rpc-server.js";
import type { RpcServerResponse, RpcTestServer } from "./rpc-server.js";

describe("executeOnEach HTTP transport", () => {
    const servers: RpcTestServer[] = [];
    const pools: RpcPoolManager[] = [];

    afterEach(async () => {
        await Promise.all(pools.splice(0).map((pool) => pool.close()));
        await Promise.all(servers.splice(0).map((server) => server.close()));
    });

    async function setup() {
        const [first, second, third] = await Promise.all([
            createRpcTestServer(), createRpcTestServer(), createRpcTestServer(),
        ]);
        const events: RpcPoolLoggerEvent[] = [];
        for (const server of [first, second, third]) {
            servers.push(server);
            enqueueRpcResult(server, "0x1");
        }
        const pool = new RpcPoolManager({
            networks: [{ chainId: 1, rpcUrls: [first.url, second.url, third.url] }],
            requestTimeoutMs: 5_000,
            operationTimeoutMs: 2_000,
            logger: (event) => { events.push(event); },
        });
        pools.push(pool);
        const eventsOf = (type: RpcPoolLoggerEvent["type"]) => events.filter((event) => event.type === type);
        return { eventsOf, first, pool, second, third };
    }

    it("sends parallel reads and returns each block height", async () => {
        const { eventsOf, first, pool, second, third } = await setup();
        let release!: () => void;
        const allArrived = new Promise<void>((resolve) => { release = resolve; });
        let arrived = 0;
        for (const [server, height] of [[first, "0x64"], [second, "0x69"], [third, "0x67"]] as const) {
            server.enqueue(async (request, response) => {
                arrived += 1;
                if (arrived === 3) release();
                await allArrived;
                response.json({ id: rpcRequestId(request), jsonrpc: "2.0", result: height });
            });
        }
        const results = await pool.executeOnEach(1, async (provider) => await provider.getBlockNumber());

        expect(results).toEqual([100, 105, 103].map((value, index) => ({
            endpointNumber: index + 1, hostname: "127.0.0.1", status: "fulfilled", value,
        })));
        expect(pool.getSnapshot()).toMatchObject({
            errorsByCategory: {},
            requestsByMethod: { eth_blockNumber: 3, eth_chainId: 3 },
            totalActiveGroups: 0,
        });
        expect(eventsOf("request")).toHaveLength(6);
        expect(eventsOf("response")).toHaveLength(6);
    });

    it("aborts the hanging HTTP request at the deadline and keeps the endpoint available", async () => {
        const { first, pool, second, third } = await setup();
        enqueueRpcResult(first, "0x64");
        enqueueRpcResult(second, "0x69");
        let hanging: RpcServerResponse | undefined;
        third.enqueue((_request, response) => {
            hanging = response;
            response.hang();
        });
        const results = await pool.executeOnEach(
            1,
            async (provider) => await provider.getBlockNumber(),
            { timeoutMs: 300 },
        );

        expect(results).toMatchObject([
            { status: "fulfilled", value: 100 },
            { status: "fulfilled", value: 105 },
            { status: "rejected", reason: { timeoutMs: 300 } },
        ]);
        expect(results[2]?.status === "rejected" && results[2].reason).toBeInstanceOf(OperationTimeoutError);
        await hanging?.closed;
        expect(hanging).toBeDefined();
        const snapshot = pool.getSnapshot();
        expect(snapshot.totalActiveGroups).toBe(0);
        expect(snapshot.networks[0]?.endpoints.map(({ status }) => status))
            .toEqual(["available", "available", "available"]);
    });

    it("excludes an endpoint after a late authorization failure without changing other results", async () => {
        const { eventsOf, first, pool, second, third } = await setup();
        enqueueRpcResult(first, "0x64");
        enqueueRpcResult(second, "0x69");
        third.enqueue(async (request, response) => {
            await vi.waitFor(() => { expect(eventsOf("response")).toHaveLength(5); });
            response.json({ id: rpcRequestId(request) }, { status: 401 });
        });
        const results = await pool.executeOnEach(1, async (provider) => await provider.getBlockNumber());

        expect(results).toMatchObject([
            { status: "fulfilled", value: 100 },
            { status: "fulfilled", value: 105 },
            { status: "rejected" },
        ]);
        const snapshot = pool.getSnapshot();
        expect(snapshot.networks[0]?.endpoints.map(({ excludedReason }) => excludedReason))
            .toEqual([null, null, "authorization"]);
        expect(snapshot.errorsByCategory).toEqual({ authorization: 1 });
        expect(snapshot.totalRequests).toBe(6);
        expect(eventsOf("error")).toMatchObject([{ endpointNumber: 3, httpStatus: 401, method: "eth_blockNumber" }]);
    });
});
