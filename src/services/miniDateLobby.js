const WAIT_MS = 90_000;
const GRANT_MS = 45_000;

// A lobby is scoped to the same Socket.IO process that owns direct call sessions.
export function createMiniDateLobby() {
    const entries = new Map();
    const remove = (id, entry) => {
        if (entries.get(id) !== entry) return;
        clearTimeout(entry.timer);
        entries.delete(id);
    };
    const arm = (id, entry, time) => {
        clearTimeout(entry.timer);
        entry.expiresAt = Date.now() + time;
        entry.timer = setTimeout(() => remove(id, entry), time);
        entry.timer.unref();
    };
    const get = (id) => {
        const entry = entries.get(id);
        if (entry && entry.expiresAt <= Date.now()) {
            remove(id, entry);
            return null;
        }
        return entry;
    };

    return {
        join(id, socket, partnerId) {
            let entry = get(id);
            if (!entry) {
                entry = { waiting: socket };
                entries.set(id, entry);
                arm(id, entry, WAIT_MS);
                return { waiting: true, expiresAt: entry.expiresAt };
            }
            if (entry.caller?.id === socket.id) return { waiting: false, expiresAt: entry.expiresAt };
            if (entry.waiting.id === socket.id) return { waiting: true, expiresAt: entry.expiresAt };
            if (entry.waiting.userId !== partnerId || entry.caller) return null;
            entry.caller = socket;
            arm(id, entry, GRANT_MS);
            return { waiting: false, expiresAt: entry.expiresAt };
        },
        grant(id, socket, partnerId) {
            const entry = get(id);
            return entry?.caller?.id === socket.id && entry.waiting.userId === partnerId && entry.waiting.connected
                ? entry.waiting.id
                : null;
        },
        consume(id) {
            const entry = get(id);
            if (entry) remove(id, entry);
        },
        leave(socket, id) {
            const candidates = id ? [[id, entries.get(id)]] : entries;
            for (const [key, entry] of candidates) {
                if (entry && (entry.waiting.id === socket.id || entry.caller?.id === socket.id)) remove(key, entry);
            }
        },
    };
}
