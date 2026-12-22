import type { Subscriber } from "ethers";

export function wrapSubscriber(subscriber: Subscriber, run: (operation: () => void) => void): Subscriber {
    const wrapper: Subscriber = {
        pause: (dropWhilePaused) => { run(() => { subscriber.pause(dropWhilePaused); }); },
        resume: () => { run(() => { subscriber.resume(); }); },
        start: () => { run(() => { subscriber.start(); }); },
        stop: () => { run(() => { subscriber.stop(); }); },
    };
    if (subscriber.pollingInterval !== undefined) {
        Object.defineProperty(wrapper, "pollingInterval", {
            configurable: true,
            enumerable: true,
            get: () => subscriber.pollingInterval,
            set: (value: number) => { subscriber.pollingInterval = value; },
        });
    }
    return wrapper;
}
