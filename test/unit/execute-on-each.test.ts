import { afterEach, describe, expect, it, vi } from "vitest";

import {
    NoUsableRpcEndpointError,
    OperationTimeoutError,
    RpcEndpointDataError,
    RpcPoolClosedError,
    RpcPoolManager,
    UnknownNetworkError,
} from "../../src/index.js";
import type { RpcEndpointResult, RpcEndpointSnapshot, RpcPoolLoggerEvent } from "../../src/index.js";

interface RpcPayload {
    readonly id: number;
    readonly method: string;
}

type RpcHandler = (payload: RpcPayload, signal: AbortSignal) => Promise<Response>;

const firstUrl = "https://rpc1.example/";
const secondUrl = "https://rpc2.example/";
const thirdUrl = "https://rpc3.example/";

function result(payload: RpcPayload, value: unknown): Response {
    return Response.json({ id: payload.id, jsonrpc: "2.0", result: value });
}

function answer(value: unknown, delayMs = 0): RpcHandler {
    return async (payload) => {
        if (delayMs > 0) await new Promise((resolve) => { setTimeout(resolve, delayMs); });
        return result(payload, value);
    };
}

function status(code: number): RpcHandler {
    return (payload) => Promise.resolve(Response.json({ id: payload.id }, { status: code }));
}

const hang: RpcHandler = (_payload, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => { reject(signal.reason as Error); }, { once: true });
});

function stubRpc(handlers: Readonly<Record<string, RpcHandler>>, chainIds: Readonly<Record<string, string>> = {}) {
    const request = vi.fn((url: string, init: RequestInit) => {
        const payload = JSON.parse(init.body as string) as RpcPayload;
        if (payload.method === "eth_chainId") return Promise.resolve(result(payload, chainIds[url] ?? "0x1"));
        const handler = handlers[url];
        if (handler === undefined) throw new Error(`Unexpected request to ${url}`);
        return handler(payload, init.signal ?? new AbortController().signal);
    });
    vi.stubGlobal("fetch", request);
    return {
        request,
        callsOf: (url: string, method = "eth_blockNumber") => request.mock.calls.filter(([calledUrl, init]) =>
            calledUrl === url && (JSON.parse(init.body as string) as RpcPayload).method === method).length,
    };
}

function createPool(rpcUrls = [firstUrl, secondUrl, thirdUrl], logger?: (event: RpcPoolLoggerEvent) => void) {
    return new RpcPoolManager({
        networks: [{ chainId: 1, rpcUrls }],
        operationTimeoutMs: 2_000,
        requestTimeoutMs: 10_000,
        ...(logger === undefined ? {} : { logger }),
    });
}

function endpoints(pool: RpcPoolManager): readonly RpcEndpointSnapshot[] {
    return pool.getSnapshot().networks[0]?.endpoints ?? [];
}

function statuses(pool: RpcPoolManager): readonly string[] {
    return endpoints(pool).map((endpoint) => endpoint.status);
}

function valuesOf<Value>(results: readonly RpcEndpointResult<Value>[]): unknown[] {
    return results.map((entry) => entry.status === "fulfilled" ? entry.value : entry.reason);
}

function readBlock(pool: RpcPoolManager, options = {}) {
    return pool.executeOnEach(1, async (provider) => await provider.getBlockNumber(), options);
}

async function coolDownAll(pool: RpcPoolManager): Promise<void> {
    await pool.executeOnEach(1, () => Promise.reject(new RpcEndpointDataError()));
}

function useDeterministicTime(): void {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
}

function expectIdle(pool: RpcPoolManager): void {
    expect(pool.getSnapshot().totalActiveGroups).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe("executeOnEach arguments and results", () => {
    it("runs the callback on every ready endpoint by default and orders results by endpoint number", async () => {
        useDeterministicTime();
        stubRpc({ [firstUrl]: answer("0x64", 30), [secondUrl]: answer("0x69", 10), [thirdUrl]: answer("0x67", 20) });
        const pool = createPool();
        const operation = readBlock(pool);
        await vi.advanceTimersByTimeAsync(30);
        const results = await operation;

        expect(results).toEqual([
            { endpointNumber: 1, hostname: "rpc1.example", status: "fulfilled", value: 100 },
            { endpointNumber: 2, hostname: "rpc2.example", status: "fulfilled", value: 105 },
            { endpointNumber: 3, hostname: "rpc3.example", status: "fulfilled", value: 103 },
        ]);
        expect(Object.isFrozen(results)).toBe(true);
        expect(results.every((entry) => Object.isFrozen(entry))).toBe(true);
        expectIdle(pool);
    });

    it("orders results by endpoint number when selection starts from another endpoint", async () => {
        useDeterministicTime();
        stubRpc({ [firstUrl]: answer("0x1", 30), [secondUrl]: answer("0x2", 10), [thirdUrl]: answer("0x3", 20) });
        const pool = createPool();
        const measurement = readBlock(pool);
        await vi.advanceTimersByTimeAsync(30);
        await measurement;
        const launched: string[] = [];
        const results = await pool.executeOnEach(1, (provider) => {
            launched.push(provider._getConnection().url);
            return Promise.resolve();
        });

        expect(launched).toEqual([secondUrl, thirdUrl, firstUrl]);
        expect(results.map(({ endpointNumber }) => endpointNumber)).toEqual([1, 2, 3]);
    });

    it.each([[1, 1], [2, 2], [10, 3]])("launches with maxCount %s on %s endpoints", async (maxCount, expected) => {
        stubRpc({});
        const callback = vi.fn(() => Promise.resolve("done"));
        const results = await createPool().executeOnEach(1, callback, { maxCount });

        expect(callback).toHaveBeenCalledTimes(expected);
        expect(new Set(results.map(({ endpointNumber }) => endpointNumber)).size).toBe(expected);
    });

    it("rejects invalid arguments without reservation or HTTP", async () => {
        const { request } = stubRpc({});
        const pool = createPool();
        const callback = vi.fn(() => Promise.resolve());

        for (const invalid of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
            await expect(pool.executeOnEach(1, callback, { maxCount: invalid })).rejects.toBeInstanceOf(RangeError);
            await expect(pool.executeOnEach(1, callback, { timeoutMs: invalid })).rejects.toBeInstanceOf(RangeError);
        }
        await expect(pool.executeOnEach(10, callback)).rejects.toBeInstanceOf(UnknownNetworkError);
        expect(callback).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
        expect(pool.getSnapshot().totalActiveGroups).toBe(0);
    });

    it("returns only rejected results with the original errors when every branch fails", async () => {
        stubRpc({});
        const pool = createPool();
        const errors = [new Error("first"), new Error("second"), new Error("third")];
        const pending = [...errors];
        const results = await pool.executeOnEach(1, () => Promise.reject(pending.shift() ?? new Error("extra")));

        expect(results.every((entry) => entry.status === "rejected")).toBe(true);
        expect(results.every((entry) => Object.isFrozen(entry))).toBe(true);
        valuesOf(results).forEach((reason, index) => { expect(reason).toBe(errors[index]); });
        expect(statuses(pool)).toEqual(["available", "available", "available"]);
    });

    it("exposes only the hostname of a URL with secrets", async () => {
        stubRpc({});
        const pool = createPool(["https://user:password@rpc.example:8443/secret?apiKey=token"]);
        const results = await pool.executeOnEach(1, () => Promise.resolve(null));

        expect(results).toEqual([{ endpointNumber: 1, hostname: "rpc.example", status: "fulfilled", value: null }]);
    });
});

describe("executeOnEach selection and endpoint health", () => {
    it("gives a much faster endpoint a single branch", async () => {
        useDeterministicTime();
        const { callsOf } = stubRpc({
            [firstUrl]: answer("0x1", 1), [secondUrl]: answer("0x2", 500), [thirdUrl]: answer("0x3", 500),
        });
        const pool = createPool();
        for (let round = 1; round <= 2; round += 1) {
            const operation = readBlock(pool);
            await vi.advanceTimersByTimeAsync(500);
            await operation;
            expect([firstUrl, secondUrl, thirdUrl].map((url) => callsOf(url))).toEqual([round, round, round]);
        }
    });

    it("skips a cooling endpoint without waiting and recovers it by a probe after cooldown", async () => {
        useDeterministicTime();
        let healthy = false;
        stubRpc({
            [firstUrl]: async (payload, signal) => await (healthy ? answer("0x1") : status(503))(payload, signal),
            [secondUrl]: answer("0x2"),
            [thirdUrl]: answer("0x3"),
        });
        const events: RpcPoolLoggerEvent[] = [];
        const pool = createPool(undefined, (event) => { events.push(event); });
        await readBlock(pool);
        expect(statuses(pool)).toEqual(["cooling-down", "available", "available"]);

        const partial = await readBlock(pool);
        expect(partial.map(({ endpointNumber }) => endpointNumber)).toEqual([2, 3]);

        healthy = true;
        await vi.advanceTimersByTimeAsync(60_000);
        const observed: string[] = [];
        await pool.executeOnEach(1, async (provider) => {
            observed.push(endpoints(pool)[0]?.status ?? "missing");
            return await provider.getBlockNumber();
        });
        expect(observed).toContain("probe");
        expect(statuses(pool)).toEqual(["available", "available", "available"]);
        expect(events.filter(({ type }) => type === "recovery")).toMatchObject([{ endpointNumber: 1 }]);
        expectIdle(pool);
    });

    it("excludes a wrong-chain endpoint without callback or replacement", async () => {
        stubRpc({}, { [firstUrl]: "0xa" });
        const pool = createPool();
        const callback = vi.fn(() => Promise.resolve("ok"));
        const results = await pool.executeOnEach(1, callback, { maxCount: 2 });

        expect(callback).toHaveBeenCalledTimes(1);
        expect(results).toMatchObject([
            { endpointNumber: 1, status: "rejected", reason: { name: "RpcChainIdMismatchError" } },
            { endpointNumber: 2, status: "fulfilled", value: "ok" },
        ]);
        expect(endpoints(pool).map(({ excludedReason }) => excludedReason))
            .toEqual(["chain-id-mismatch", null, null]);
    });

    it.each([
        [503, "cooling-down", null],
        [401, "excluded", "authorization"],
    ] as const)("applies HTTP %s to its endpoint without repeating the callback", async (code, expected, excluded) => {
        const { callsOf } = stubRpc({
            [firstUrl]: status(code), [secondUrl]: answer("0x2"), [thirdUrl]: answer("0x3"),
        });
        const pool = createPool();
        const failures: unknown[] = [];
        const callback = vi.fn();
        const results = await pool.executeOnEach(1, async (provider) => {
            callback();
            try {
                return await provider.getBlockNumber();
            } catch (error) {
                failures.push(error);
                throw error;
            }
        });

        expect(callback).toHaveBeenCalledTimes(3);
        expect(callsOf(firstUrl)).toBe(1);
        expect(failures).toHaveLength(1);
        expect(valuesOf(results)[0]).toBe(failures[0]);
        expect(valuesOf(results).slice(1)).toEqual([2, 3]);
        expect(statuses(pool)).toEqual([expected, "available", "available"]);
        expect(endpoints(pool)[0]?.excludedReason).toBe(excluded);
    });

    it.each([
        ["RpcEndpointDataError", new RpcEndpointDataError("stale"), "cooling-down"],
        ["a domain error", new Error("domain"), "available"],
    ] as const)("records %s as the result of its endpoint", async (_name, failure, expected) => {
        useDeterministicTime();
        stubRpc({});
        const pool = createPool();
        const results = await pool.executeOnEach(1, async (provider) =>
            await (provider._getConnection().url === firstUrl ? Promise.reject(failure) : Promise.resolve("ok")));

        expect(valuesOf(results)[0]).toBe(failure);
        expect(valuesOf(results).slice(1)).toEqual(["ok", "ok"]);
        expect(statuses(pool)).toEqual([expected, "available", "available"]);
        expect(endpoints(pool)[0]?.cooldownUntil).toBe(expected === "available" ? null : Date.now() + 5_000);
    });

    it("waits for cooldown inside the budget and then launches", async () => {
        useDeterministicTime();
        stubRpc({});
        const pool = createPool();
        await coolDownAll(pool);
        const callback = vi.fn(() => Promise.resolve("ready"));
        const operation = pool.executeOnEach(1, callback, { timeoutMs: 6_000 });
        await vi.advanceTimersByTimeAsync(4_999);
        expect(callback).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);

        expect(valuesOf(await operation)).toEqual(["ready", "ready", "ready"]);
        expectIdle(pool);
    });

    it("rejects with OperationTimeoutError when the budget expires before the first branch", async () => {
        useDeterministicTime();
        stubRpc({});
        const pool = createPool();
        await coolDownAll(pool);
        const callback = vi.fn(() => Promise.resolve());
        const rejection = expect(pool.executeOnEach(1, callback, { timeoutMs: 100 }))
            .rejects.toMatchObject({ name: "OperationTimeoutError", timeoutMs: 100 });
        await vi.advanceTimersByTimeAsync(100);
        await rejection;

        expect(callback).not.toHaveBeenCalled();
        expectIdle(pool);
    });

    it("rejects immediately when every endpoint is excluded", async () => {
        useDeterministicTime();
        stubRpc({}, { [firstUrl]: "0xa" });
        const pool = createPool([firstUrl]);
        await readBlock(pool);

        await vi.advanceTimersByTimeAsync(0);
        await expect(readBlock(pool)).rejects.toBeInstanceOf(NoUsableRpcEndpointError);
        expectIdle(pool);
    });
});

describe("executeOnEach deadline, cancellation and closing", () => {
    it("returns a partial result at the deadline without cooling the silent endpoint", async () => {
        useDeterministicTime();
        stubRpc({ [firstUrl]: answer("0x1", 40), [secondUrl]: answer("0x2", 90), [thirdUrl]: hang });
        const pool = createPool();
        const settled = vi.fn();
        const operation = readBlock(pool);
        void operation.then(settled);
        await vi.advanceTimersByTimeAsync(1_999);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        const results = await operation;

        expect(valuesOf(results).slice(0, 2)).toEqual([1, 2]);
        expect(results[2]).toMatchObject({ endpointNumber: 3, status: "rejected", reason: { timeoutMs: 2_000 } });
        expect(valuesOf(results)[2]).toBeInstanceOf(OperationTimeoutError);
        expect(statuses(pool)).toEqual(["available", "available", "available"]);
        expectIdle(pool);
    });

    it("does not treat the deadline as a request timeout when clock drift shortens the remaining budget", async () => {
        useDeterministicTime();
        stubRpc({ [firstUrl]: hang });
        const pool = createPool([firstUrl]);
        const now = performance.now.bind(performance);
        const operation = pool.executeOnEach(1, async (provider) => {
            vi.spyOn(performance, "now").mockImplementation(() => now() + 1);
            return await provider.getBlockNumber();
        });
        await vi.advanceTimersByTimeAsync(2_000);

        expect(valuesOf(await operation)).toEqual([new OperationTimeoutError(1, 2_000)]);
        expect(statuses(pool)).toEqual(["available"]);
        expectIdle(pool);
    });

    it("sends nothing when the budget is spent before the deadline timer fires", async () => {
        useDeterministicTime();
        const { callsOf } = stubRpc({ [firstUrl]: hang, [secondUrl]: hang });
        const pool = createPool([firstUrl, secondUrl]);
        const now = performance.now.bind(performance);
        const operation = pool.executeOnEach(1, async (provider) => {
            vi.spyOn(performance, "now").mockImplementation(() => now() + 2_000);
            return await provider.getBlockNumber();
        });
        await vi.advanceTimersByTimeAsync(0);
        const sent = [firstUrl, secondUrl].map((url) => callsOf(url));
        await vi.advanceTimersByTimeAsync(2_000);

        expect(sent).toEqual([0, 0]);
        expect(valuesOf(await operation)).toEqual([
            new OperationTimeoutError(1, 2_000),
            new OperationTimeoutError(1, 2_000),
        ]);
        expect(statuses(pool)).toEqual(["available", "available"]);
        expectIdle(pool);
    });

    it("returns as soon as the last branch settles before the deadline", async () => {
        useDeterministicTime();
        stubRpc({ [firstUrl]: answer("0x1", 40), [secondUrl]: answer("0x2", 90), [thirdUrl]: status(503) });
        const pool = createPool();
        const settled = vi.fn();
        void readBlock(pool).then(settled);
        await vi.advanceTimersByTimeAsync(89);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);

        expect(settled).toHaveBeenCalledTimes(1);
        expectIdle(pool);
    });

    it("does no work for a pre-aborted signal or a closed pool", async () => {
        const { request } = stubRpc({});
        const pool = createPool();
        const callback = vi.fn(() => Promise.resolve());
        const reason = new Error("already cancelled");
        await expect(pool.executeOnEach(1, callback, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
        await pool.close();
        await expect(pool.executeOnEach(1, callback)).rejects.toBeInstanceOf(RpcPoolClosedError);

        expect(callback).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
        expect(pool.getSnapshot().totalActiveGroups).toBe(0);
    });

    it.each(["signal", "close"] as const)("rejects the whole call when cancelled by %s", async (kind) => {
        useDeterministicTime();
        const { request } = stubRpc({ [firstUrl]: answer("0x1"), [secondUrl]: hang, [thirdUrl]: hang });
        const pool = createPool();
        const controller = new AbortController();
        const reason = new Error("cancelled");
        const operation = readBlock(pool, { signal: controller.signal });
        const rejection = kind === "signal"
            ? expect(operation).rejects.toBe(reason)
            : expect(operation).rejects.toBeInstanceOf(RpcPoolClosedError);
        await vi.advanceTimersByTimeAsync(0);
        expect(pool.getSnapshot().totalActiveGroups).toBe(2);
        if (kind === "signal") controller.abort(reason);
        else await pool.close();
        await rejection;
        await vi.advanceTimersByTimeAsync(0);

        const pendingSignals = request.mock.calls
            .filter(([url, init]) => url !== firstUrl && (init.body as string).includes("eth_blockNumber"))
            .map(([, init]) => init.signal?.aborted);
        expect(pendingSignals).toEqual([true, true]);
        expect(statuses(pool)).toEqual(["available", "available", "available"]);
        expectIdle(pool);
    });

    it("releases reservations when cancelled synchronously after the call", async () => {
        useDeterministicTime();
        stubRpc({ [firstUrl]: hang, [secondUrl]: hang, [thirdUrl]: hang });
        const pool = createPool();
        const controller = new AbortController();
        const reason = new Error("immediate");
        const rejection = expect(readBlock(pool, { signal: controller.signal })).rejects.toBe(reason);
        controller.abort(reason);
        await rejection;
        await vi.advanceTimersByTimeAsync(0);

        expect(statuses(pool)).toEqual(["available", "available", "available"]);
        expectIdle(pool);
    });

    it.each([
        ["deadline", "resolve"],
        ["deadline", "reject"],
        ["signal", "resolve"],
        ["signal", "reject"],
    ] as const)("ignores a late callback after %s and %s", async (kind, settlement) => {
        useDeterministicTime();
        stubRpc({});
        const pool = createPool([firstUrl]);
        const controller = new AbortController();
        const reason = new Error("cancelled");
        let settle: () => void = () => undefined;
        const operation = pool.executeOnEach(1, () => new Promise<string>((resolve, reject) => {
            settle = () => {
                if (settlement === "resolve") resolve("late");
                else reject(new RpcEndpointDataError("late"));
            };
        }), { signal: controller.signal }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(kind === "deadline" ? 2_000 : 0);
        if (kind === "signal") controller.abort(reason);
        const outcome = await operation;
        const expected = kind === "signal" ? reason : [{
            endpointNumber: 1,
            hostname: "rpc1.example",
            status: "rejected",
            reason: new OperationTimeoutError(1, 2_000),
        }];
        expect(outcome).toEqual(expected);
        settle();
        await vi.advanceTimersByTimeAsync(0);

        expect(outcome).toEqual(expected);
        expect(statuses(pool)).toEqual(["available"]);
        expectIdle(pool);
    });

    it("shares load with a concurrent read and leaves its request running after cancellation", async () => {
        useDeterministicTime();
        const { request } = stubRpc({ [firstUrl]: answer("0x2a", 50) });
        const pool = createPool([firstUrl]);
        const controller = new AbortController();
        const reason = new Error("stop each");
        const read = pool.executeOnce(1, async (provider) => await provider.getBlockNumber());
        await vi.advanceTimersByTimeAsync(0);
        const rejection = expect(readBlock(pool, { signal: controller.signal })).rejects.toBe(reason);
        await vi.advanceTimersByTimeAsync(0);
        expect(pool.getSnapshot().totalActiveGroups).toBe(2);
        controller.abort(reason);
        await rejection;
        await vi.advanceTimersByTimeAsync(0);
        expect(pool.getSnapshot().totalActiveGroups).toBe(1);

        const blockSignals = request.mock.calls
            .filter(([, init]) => (init.body as string).includes("eth_blockNumber"))
            .map(([, init]) => init.signal?.aborted);
        expect(blockSignals[0]).toBe(false);
        await vi.advanceTimersByTimeAsync(50);
        await expect(read).resolves.toBe(42);
        expectIdle(pool);
    });
});
