/* Web Worker: runs the aggregation off the main thread. */
import { computeAll } from './stats.js';

self.onmessage = (event) => {
    const { id, payload } = event.data ?? {};
    try {
        const result = computeAll(payload);
        self.postMessage({ id, result });
    } catch (error) {
        self.postMessage({ id, error: String(error?.stack ?? error) });
    }
};
