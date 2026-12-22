import { randomUUID } from "node:crypto";
import { getRedisClient } from "./redis.service.js";
import { getSocketRedisAdapterStatus } from "./socketRedisAdapter.service.js";

const CHANNEL = "engaze:direct-command";
const ACQUIRE = `
    local leader = redis.call('get', KEYS[1])
    if leader then return {leader, redis.call('pttl', KEYS[1])} end
    redis.call('psetex', KEYS[1], ARGV[2], ARGV[1])
    return {ARGV[1], tonumber(ARGV[2])}
`;
const RENEW = `
    if redis.call('get', KEYS[1]) ~= ARGV[1] then return 0 end
    return redis.call('pexpire', KEYS[1], ARGV[2])
`;
const TTL = 15000;
const UNAVAILABLE = { success: false, code: "CALL_UNAVAILABLE", message: "Calling unavailable. Please retry." };

// A renewable Redis lease serializes call ownership across API replicas. Timers
// and the mini-date lobby stay with the coordinator. Never fall back to a
// second local owner when Redis or the adapter is unavailable.
export function createDirectCallRouter(io, {
    dispatch, reset, reconcile, redis = getRedisClient, ready = () => getSocketRedisAdapterStatus().ready,
}) {
    const id = randomUUID();
    const prefix = process.env.SOCKET_IO_REDIS_ADAPTER_KEY?.trim() || "engaze:socket.io";
    const lease = prefix + ":direct-coordinator:v1";
    let lastCheck = Date.now();
    let validUntil = 0;
    let timer;
    let closed = false;
    const lose = () => {
        clearInterval(timer);
        timer = null;
        if (validUntil) {
            validUntil = 0;
            reset();
        }
    };
    const current = () => !closed && ready() && Date.now() < validUntil;
    async function renew() {
        const start = Date.now();
        try {
            if (!current() || !await redis().eval(RENEW, 1, lease, id, TTL) || !current()) return lose();
            validUntil = start + TTL;
            if (start - lastCheck >= TTL) {
                lastCheck = start;
                await reconcile();
            }
        } catch {
            lose();
        }
    }
    async function owner() {
        const client = redis();
        if (closed || !ready() || client?.status !== "ready") throw new Error("Cluster unavailable");
        if (current()) return id;
        if (validUntil) lose();
        const start = Date.now();
        const [leader, left] = await client.eval(ACQUIRE, 1, lease, id, TTL);
        if (leader === id && !timer) {
            if (closed || left <= 0 || start + left <= Date.now()) throw new Error("Lease expired");
            validUntil = start + left;
            timer = setInterval(renew, TTL / 3);
            timer.unref();
        }
        return leader;
    }

    io.on(CHANNEL, async (packet, reply) => {
        if (packet.owner !== id) return reply(null);
        try {
            if (!current()) return reply(UNAVAILABLE);
            reply(await dispatch(packet, current));
        } catch {
            reply(UNAVAILABLE);
        }
    });
    io.engine.once("close", () => {
        closed = true;
        lose();
    });

    return async (command) => {
        try {
            const target = await owner();
            if (target === id && current()) return await dispatch(command, current);
            const replies = await io.serverSideEmitWithAck(CHANNEL, { ...command, owner: target });
            return replies.find(Boolean) || UNAVAILABLE;
        } catch {
            return UNAVAILABLE;
        }
    };
}
