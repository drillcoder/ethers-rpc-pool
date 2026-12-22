import { OperationTimeoutError } from "../errors/errors.js";
import type { RuntimeDependencies, TimerHandle } from "./runtime.js";

export interface OperationDeadline {
    readonly chainId: number;
    readonly deadlineMs: number;
    readonly timeoutMs: number;
}

export class OperationCancellation {
    public readonly signal: AbortSignal;
    readonly #controller = new AbortController();
    readonly #deadline: OperationDeadline | undefined;
    readonly #runtime: RuntimeDependencies;
    readonly #sourcesByPriority: readonly AbortSignal[];
    readonly #timer: TimerHandle | null;

    public constructor(
        runtime: RuntimeDependencies,
        sourcesByPriority: readonly AbortSignal[],
        deadline?: OperationDeadline,
    ) {
        this.#runtime = runtime;
        this.#deadline = deadline;
        this.signal = this.#controller.signal;
        this.#sourcesByPriority = sourcesByPriority;
        for (const source of sourcesByPriority) {
            source.addEventListener("abort", this.#abortWithHighestPriorityReason, { once: true });
        }
        this.#timer = deadline === undefined ? null : runtime.setTimeout(() => {
            this.#abortWithTimeout(deadline);
        }, Math.max(0, deadline.deadlineMs - runtime.monotonicNow()));
    }

    public throwIfAbortedOrExpired(): void {
        if (this.#deadline !== undefined && this.#runtime.monotonicNow() >= this.#deadline.deadlineMs) {
            this.#abortWithTimeout(this.#deadline);
        }
        this.signal.throwIfAborted();
    }

    public async race<Result>(operation: Promise<Result>): Promise<Result> {
        const { signal } = this;
        let abort!: () => void;
        const aborted = new Promise<never>((_resolve, reject) => {
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Preserve signal.reason.
            abort = (): void => { reject(signal.reason); };
        });
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) {
            abort();
        }
        try {
            return await Promise.race([aborted, operation]);
        } finally {
            signal.removeEventListener("abort", abort);
        }
    }

    public dispose(): void {
        if (this.#timer !== null) {
            this.#runtime.clearTimeout(this.#timer);
        }
        for (const source of this.#sourcesByPriority) {
            source.removeEventListener("abort", this.#abortWithHighestPriorityReason);
        }
    }

    #abortWithTimeout(deadline: OperationDeadline): void {
        this.#controller.abort(new OperationTimeoutError(deadline.chainId, deadline.timeoutMs));
    }

    readonly #abortWithHighestPriorityReason = (): void => {
        const abortedSource = this.#sourcesByPriority.find(({ aborted }) => aborted);
        this.#controller.abort(abortedSource?.reason);
    };
}
