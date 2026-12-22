import { setTimeout as delay } from "node:timers/promises";

// Only use for idempotent writes. Keep the retry budget short for interactive requests.
export async function retryWrite(write, waits = [100, 350]) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await write();
        } catch (error) {
            if (attempt >= waits.length) throw error;
            await delay(waits[attempt]);
        }
    }
}
