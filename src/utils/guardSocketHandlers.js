/**
 * Contains failures in event handlers registered on this socket from now on.
 * Socket.IO ignores the promise an async handler returns, so an uncaught
 * database or Redis error would otherwise terminate the Node process.
 */
export function guardSocketHandlers(socket) {
    const on = socket.on.bind(socket);
    socket.on = (event, handler) => on(event, async (...args) => {
        try {
            await handler(...args);
        } catch (error) {
            console.error(`Socket handler "${event}" failed:`, error);
            const ack = args.at(-1);
            if (event !== "disconnect" && typeof ack === "function") {
                ack({ success: false, message: "Something went wrong. Please try again." });
            }
        }
    });
}
