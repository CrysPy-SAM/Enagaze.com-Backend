import { createDirectCallRouter } from "../services/directCallRouter.js";
import { isSocketRedisAdapterEnabled } from "../config/redis.js";
import { retryWrite } from "../utils/retry.js";
import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import crypto from "crypto";
import { User, evaluateAccountStatus } from "../models/user.model.js";
import { Conversation } from "../models/conversation.model.js";
import { Message } from "../models/message.model.js";
import { Match } from "../models/match.model.js";
import { Block } from "../models/block.model.js";
import { registerRandomCallHandlers, terminateUserRandomCallsAndQueues } from "./randomCallManager.js";
import { authTokenDigest, getJwtSecret, isAuthTokenRevoked } from "../config/jwt.js";
import { corsOptions } from "../config/cors.js";
import { toMessageDto, toPublicProfile } from "../serializers/profile.serializer.js";
import { checkUserEligibility } from "../services/eligibility.service.js";
import { broadcastChatMessage, sendChatMessage } from "../services/chatSend.service.js";
import { calculateUserUnreadCount } from "../services/chatUnread.service.js";
import { claimMiniDate, getJoinableMiniDate, MiniDateError } from "../services/miniDate.service.js";
import { createMiniDateLobby } from "../services/miniDateLobby.js";
import {
    recordCallInitiated,
    recordCallAccepted,
    recordCallEnded,
    getUnseenMissedCallsCount,
} from "./call.controller.js";
import {
    userConnected,
    userDisconnected,
    isUserOnline,
    canViewerSeeLastSeen,
    canViewerSeeOnline,
    getPresenceForViewer,
} from "../services/presence.service.js";
import { safeLean } from "../utils/queryHelper.js";
import { guardSocketHandlers } from "../utils/guardSocketHandlers.js";
import { deleteMessageContentForEveryone } from "../services/messageEvidence.service.js";
import {
    isPlainObject,
    isValidObjectId,
    sanitizeString,
    checkSocketRateLimit,
    isValidDirectCallSignal,
    clearSocketRateLimits,
} from "../utils/socketValidator.js";
import {
    sendIncomingCallPush,
    sendCallCancelledPush,
    sendChatMessagePush,
} from "../services/fcm.service.js";

let ioInstance = null;
let routeDirect = null;

async function closeCoordinatedCall(userId, partnerId, reason) {
    const result = await routeDirect({ event: "terminate", userId: String(userId),
        partnerId: partnerId && String(partnerId), reason });
    if (!result.success) throw new Error("Call coordinator unavailable");
}

// In-memory active direct 1-on-1 call sessions
const DIRECT_CALL_RING_MS = 35000;
const MINI_DATE_DURATION_MS = 5 * 60_000;
const MINI_DATE_SETUP_MS = 30_000;
const activeDirectCalls = new Map(); // callId -> { callId, callerId, calleeId, status, callerSocketId, calleeSocketId, conversationId, createdAt, timeoutHandle }
const userToDirectCall = new Map();  // userId -> callId

async function persistCall(write) {
    try {
        return await retryWrite(async () => {
            const result = await write();
            if (!result) throw new Error("Call history write unavailable");
            return result;
        });
    } catch (error) {
        console.error("Call history retry budget exhausted", error.message);
        return null;
    }
}

const pendingDirectCallFinalizers = new Set();

function finishDirectCall(io, call, {
    reason, endedByUserId = null, event = "call:ended", eventReason = reason,
    recipients = [call.callerId, call.calleeId].filter((id) => id !== endedByUserId),
    pushReason = reason,
}) {
    if (activeDirectCalls.get(call.callId) !== call) return Promise.resolve();
    clearTimeout(call.timeoutHandle);
    clearTimeout(call.miniDate?.timer);
    activeDirectCalls.delete(call.callId);
    for (const userId of [call.callerId, call.calleeId]) {
        if (userToDirectCall.get(userId) === call.callId) userToDirectCall.delete(userId);
    }
    const room = `direct-call:${call.callId}`;
    io.in(room).socketsLeave(room);

    const finalizer = (async () => {
        for (const userId of recipients) {
            io.to(`user:${userId}`).emit(event, { callId: call.callId, reason: eventReason });
            if (!call.miniDate) {
                sendCallCancelledPush({ calleeId: userId, callId: call.callId, reason: pushReason, expiresAt: call.expiresAt })
                    .catch((err) => console.error("[FCM] Call termination push error:", err));
            }
        }
        if (!call.miniDate && !recipients.includes(call.calleeId) && call.status === "ringing") {
            dismissCalleeRinging(io, call, pushReason);
        }
        await call.acceptanceWrite;
        if (await call.initiationWrite) {
            await persistCall(() => recordCallEnded({ callId: call.callId, endReason: reason, endedByUserId, io }));
        }
    })().catch((err) => console.error("Direct call finalization failed:", err));
    pendingDirectCallFinalizers.add(finalizer);
    finalizer.then(() => pendingDirectCallFinalizers.delete(finalizer));
    return finalizer;
}

function dismissCalleeRinging(io, call, reason, ownerSocketId) {
    let recipients = io.to(`user:${call.calleeId}`);
    if (ownerSocketId) recipients = recipients.except(ownerSocketId);
    recipients.emit("call:ringing-ended", { callId: call.callId, reason });
    sendCallCancelledPush({ calleeId: call.calleeId, callId: call.callId, reason, expiresAt: call.expiresAt })
        .catch((err) => console.error("[FCM] Call dismissal push error:", err));
}

export async function drainDirectCalls(io, timeoutMs) {
    for (const call of activeDirectCalls.values()) {
        finishDirectCall(io, call, { reason: "server_restart" });
    }
    if (!pendingDirectCallFinalizers.size) return true;

    let timer;
    try {
        return await Promise.race([
            Promise.allSettled([...pendingDirectCallFinalizers]).then(() => true),
            new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

export const _resetInMemoryDirectCalls = () => {
    for (const call of activeDirectCalls.values()) {
        if (call.timeoutHandle) clearTimeout(call.timeoutHandle);
        clearTimeout(call.miniDate?.timer);
    }
    activeDirectCalls.clear();
    userToDirectCall.clear();
};

/**
 * Cleanly terminates any active direct 1-on-1 call for a specific user
 * (e.g. upon ban, suspension, or manual termination).
 *
 * @param {string|mongoose.Types.ObjectId} userId
 * @param {string} [reason="moderation_action"]
 * @returns {object|null} Terminated call object
 */
export const terminateUserActiveDirectCalls = (userId, reason = "moderation_action") => {
    if (routeDirect) return closeCoordinatedCall(userId, null, reason);
    return endLocalUserCall(userId, reason);
};

function endLocalUserCall(userId, reason) {
    if (!userId) return null;
    const userIdStr = userId.toString();
    const callId = userToDirectCall.get(userIdStr);
    if (!callId) return null;

    const call = activeDirectCalls.get(callId);
    if (!call) {
        userToDirectCall.delete(userIdStr);
        return null;
    }

    finishDirectCall(ioInstance, call, { reason, event: "direct_call:ended", endedByUserId: userIdStr });
    return call;
}

// A relationship change must close only the call shared by its two participants.
export function terminateDirectCallBetweenUsers(userId, partnerId) {
    if (!ioInstance || !userId || !partnerId) return;
    if (routeDirect) return closeCoordinatedCall(userId, partnerId);
    return endLocalPair(userId, partnerId);
}

function endLocalPair(userId, partnerId) {
    const actor = userId.toString();
    const partner = partnerId.toString();
    const call = activeDirectCalls.get(userToDirectCall.get(actor));
    if (!call || !(
        (call.callerId === actor && call.calleeId === partner) ||
        (call.calleeId === actor && call.callerId === partner)
    )) return;

    const reason = call.status === "ringing" ? "cancelled" : "ended_by_partner";
    finishDirectCall(ioInstance, call, { reason });
}

/**
 * Revokes all active sessions, calls, queues, and connected sockets for a moderated user.
 *
 * @param {string|mongoose.Types.ObjectId} userId
 * @param {string} [status="banned"]
 * @param {string} [reason="Policy violation"]
 */
export const revokeUserSessions = async (userId, status = "banned", reason = "Policy violation") => {
    if (!userId) return;
    const userIdStr = userId.toString();

    // 1. Terminate random matchmaking calls & remove from queues
    try {
        await terminateUserRandomCallsAndQueues(userIdStr, ioInstance);
    } catch (err) {
        console.warn("Failed to terminate random calls during session revocation:", err?.message);
    }

    // 2. Terminate any active direct 1-on-1 call
    try {
        await terminateUserActiveDirectCalls(userIdStr, "moderation_action");
    } catch (err) {
        console.warn("Failed to terminate direct call during session revocation:", err?.message);
    }

    // 3. Forcefully disconnect all active sockets for this user
    if (ioInstance) {
        try {
            const sockets = await ioInstance.in(`user:${userIdStr}`).fetchSockets();
            for (const sock of sockets) {
                sock.emit("account:moderated", {
                    status,
                    reason,
                });
                sock.disconnect(true);
            }
        } catch (err) {
            console.warn("Error disconnecting sockets during revocation:", err?.message);
        }
    }

    // 4. Mark offline in presence service
    try {
        await userDisconnected(userIdStr, null);
        if (ioInstance) {
            await broadcastPresenceUpdate(ioInstance, userIdStr, false);
        }
    } catch (err) {
        console.warn("Error updating presence during revocation:", err?.message);
    }
};


export const broadcastPresenceUpdate = async (io, userId, isOnline, lastSeenAt = null) => {
    if (!io || !userId) return;
    if (mongoose.connection?.readyState !== 1) return;
    try {
        const user = await User.findById(userId).select("privacySettings lastSeenAt");
        if (!user) return;

        const effectiveLastSeen = lastSeenAt || user.lastSeenAt || null;

        const matches = await Match.find({ users: userId, status: "active" })
            .populate({ path: "users", select: "privacySettings lastSeenAt" });

        for (const match of matches) {
            const partner = match.users.find((u) => u && u._id.toString() !== userId.toString());
            if (partner) {
                const partnerId = partner._id.toString();
                const canSeeOnline = isOnline && canViewerSeeOnline(user, partner, true);
                const canSeeLastSeen = canViewerSeeLastSeen(user, partner, true);

                io.to(`user:${partnerId}`).emit("presence:update", {
                    userId: userId.toString(),
                    isOnline: Boolean(canSeeOnline),
                    lastSeenAt: canSeeLastSeen ? effectiveLastSeen : null,
                });
            }
        }
    } catch (err) {
        console.error("broadcastPresenceUpdate error:", err);
    }
};

export const getIO = () => ioInstance;

export const connectToSocket = (server, { isDraining = () => false, miniDateDurationMs = MINI_DATE_DURATION_MS } = {}) => {
    const io = new Server(server, {
        cors: corsOptions,
    });
    let miniDateLobby = createMiniDateLobby();

    // Handshake middleware for JWT authentication
    io.use(async (socket, next) => {
        let token = socket.handshake.auth?.token;
        if (!token && socket.handshake.headers?.authorization) {
            const parts = socket.handshake.headers.authorization.split(" ");
            if (parts.length === 2 && parts[0] === "Bearer") {
                token = parts[1];
            }
        }

        if (!token) {
            return next(new Error("Authentication error: Token required"));
        }

        try {
            const decoded = jwt.verify(token, getJwtSecret());
            if (!decoded?.id || !Number.isSafeInteger(decoded.exp) || !Number.isSafeInteger(decoded.exp * 1000)) {
                return next(new Error("Authentication error: Invalid token payload"));
            }

            const testingWithFixture = process.env.NODE_ENV === "test" && User.findById !== mongoose.Model.findById;
            if (mongoose.connection.readyState !== 1 && !testingWithFixture) {
                return next(new Error("Authentication error: Account verification unavailable"));
            }

            const accountQuery = User.findById(decoded.id);
            const user = typeof accountQuery?.select === "function"
                ? await accountQuery.select("status suspensionExpiresAt suspensionReason bannedAt banReason +revokedAuthTokens")
                : await accountQuery;
            if (!user) return next(new Error("Authentication error: Account not found"));
            const digest = authTokenDigest(token);
            if (isAuthTokenRevoked(user, digest)) return next(new Error("Authentication error: Session ended"));

            const accountStatus = evaluateAccountStatus(user);
            if (!accountStatus.allowed) {
                return next(new Error(`Authentication error: Account ${accountStatus.status}`));
            }

            socket.data.authExpiresAt = decoded.exp * 1000;
            socket.data.authDigest = digest;
            if (socket.data.authExpiresAt <= Date.now()) {
                return next(new Error("Authentication error: Invalid or expired token"));
            }
            socket.userId = decoded.id.toString();
            socket.username = decoded.username || null;
            next();
        } catch (err) {
            if (err.message && err.message.startsWith("Authentication error:")) {
                return next(err);
            }
            return next(new Error("Authentication error: Invalid or expired token"));
        }
    });

    ioInstance = io;

    io.on("connection", (socket) => {
        guardSocketHandlers(socket);
        const socketSessionIsCurrent = () => socket.connected && Date.now() < socket.data.authExpiresAt;
        let presenceRegistration;
        let expiryTimer;
        const expireSession = () => {
            if (!socket.connected) return;
            const remaining = socket.data.authExpiresAt - Date.now();
            if (remaining > 0) {
                expiryTimer = setTimeout(expireSession, Math.min(remaining, 0x7fffffff));
                expiryTimer.unref();
                return;
            }
            socket.disconnect(true);
        };
        socket.use((_packet, next) => {
            if (Date.now() >= socket.data.authExpiresAt) {
                clearTimeout(expiryTimer);
                expireSession();
                return;
            }
            next();
        });

        // ==========================================
        // 1. RANDOM 1-TO-1 VIDEO MATCHMAKING EVENTS
        // ==========================================
        registerRandomCallHandlers(io, socket);

        // ==========================================
        // Event: Query presence of a specific user or match partner
        socket.on("presence:get", async (data, ack) => {
            if (!socket.userId) {
                if (typeof ack === "function") ack({ success: false, message: "Authentication required" });
                return;
            }
            // Limits are per account so that reconnecting does not reset them
            if (!(await checkSocketRateLimit(`user:${socket.userId}:presence:get`, 30, 10000))) {
                if (typeof ack === "function") ack({ success: false, message: "Too many requests. Please wait a moment." });
                return;
            }
            const { targetUserId } = data || {};
            if (!targetUserId || !mongoose.Types.ObjectId.isValid(targetUserId)) {
                if (typeof ack === "function") ack({ success: false, message: "Valid targetUserId required" });
                return;
            }

            try {
                const [targetUser, viewerUser, isBlocked] = await Promise.all([
                    User.findById(targetUserId).select("privacySettings lastSeenAt"),
                    User.findById(socket.userId).select("privacySettings"),
                    Block.isBlockedBidirectional(socket.userId, targetUserId),
                ]);

                if (!targetUser) {
                    if (typeof ack === "function") ack({ success: false, message: "User not found" });
                    return;
                }

                // Look the same as an offline user, so a block is not revealed
                if (isBlocked) {
                    if (typeof ack === "function") {
                        ack({ success: true, userId: targetUserId, isOnline: false, lastSeenAt: null });
                    }
                    return;
                }

                const isMatch = await Match.exists({
                    users: { $all: [socket.userId, targetUserId] },
                    status: "active",
                });

                const presence = await getPresenceForViewer(targetUser, viewerUser, Boolean(isMatch));
                if (typeof ack === "function") {
                    ack({ success: true, userId: targetUserId, ...presence });
                }
            } catch (e) {
                console.error("presence:get error:", e);
                if (typeof ack === "function") ack({ success: false, message: "Failed to get presence" });
            }
        });

        // 2. MATCH-BASED PRIVATE CHAT EVENTS
        // ==========================================

        // Event: Join a private match conversation room
        socket.on("chat:join", async (data, ack) => {
            if (!socket.userId) {
                const err = { message: "Authentication required to join private chat" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            if (!isPlainObject(data)) {
                const err = { message: "Invalid payload format: plain object expected" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            if (!(await checkSocketRateLimit(`${socket.id}:chat:join`, 10, 2000))) {
                const err = { message: "Join room rate limit exceeded. Please wait a moment." };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            const { conversationId } = data;

            if (!isValidObjectId(conversationId)) {
                const err = { message: "Invalid conversation ID" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            try {
                // Authoritative eligibility check
                const callerUser = await User.findById(socket.userId).select("name dob gender bio photos interests isProfileComplete");
                const eligibility = checkUserEligibility(callerUser);
                if (!eligibility.isEligible) {
                    const err = {
                        code: eligibility.code,
                        message: eligibility.reason || "Complete your profile and confirm age to join chat",
                        missingFields: eligibility.missingFields,
                    };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                const conversation = await Conversation.findById(conversationId);
                if (!conversation) {
                    const err = { message: "Conversation not found" };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                const isParticipant = conversation.participants.some(
                    (p) => (p?._id || p).toString() === socket.userId.toString()
                );

                if (!isParticipant) {
                    const err = { message: "You are not authorized to join this conversation" };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                // Verify neither participant has blocked the other
                const otherParticipantId = conversation.participants.find(
                    (p) => p.toString() !== socket.userId.toString()
                );
                if (otherParticipantId) {
                    const isBlocked = await Block.isBlockedBidirectional(socket.userId, otherParticipantId);
                    if (isBlocked) {
                        const err = { code: "BLOCKED_USER", message: "You cannot access this conversation" };
                        socket.emit("chat:error", err);
                        if (typeof ack === "function") ack({ success: false, ...err });
                        return;
                    }
                }

                // Verify match status if conversation is linked to a match
                if (process.env.NODE_ENV !== "test" || mongoose.connection.readyState !== 0) {
                    const match = conversation.match ? await Match.findById(conversation.match).select("status") : null;
                    if (match && match.status === "unmatched") {
                        const err = { code: "MATCH_UNMATCHED", message: "This match has been unmatched" };
                        socket.emit("chat:error", err);
                        if (typeof ack === "function") ack({ success: false, ...err });
                        return;
                    }
                    if (match?.status !== "active") {
                        const err = { code: "MATCH_NOT_ACTIVE", message: "An active accepted connection is required for private chat" };
                        socket.emit("chat:error", err);
                        if (typeof ack === "function") ack({ success: false, ...err });
                        return;
                    }
                }

                // Authorize socket to join the isolated conversation room
                const roomName = `conversation:${conversationId}`;
                socket.join(roomName);

                socket.emit("chat:joined", { conversationId });
                if (typeof ack === "function") ack({ success: true, conversationId });
            } catch (e) {
                console.error("Socket chat:join error:", e);
                const err = { message: "Failed to join conversation room" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
            }
        });

        // Event: Send a message in a private conversation
        socket.on("chat:send", async (data, ack) => {
            if (!socket.userId) {
                const err = { message: "Authentication required to send messages" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            if (!isPlainObject(data)) {
                const err = { message: "Invalid payload format: plain object expected" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            if (!(await checkSocketRateLimit(`user:${socket.userId}:chat:send`, 10, 2000))) {
                const err = { message: "Message rate limit exceeded. Please slow down." };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            const { conversationId, content, clientTempId } = data;

            if (!isValidObjectId(conversationId)) {
                const err = { message: "Invalid conversation ID" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            const trimmedContent = sanitizeString(content, 1, 2000);
            if (!trimmedContent) {
                const err = { message: "Message content cannot be empty or exceed 2000 characters" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            let sanitizedTempId = undefined;
            if (clientTempId !== undefined && clientTempId !== null) {
                if (typeof clientTempId !== "string" || clientTempId.length > 100) {
                    const err = { message: "Invalid clientTempId format" };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }
                sanitizedTempId = clientTempId.trim() || undefined;
            }

            const fail = (err) => {
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
            };

            try {
                const sendStart = Date.now();
                const callerUser = await safeLean(User.findById(socket.userId).select("name dob gender bio photos interests isProfileComplete status suspensionExpiresAt"));
                if (!evaluateAccountStatus(callerUser).allowed) return fail({ message: "Authenticated user record not found" });

                const persistStart = Date.now();
                const result = await sendChatMessage({
                    conversationId, sender: callerUser, content: trimmedContent, clientTempId: sanitizedTempId,
                    mayWrite: socketSessionIsCurrent,
                });
                if (result.error) {
                    const { error, eligibility } = result;
                    if (eligibility) {
                        return fail({
                            code: eligibility.code,
                            message: eligibility.reason || "Complete your profile and confirm age to send messages",
                            missingFields: eligibility.missingFields,
                        });
                    }
                    const messages = {
                        SESSION_ENDED: "Socket session is no longer authorized",
                        NOT_FOUND: "Conversation not found",
                        NOT_PARTICIPANT: "You are not authorized to send messages in this conversation",
                        BLOCKED_USER: "You cannot message this user",
                        MATCH_UNMATCHED: "This match has been unmatched",
                        MATCH_NOT_ACTIVE: "An active accepted connection is required for private chat",
                    };
                    const coded = error !== "NOT_FOUND" && error !== "NOT_PARTICIPANT";
                    return fail({ message: messages[error], ...(coded ? { code: error } : {}) });
                }

                const { message, duplicate, shouldDispatch, participants, recipientId } = result;
                const totalDurationMs = Date.now() - sendStart;
                if (!duplicate && process.env.NODE_ENV !== "test") {
                    console.log(`[ChatLatency] conv=${conversationId} persistMs=${Date.now() - persistStart} totalMs=${totalDurationMs}`);
                }

                if (shouldDispatch) {
                    broadcastChatMessage(io, conversationId, participants, message);
                    if (recipientId) {
                        calculateUserUnreadCount(recipientId)
                            .then((counts) => {
                                io.to(`user:${recipientId}`).emit("chat:unread-count", {
                                    unreadCount: counts.totalUnreadCount,
                                    unreadConversationsCount: counts.unreadConversationsCount,
                                    conversationsUnread: counts.conversationsUnread,
                                });
                            })
                            .catch(() => {});
                        sendChatMessagePush({
                            recipientId, sender: callerUser, content: message.content,
                            mediaUrl: message.mediaUrl || null, conversationId,
                        }).catch((err) => console.error("[FCM] Chat push error:", err));
                    }
                }

                if (typeof ack === "function") {
                    ack({ success: true, message, ...(duplicate ? { duplicate: true } : { serverLatencyMs: totalDurationMs }) });
                }
            } catch (e) {
                console.error("Socket chat:send error:", e);
                fail({ message: "Failed to persist and send message" });
            }
        });

        // Event: Mark conversation as read in real-time
        socket.on("chat:read", async (data, ack) => {
            if (!socket.userId) {
                const err = { message: "Authentication required" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            if (!isPlainObject(data)) {
                const err = { message: "Invalid payload format: plain object expected" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            if (!(await checkSocketRateLimit(`${socket.id}:chat:read`, 15, 2000))) {
                const err = { message: "Read receipt rate limit exceeded" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            const { conversationId } = data;
            if (!isValidObjectId(conversationId)) {
                const err = { message: "Invalid conversation ID" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            try {
                const conversation = await Conversation.findById(conversationId);
                if (!conversation) {
                    const err = { message: "Conversation not found" };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                const isParticipant = conversation.participants.some(
                    (p) => (p?._id || p).toString() === socket.userId.toString()
                );
                if (!isParticipant) {
                    const err = { message: "You are not authorized to access this conversation" };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                // Verify neither participant has blocked the other
                const otherParticipantId = conversation.participants.find(
                    (p) => p.toString() !== socket.userId.toString()
                );
                if (otherParticipantId) {
                    const isBlocked = await Block.isBlockedBidirectional(socket.userId, otherParticipantId);
                    if (isBlocked) {
                        const err = { code: "BLOCKED_USER", message: "Action not permitted" };
                        socket.emit("chat:error", err);
                        if (typeof ack === "function") ack({ success: false, ...err });
                        return;
                    }
                }

                if (process.env.NODE_ENV !== "test" || mongoose.connection.readyState !== 0) {
                    const match = conversation.match ? await Match.findById(conversation.match).select("status") : null;
                    if (match?.status !== "active") {
                        const code = match?.status === "unmatched" ? "MATCH_UNMATCHED" : "MATCH_NOT_ACTIVE";
                        const err = { code, message: "An active accepted connection is required for private chat" };
                        socket.emit("chat:error", err);
                        if (typeof ack === "function") ack({ success: false, ...err });
                        return;
                    }
                }

                // Security: Updates strictly apply to the authenticated socket user's read state
                // Reader identity cannot be spoofed to alter another participant's read status
                const userObjId = mongoose.Types.ObjectId.isValid(socket.userId)
                    ? new mongoose.Types.ObjectId(socket.userId.toString())
                    : socket.userId;
                const convObjId = mongoose.Types.ObjectId.isValid(conversationId)
                    ? new mongoose.Types.ObjectId(conversationId.toString())
                    : conversationId;

                const allUserIds = [userObjId, socket.userId.toString()];
                const allConvIds = [convObjId, conversationId.toString()];
                const updateRes = await Message.updateMany(
                    {
                        conversation: convObjId,
                        sender: { $ne: userObjId, $nin: allUserIds },
                        readBy: { $ne: userObjId, $nin: allUserIds },
                    },
                    {
                        $addToSet: { readBy: userObjId },
                    }
                );

                const roomName = `conversation:${conversationId}`;
                let broadcast = socket.to(roomName);
                if (Array.isArray(conversation.participants)) {
                    for (const p of conversation.participants) {
                        if (p.toString() !== socket.userId.toString()) {
                            broadcast = broadcast.to(`user:${p.toString()}`);
                        }
                    }
                }
                broadcast.emit("chat:read", {
                    conversationId,
                    readerId: userObjId.toString(),
                });
                // Push real-time authoritative unread count to reader user room
                calculateUserUnreadCount(userObjId)
                    .then((counts) => {
                        io.to(`user:${userObjId.toString()}`).emit("chat:unread-count", {
                            unreadCount: counts.totalUnreadCount,
                            unreadConversationsCount: counts.unreadConversationsCount,
                            conversationsUnread: counts.conversationsUnread,
                        });
                    })
                    .catch(() => {});

                if (typeof ack === "function") {
                    ack({ success: true, conversationId, readerId: userObjId.toString(), modifiedCount: updateRes.modifiedCount });
                }
            } catch (e) {
                console.error("Socket chat:read error:", e);
                const err = { message: "Failed to mark messages as read" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
            }
        });

        // Event: Delete Message (Delete for me OR Delete for everyone)
        socket.on("chat:delete-message", async (data, ack) => {
            if (!socket.userId) {
                const err = { message: "Authentication required" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            if (!isPlainObject(data)) {
                const err = { message: "Invalid payload format: plain object expected" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            if (!(await checkSocketRateLimit(`user:${socket.userId}:chat:delete`, 20, 10000))) {
                const err = { message: "Delete rate limit exceeded. Please wait a moment." };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            const { conversationId, messageId, deleteType } = data;
            if (!isValidObjectId(conversationId) || !isValidObjectId(messageId)) {
                const err = { message: "Invalid conversation or message ID" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            try {
                const userObjId = mongoose.Types.ObjectId.isValid(socket.userId)
                    ? new mongoose.Types.ObjectId(socket.userId.toString())
                    : socket.userId;
                const convObjId = mongoose.Types.ObjectId.isValid(conversationId)
                    ? new mongoose.Types.ObjectId(conversationId.toString())
                    : conversationId;
                const msgObjId = mongoose.Types.ObjectId.isValid(messageId)
                    ? new mongoose.Types.ObjectId(messageId.toString())
                    : messageId;

                const conversation = await Conversation.findById(convObjId);
                if (!conversation) {
                    const err = { message: "Conversation not found" };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                const isParticipant = conversation.participants.some(
                    (p) => (p?._id || p).toString() === userObjId.toString()
                );
                if (!isParticipant) {
                    const err = { message: "You are not authorized to delete messages in this conversation" };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                const message = await Message.findOne({ _id: msgObjId, conversation: convObjId });
                if (!message) {
                    const err = { message: "Message not found" };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                if (deleteType === "everyone") {
                    if (message.sender.toString() !== userObjId.toString()) {
                        const err = { message: "You can only delete your own messages for everyone" };
                        socket.emit("chat:error", err);
                        if (typeof ack === "function") ack({ success: false, ...err });
                        return;
                    }

                    await deleteMessageContentForEveryone(message);

                    const messageDto = toMessageDto(message);
                    const payload = {
                        conversationId: conversationId.toString(),
                        messageId: messageId.toString(),
                        deleteType: "everyone",
                        message: messageDto,
                    };

                    const roomName = `conversation:${conversationId}`;
                    let broadcast = io.to(roomName);
                    if (Array.isArray(conversation.participants)) {
                        for (const p of conversation.participants) {
                            broadcast = broadcast.to(`user:${p.toString()}`);
                        }
                    }
                    broadcast.emit("chat:message-deleted", payload);

                    for (const p of conversation.participants) {
                        calculateUserUnreadCount(p)
                            .then((counts) => {
                                io.to(`user:${p.toString()}`).emit("chat:unread-count", counts);
                            })
                            .catch(() => {});
                    }

                    if (typeof ack === "function") ack({ success: true, ...payload });
                } else {
                    // deleteType: "me"
                    await Message.updateOne({ _id: msgObjId }, { $addToSet: { deletedFor: userObjId } });

                    socket.emit("chat:message-deleted", {
                        conversationId: conversationId.toString(),
                        messageId: messageId.toString(),
                        deleteType: "me",
                    });

                    calculateUserUnreadCount(userObjId)
                        .then((counts) => {
                            io.to(`user:${userObjId.toString()}`).emit("chat:unread-count", counts);
                        })
                        .catch(() => {});

                    if (typeof ack === "function") ack({ success: true, conversationId, messageId, deleteType: "me" });
                }
            } catch (e) {
                console.error("Socket chat:delete-message error:", e);
                const err = { message: "Failed to delete message" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
            }
        });

        // Event: Clear Chat history
        socket.on("chat:clear", async (data, ack) => {
            if (!socket.userId) {
                const err = { message: "Authentication required" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            const { conversationId } = data || {};
            if (!isValidObjectId(conversationId)) {
                const err = { message: "Invalid conversation ID" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            try {
                const userObjId = mongoose.Types.ObjectId.isValid(socket.userId)
                    ? new mongoose.Types.ObjectId(socket.userId.toString())
                    : socket.userId;
                const convObjId = mongoose.Types.ObjectId.isValid(conversationId)
                    ? new mongoose.Types.ObjectId(conversationId.toString())
                    : conversationId;

                const conversation = await Conversation.findById(convObjId);
                if (!conversation) {
                    const err = { message: "Conversation not found" };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                const isParticipant = conversation.participants.some(
                    (p) => (p?._id || p).toString() === userObjId.toString()
                );
                if (!isParticipant) {
                    const err = { message: "Unauthorized" };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                const now = new Date();
                if (!Array.isArray(conversation.clearedAt)) {
                    conversation.clearedAt = [];
                }
                conversation.clearedAt = conversation.clearedAt.filter(
                    (c) => (c.user?._id || c.user)?.toString() !== userObjId.toString()
                );
                conversation.clearedAt.push({ user: userObjId, at: now });
                await conversation.save();

                await Message.updateMany(
                    { conversation: convObjId },
                    { $addToSet: { deletedFor: userObjId } }
                );

                socket.emit("chat:cleared", {
                    conversationId: conversationId.toString(),
                    clearedAt: now,
                });

                calculateUserUnreadCount(userObjId)
                    .then((counts) => {
                        io.to(`user:${userObjId.toString()}`).emit("chat:unread-count", counts);
                    })
                    .catch(() => {});

                if (typeof ack === "function") ack({ success: true, conversationId });
            } catch (e) {
                console.error("Socket chat:clear error:", e);
                const err = { message: "Failed to clear chat" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
            }
        });

        // Event: Delete Chat (Hide for current user)
        socket.on("chat:delete-conversation", async (data, ack) => {
            if (!socket.userId) {
                const err = { message: "Authentication required" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            const { conversationId } = data || {};
            if (!isValidObjectId(conversationId)) {
                const err = { message: "Invalid conversation ID" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            try {
                const userObjId = mongoose.Types.ObjectId.isValid(socket.userId)
                    ? new mongoose.Types.ObjectId(socket.userId.toString())
                    : socket.userId;
                const convObjId = mongoose.Types.ObjectId.isValid(conversationId)
                    ? new mongoose.Types.ObjectId(conversationId.toString())
                    : conversationId;

                const conversation = await Conversation.findById(convObjId);
                if (!conversation) {
                    const err = { message: "Conversation not found" };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                const isParticipant = conversation.participants.some(
                    (p) => (p?._id || p).toString() === userObjId.toString()
                );
                if (!isParticipant) {
                    const err = { message: "Unauthorized" };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                const now = new Date();
                if (!Array.isArray(conversation.hiddenFor)) {
                    conversation.hiddenFor = [];
                }
                if (!conversation.hiddenFor.some((id) => (id?._id || id)?.toString() === userObjId.toString())) {
                    conversation.hiddenFor.push(userObjId);
                }

                if (!Array.isArray(conversation.clearedAt)) {
                    conversation.clearedAt = [];
                }
                conversation.clearedAt = conversation.clearedAt.filter(
                    (c) => (c.user?._id || c.user)?.toString() !== userObjId.toString()
                );
                conversation.clearedAt.push({ user: userObjId, at: now });
                await conversation.save();

                await Message.updateMany(
                    { conversation: convObjId },
                    { $addToSet: { deletedFor: userObjId } }
                );

                socket.emit("chat:deleted", {
                    conversationId: conversationId.toString(),
                });

                calculateUserUnreadCount(userObjId)
                    .then((counts) => {
                        io.to(`user:${userObjId.toString()}`).emit("chat:unread-count", counts);
                    })
                    .catch(() => {});

                if (typeof ack === "function") ack({ success: true, conversationId });
            } catch (e) {
                console.error("Socket chat:delete-conversation error:", e);
                const err = { message: "Failed to delete conversation" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
            }
        });

        // Event: Ephemeral Typing Indicator
        socket.on("chat:typing", async (data, ack) => {
            if (!socket.userId) {
                const err = { message: "Authentication required" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            if (!isPlainObject(data)) {
                const err = { message: "Invalid payload format: plain object expected" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            // Throttle typing indicator emissions: max 10 per 2 seconds
            if (!(await checkSocketRateLimit(`${socket.id}:chat:typing`, 10, 2000))) {
                if (typeof ack === "function") ack({ success: false, rateLimited: true });
                return;
            }

            const { conversationId, isTyping } = data;
            if (!isValidObjectId(conversationId)) {
                const err = { message: "Invalid conversation ID" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            try {
                const conversation = await Conversation.findById(conversationId);
                if (!conversation) {
                    const err = { message: "Conversation not found" };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                const isParticipant = conversation.participants.some(
                    (p) => (p?._id || p).toString() === socket.userId.toString()
                );
                if (!isParticipant) {
                    const err = { message: "You are not authorized to emit typing in this conversation" };
                    socket.emit("chat:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                // Verify neither participant has blocked the other
                const otherParticipantId = conversation.participants.find(
                    (p) => p.toString() !== socket.userId.toString()
                );
                if (otherParticipantId) {
                    const isBlocked = await Block.isBlockedBidirectional(socket.userId, otherParticipantId);
                    if (isBlocked) {
                        if (typeof ack === "function") ack({ success: false, code: "BLOCKED_USER" });
                        return;
                    }
                }

                if (process.env.NODE_ENV !== "test" || mongoose.connection.readyState !== 0) {
                    const match = conversation.match ? await Match.findById(conversation.match).select("status") : null;
                    if (match?.status !== "active") {
                        const code = match?.status === "unmatched" ? "MATCH_UNMATCHED" : "MATCH_NOT_ACTIVE";
                        if (typeof ack === "function") ack({ success: false, code });
                        return;
                    }
                }

                const typingState = Boolean(isTyping !== undefined ? isTyping : true);

                // Ephemeral notification: delivered strictly to other participants without echoing back to sender
                const roomName = `conversation:${conversationId}`;
                let broadcast = socket.to(roomName);
                if (Array.isArray(conversation.participants)) {
                    for (const p of conversation.participants) {
                        if (p.toString() !== socket.userId.toString()) {
                            broadcast = broadcast.to(`user:${p.toString()}`);
                        }
                    }
                }
                broadcast.emit("chat:typing", {
                    conversationId,
                    userId: socket.userId,
                    isTyping: typingState,
                });

                if (typeof ack === "function") {
                    ack({ success: true, conversationId, isTyping: typingState });
                }
            } catch (e) {
                console.error("Socket chat:typing error:", e);
                const err = { message: "Failed to broadcast typing state" };
                socket.emit("chat:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
            }
        });

        // ==========================================
        if (!router) {
            bindDirect(socket);
        } else {
            const forward = async (event, data, ack) => {
                const result = await router({ event, data, id: socket.id, userId: socket.userId,
                    expiresAt: socket.data.authExpiresAt });
                if (typeof ack === "function") ack(result);
                else if (!result.success) socket.emit("call:error", result);
            };
            for (const event of directEvents) socket.on(event, (data, ack) => forward(event, data, ack));
            socket.on("disconnect", () => forward("disconnect"));
        }

        socket.on("disconnect", async () => {
            clearTimeout(expiryTimer);
            clearSocketRateLimits(socket.id);
            // Handle presence tracking with disconnect grace period
            if (socket.userId) {
                await presenceRegistration;
                await userDisconnected(socket.userId, socket.id, async (lastSeenAt) => {
                    try {
                        if (mongoose.connection?.readyState === 1) {
                            await User.findByIdAndUpdate(socket.userId, { lastSeenAt });
                            await broadcastPresenceUpdate(io, socket.userId, false, lastSeenAt);
                        }
                    } catch (err) {
                        console.error("Error processing disconnect presence grace expiration:", err);
                    }
                });
            }

        });

        expireSession();
        if (socket.connected) {
            socket.join(`auth-session:${socket.data.authDigest}`);
            socket.join(`user:${socket.userId}`);
            presenceRegistration = Promise.resolve(userConnected(socket.userId, socket.id))
                .then((wasOffline) => {
                    if (wasOffline && socket.connected) return broadcastPresenceUpdate(io, socket.userId, true);
                })
                .catch((err) => console.error("Error registering online presence:", err));
        }
    });

    function bindDirect(socket) {
        const socketSessionIsCurrent = () => socket.connected && Date.now() < socket.data.authExpiresAt;
        // 3. 1-ON-1 DIRECT VIDEO CALLING (MUTUAL ACTIVE MATCHES ONLY)
        // ==========================================
        socket.on("mini-date:join", async (data, ack) => {
            if (typeof ack !== "function") return;
            try {
                const inviteId = data?.inviteId;
                if (typeof inviteId !== "string") return ack({ success: false, message: "Invalid invite." });
                if (isDraining() || userToDirectCall.has(socket.userId)) {
                    return ack({ success: false, message: "Finish your current call before joining." });
                }
                if (!(await checkSocketRateLimit(`${socket.id}:mini-date:join`, 6, 10000))) {
                    return ack({ success: false, message: "Please wait before trying again." });
                }
                const { partner } = await getJoinableMiniDate(inviteId, socket.userId);
                if (!socketSessionIsCurrent()) return;
                const result = miniDateLobby.join(inviteId, socket, partner);
                if (!result) return ack({ success: false, message: "This date is open on another device." });
                return ack({ success: true, ...result, serverTime: Date.now() });
            } catch (error) {
                return ack({ success: false, message: error instanceof MiniDateError ? error.message : "Could not join this date." });
            }
        });

        socket.on("mini-date:leave", (data) => {
            if (typeof data?.inviteId === "string") miniDateLobby.leave(socket, data.inviteId);
        });

        socket.on("call:initiate", async (data, ack) => {
            if (!socket.userId) {
                const err = { code: "AUTH_REQUIRED", message: "Authentication required to initiate calls" };
                socket.emit("call:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            if (!isPlainObject(data)) {
                const err = { code: "INVALID_PAYLOAD", message: "Invalid payload format" };
                socket.emit("call:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            // Every attempt rings the other person's phone, so limit per account
            if (!(await checkSocketRateLimit(`user:${socket.userId}:call:initiate`, 6, 60000))) {
                return rejectCall(ack, "RATE_LIMITED", "Too many call attempts. Please wait a minute.", false);
            }

            const { targetUserId, conversationId, miniDateId } = data;
            let calleeId = targetUserId;

            if (!calleeId && conversationId && isValidObjectId(conversationId)) {
                const conv = await Conversation.findById(conversationId);
                if (conv && Array.isArray(conv.participants)) {
                    calleeId = conv.participants.find((p) => p.toString() !== socket.userId.toString())?.toString();
                }
            }

            if (!calleeId || !isValidObjectId(calleeId)) {
                const err = { code: "INVALID_TARGET", message: "Valid target user ID required" };
                socket.emit("call:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            if (calleeId === socket.userId) {
                const err = { code: "SELF_CALL_PROHIBITED", message: "Cannot call yourself" };
                socket.emit("call:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
                return;
            }

            try {
                let miniDate = null;
                if (miniDateId !== undefined) {
                    if (typeof miniDateId !== "string") {
                        return rejectCall(ack, "INVALID_PAYLOAD", "Invalid date invite.", false);
                    }
                    const existing = getLiveCall(userToDirectCall.get(socket.userId));
                    if (existing?.callerSocketId === socket.id && existing.calleeId === calleeId &&
                        existing.conversationId === conversationId && existing.miniDate?.id === miniDateId &&
                        existing.initiationWrite) {
                        await existing.initiationWrite;
                        if (!getLiveCall(existing.callId)) return rejectCall(ack, "CALL_NOT_FOUND", "Call already ended.");
                        if (typeof ack === "function") ack({ success: true, callId: existing.callId });
                        return;
                    }
                    const { date, partner } = await getJoinableMiniDate(miniDateId, socket.userId);
                    if (partner !== calleeId || String(date.conversation) !== conversationId) {
                        return rejectCall(ack, "CALL_UNAUTHORIZED", "This date does not match this conversation.", false);
                    }
                    miniDate = { id: miniDateId, callType: date.callType, ready: new Set(), votes: new Set() };
                }
                // Authoritative caller eligibility check
                const callerUser = await User.findById(socket.userId).select("name dob gender bio photos interests isProfileComplete");
                const callerElig = checkUserEligibility(callerUser);
                if (!callerElig.isEligible) {
                    const err = { code: callerElig.code, message: callerElig.reason };
                    socket.emit("call:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                // Verify bidirectional block
                const isBlocked = await Block.isBlockedBidirectional(socket.userId, calleeId);
                if (isBlocked) {
                    const err = { code: "BLOCKED_USER", message: "Call not permitted." };
                    socket.emit("call:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                // Strict Connection Gate: Verify active accepted connection exists
                const userPair = Match.getCanonicalPair(socket.userId, calleeId);
                const activeMatch = await Match.findOne({ userPair, status: "active" });

                if (!activeMatch) {
                    const err = {
                        code: "CALL_UNAUTHORIZED",
                        message: "Video calling is only allowed between users with an active connection.",
                    };
                    socket.emit("call:error", err);
                    if (typeof ack === "function") ack({ success: false, ...err });
                    return;
                }

                // Determine whether callee is actually online and connected to be alerted
                const calleeSockets = await io.in(`user:${calleeId}`).fetchSockets();
                const receiverAlerted = calleeSockets.length > 0;
                const callType = miniDate?.callType || (data?.callType === "audio" ? "audio" : "video");

                if (!socketSessionIsCurrent()) return;

                if (isDraining()) return rejectCall(ack, "SERVER_RESTARTING", "Server is restarting");
                const previous = activeDirectCalls.get(userToDirectCall.get(socket.userId));
                if (previous?.callerSocketId === socket.id && previous.calleeId === calleeId && previous.miniDate?.id === miniDateId) {
                    if (!previous.initiationWrite) {
                        return rejectCall(ack, "USER_BUSY", "The call is already starting.", false);
                    }
                    await previous.initiationWrite;
                    if (!getLiveCall(previous.callId)) return rejectCall(ack, "CALL_NOT_FOUND", "Call already ended");
                    if (typeof ack === "function") ack({ success: true, callId: previous.callId });
                    return;
                }

                // Busy Check: Is the recipient already in another direct call session?
                if (userToDirectCall.has(calleeId)) {
                    const existingCallId = userToDirectCall.get(calleeId);
                    const existingCall = activeDirectCalls.get(existingCallId);
                    if (existingCall && (existingCall.status === "ringing" || existingCall.status === "connected")) {
                        const err = { code: "USER_BUSY", message: "User is currently busy on another call." };
                        socket.emit("call:busy", { targetUserId: calleeId, reason: "busy" });
                        if (typeof ack === "function") ack({ success: false, ...err });
                        return;
                    }
                }

                if (miniDate) {
                    miniDate.targetSocketId = miniDateLobby.grant(miniDate.id, socket, calleeId);
                    if (previous || !miniDate.targetSocketId) {
                        return rejectCall(ack, "CALL_UNAUTHORIZED", "Both matches must join before starting the date.", false);
                    }
                }
                if (previous) {
                    if (previous.callerSocketId !== socket.id || previous.miniDate) {
                        if (typeof ack === "function") ack({ success: false, code: "USER_BUSY", message: "You already have an active call." });
                        return;
                    }
                    finishDirectCall(io, previous, { reason: "cancelled", endedByUserId: socket.userId });
                }

                const callId = `call_${crypto.randomUUID()}`;
                const createdAt = Date.now();
                const expiresAt = createdAt + DIRECT_CALL_RING_MS;
                // Set ringing timeout
                const timeoutHandle = setTimeout(() => {
                    const call = activeDirectCalls.get(callId);
                    if (call?.status !== "ringing") return;
                    io.to(`user:${call.callerId}`).emit("call:no-answer", { callId, reason: "timeout" });
                    finishDirectCall(io, call, {
                        reason: "timeout", recipients: [call.calleeId], pushReason: "missed",
                    });
                }, DIRECT_CALL_RING_MS);

                const callSession = {
                    callId,
                    callerId: socket.userId,
                    calleeId: calleeId,
                    status: "ringing",
                    callerSocketId: socket.id,
                    calleeSocketId: null,
                    conversationId: conversationId || null,
                    callType,
                    receiverAlerted,
                    createdAt,
                    expiresAt,
                    timeoutHandle,
                    miniDate,
                };

                activeDirectCalls.set(callId, callSession);
                userToDirectCall.set(socket.userId, callId);
                userToDirectCall.set(calleeId, callId);
                socket.join(`direct-call:${callId}`);

                if (miniDate) {
                    miniDateLobby.consume(miniDate.id);
                    let claimed;
                    try {
                        claimed = await claimMiniDate(miniDate.id);
                    } catch (error) {
                        finishDirectCall(io, callSession, { reason: "cancelled" });
                        throw error;
                    }
                    if (!claimed.modifiedCount || !(await io.in(miniDate.targetSocketId).fetchSockets()).length ||
                        !socketSessionIsCurrent() || !isRinging(callSession)) {
                        finishDirectCall(io, callSession, { reason: "cancelled" });
                        return rejectCall(ack, "CALL_NOT_FOUND", "This date is no longer available.", false);
                    }
                    io.to(`user:${socket.userId}`).to(`user:${calleeId}`).emit("mini-date:updated", { conversationId });
                }

                callSession.initiationWrite = persistCall(() => recordCallInitiated({
                    callId,
                    callerId: socket.userId,
                    calleeId,
                    conversationId,
                    callType,
                    receiverAlerted,
                }));
                if (!await callSession.initiationWrite) {
                    finishDirectCall(io, callSession, { reason: "cancelled" });
                    return rejectCall(ack, "HISTORY_UNAVAILABLE", "Call could not be saved. Please retry.", true, callId);
                }
                if (!socketSessionIsCurrent() || !isRinging(callSession)) {
                    finishDirectCall(io, callSession, { reason: "cancelled" });
                    return rejectCall(ack, "CALL_NOT_FOUND", "Call session already ended");
                }

                // Notify target recipient of incoming direct call
                io.to(miniDate?.targetSocketId || `user:${calleeId}`).emit("call:incoming", {
                    callId,
                    caller: toPublicProfile(callerUser),
                    conversationId: conversationId || null,
                    callType,
                    expiresAt,
                    serverTime: Date.now(),
                    ...(miniDate ? { miniDateId: miniDate.id } : {}),
                });

                // Dispatch native FCM high-priority push so Android rings in background or swiped-away
                if (!miniDate) sendIncomingCallPush({
                    calleeId,
                    caller: toPublicProfile(callerUser),
                    callId,
                    callType,
                    conversationId,
                    expiresAt,
                    stillRinging: () => isRinging(callSession),
                }).catch((err) => console.error("[FCM] Call initiate push error:", err));

                if (typeof ack === "function") {
                    ack({ success: true, callId });
                }
            } catch (e) {
                if (e instanceof MiniDateError) return rejectCall(ack, "CALL_NOT_FOUND", e.message, false);
                console.error("Socket call:initiate error:", e);
                const err = { message: "Failed to initiate call" };
                socket.emit("call:error", err);
                if (typeof ack === "function") ack({ success: false, ...err });
            }
        });

        const isRinging = (call) => call?.status === "ringing" &&
            activeDirectCalls.get(call.callId) === call && Date.now() < call.expiresAt;

        const getLiveCall = (callId) => {
            const call = activeDirectCalls.get(callId);
            if (call?.status === "connected") return call;
            if (isRinging(call)) return call;
            return null;
        };

        const isCallOwner = (call) =>
            (socket.userId === call.callerId && socket.id === call.callerSocketId) ||
            (socket.userId === call.calleeId && socket.id === call.calleeSocketId);

        const rejectCall = (ack, code, message, emit = true, callId) => {
            if (emit) socket.emit("call:error", { code, message, ...(callId ? { callId } : {}) });
            if (typeof ack === "function") ack({ success: false, code, message });
        };

        socket.on("call:check-ringing", (data, ack) => {
            const callId = data?.callId;
            const call = activeDirectCalls.get(callId);
            if (isDraining() || !isRinging(call) || socket.userId !== call.calleeId ||
                (call.miniDate && call.miniDate.targetSocketId !== socket.id)) {
                return rejectCall(ack, "CALL_NOT_FOUND", "Call is no longer ringing", false);
            }
            if (typeof ack === "function") ack({ success: true, callId, expiresAt: call.expiresAt, serverTime: Date.now() });
        });

        socket.on("call:accept", async (data, ack) => {
            const callId = data?.callId;
            if (isDraining()) return rejectCall(ack, "SERVER_RESTARTING", "Server is restarting", true, callId);
            const call = getLiveCall(callId);
            if (!call) return rejectCall(ack, "CALL_NOT_FOUND", "Call session not found or already ended", true, callId);
            if (socket.userId !== call.calleeId ||
                (call.miniDate && call.miniDate.targetSocketId !== socket.id) ||
                (call.status === "connected" && call.calleeSocketId !== socket.id)) {
                return rejectCall(ack, "CALL_UNAUTHORIZED", "Not authorized to accept this call", true, callId);
            }

            const firstAcceptance = call.status === "ringing";
            if (firstAcceptance) {
                clearTimeout(call.timeoutHandle);
                call.status = "connected";
                call.calleeSocketId = socket.id;
                socket.join(`direct-call:${callId}`);
                if (call.miniDate) {
                    call.miniDate.timer = setTimeout(() => {
                        finishDirectCall(io, call, { reason: "ended_by_partner", eventReason: "mini_date_setup_timeout" });
                    }, MINI_DATE_SETUP_MS);
                    call.miniDate.timer.unref();
                } else {
                    dismissCalleeRinging(io, call, "accepted", socket.id);
                }
                call.acceptanceWrite = call.initiationWrite.then(() => persistCall(() => recordCallAccepted({ callId })));
            }

            if (!await call.acceptanceWrite) {
                finishDirectCall(io, call, { reason: "cancelled" });
                return rejectCall(ack, "HISTORY_UNAVAILABLE", "Call could not be saved. Please retry.", true, callId);
            }
            if (!socketSessionIsCurrent() || activeDirectCalls.get(callId) !== call) {
                finishDirectCall(io, call, { reason: "cancelled" });
                return rejectCall(ack, "CALL_NOT_FOUND", "Call session already ended", true, callId);
            }
            if (firstAcceptance) {
                io.to(call.callerSocketId).emit("call:accepted", { callId, calleeId: socket.userId });
            }
            if (typeof ack === "function") ack({ success: true, callId });
        });

        socket.on("mini-date:media-ready", (data) => {
            const call = getLiveCall(data?.callId);
            if (call?.status !== "connected" || !call.miniDate || !isCallOwner(call)) return;
            const date = call.miniDate;
            date.ready.add(socket.id);
            if (date.ready.size !== 2 || date.endsAt) return;
            clearTimeout(date.timer);
            date.endsAt = Date.now() + miniDateDurationMs;
            const room = `direct-call:${call.callId}`;
            io.to(room).emit("mini-date:clock", { callId: call.callId, endsAt: date.endsAt, serverTime: Date.now() });
            date.timer = setTimeout(() => {
                if (activeDirectCalls.get(call.callId) !== call) return;
                if (date.votes.size === 2) {
                    date.extended = true;
                    io.to(room).emit("mini-date:extended", { callId: call.callId });
                } else {
                    finishDirectCall(io, call, { reason: "ended_by_partner", eventReason: "mini_date_complete" });
                }
            }, miniDateDurationMs);
            date.timer.unref();
        });

        socket.on("mini-date:continue", (data, ack) => {
            const call = getLiveCall(data?.callId);
            const date = call?.miniDate;
            if (!date?.endsAt || date.extended || !isCallOwner(call) || Date.now() >= date.endsAt) {
                return rejectCall(ack, "CALL_NOT_FOUND", "This date has already ended.", false);
            }
            date.votes.add(socket.id);
            if (typeof ack === "function") ack({ success: true });
        });

        socket.on("call:join", (data, ack) => {
            const callId = data?.callId;
            const call = getLiveCall(callId);
            if (!call) return rejectCall(ack, "CALL_NOT_FOUND", "Call session not found or already ended", true, callId);
            if (!isCallOwner(call)) return rejectCall(ack, "CALL_UNAUTHORIZED", "Not authorized to join this call", true, callId);

            const roomName = `direct-call:${call.callId}`;
            socket.join(roomName);
            socket.to(roomName).emit("call:user-joined", { userId: socket.userId, callId: call.callId });
            if (typeof ack === "function") ack({ success: true, callId: call.callId });
        });

        socket.on("call:signal", async (data, ack) => {
            const { callId, targetUserId, signal } = data || {};
            if (!targetUserId || !signal) {
                return rejectCall(ack, "INVALID_SIGNAL", "Target user ID and signal payload required", true, callId);
            }
            const call = getLiveCall(callId);
            if (!call) return rejectCall(ack, "CALL_NOT_FOUND", "Call session not found or already ended", true, callId);

            const fromCaller = socket.userId === call.callerId;
            const partnerId = fromCaller ? call.calleeId : call.callerId;
            if (!isCallOwner(call) || targetUserId !== partnerId) {
                return rejectCall(ack, "CALL_UNAUTHORIZED", "Not authorized for this call session", true, callId);
            }
            if (call.status !== "connected" || !(await call.acceptanceWrite)) {
                return rejectCall(ack, "CALL_NOT_CONNECTED", "Call has not been accepted", true, callId);
            }

            if (!isValidDirectCallSignal(signal)) {
                return rejectCall(ack, "INVALID_SIGNAL", "Invalid direct call signal", true, callId);
            }

            try {
                if (!(await checkSocketRateLimit(socket.id + ":call:signal", 200, 10000))) {
                    return rejectCall(ack, "RATE_LIMITED", "Direct call signaling rate exceeded", true, callId);
                }
                if (!socketSessionIsCurrent() || getLiveCall(callId) !== call) {
                    return rejectCall(ack, "CALL_NOT_FOUND", "Call session already ended", false, callId);
                }
                const userPair = Match.getCanonicalPair(call.callerId, call.calleeId);
                const [activeMatch, blocked] = await Promise.all([
                    Match.findOne({ userPair, status: "active" }),
                    Block.isBlockedBidirectional(call.callerId, call.calleeId),
                ]);
                if (blocked || !activeMatch) return rejectCall(ack, "CALL_UNAUTHORIZED", "Signaling requires an active connection", true, callId);
                if (!socketSessionIsCurrent() || getLiveCall(callId) !== call) {
                    return rejectCall(ack, "CALL_NOT_FOUND", "Call session already ended", true, callId);
                }

                const partnerSocketId = fromCaller ? call.calleeSocketId : call.callerSocketId;
                io.to(partnerSocketId).emit("call:signal", { callId, senderId: socket.userId, signal });
                if (typeof ack === "function") ack({ success: true });
            } catch (e) {
                console.error("Socket call:signal error:", e);
                rejectCall(ack, "CALL_SIGNAL_FAILED", "Failed to forward signal", true, callId);
            }
        });

        socket.on("call:end", async (data, ack) => {
            const call = getLiveCall(data?.callId);
            if (!call) return rejectCall(ack, "CALL_NOT_FOUND", "Call session not found or already ended", false);
            if (!isCallOwner(call)) return rejectCall(ack, "CALL_UNAUTHORIZED", "Not authorized to end this call", false);

            await finishDirectCall(io, call, { reason: "ended_by_partner", endedByUserId: socket.userId });
            if (typeof ack === "function") ack({ success: true });
        });

        socket.on("call:decline", async (data, ack) => {
            const call = getLiveCall(data?.callId);
            if (!isRinging(call)) {
                return rejectCall(ack, "CALL_NOT_FOUND", "Ringing call session not found", false);
            }
            if (socket.userId !== call.calleeId || (call.miniDate && call.miniDate.targetSocketId !== socket.id)) {
                return rejectCall(ack, "CALL_UNAUTHORIZED", "Not authorized to decline this call", false);
            }

            await finishDirectCall(io, call, {
                reason: "declined", endedByUserId: socket.userId, event: "call:declined", eventReason: "declined_by_partner",
            });
            if (typeof ack === "function") ack({ success: true });
        });

        socket.on("disconnect", () => {
            miniDateLobby.leave(socket);
            clearSocketRateLimits(socket.id);
            const call = activeDirectCalls.get(userToDirectCall.get(socket.userId));
            if (call && (isCallOwner(call) || call.miniDate?.targetSocketId === socket.id)) {
                finishDirectCall(io, call, { reason: "partner_disconnected", endedByUserId: socket.userId });
            }
        });
    }

    const directEvents = new Set();
    bindDirect({ on: event => { if (event !== "disconnect") directEvents.add(event); } });
    const pending = new Map();
    const router = isSocketRedisAdapterEnabled() ? createDirectCallRouter(io, {
        reset() {
            miniDateLobby = createMiniDateLobby();
            for (const request of pending.values()) request.connected = false;
            pending.clear();
            void drainDirectCalls(io, 2000);
        },
        async reconcile() {
            // An abruptly stopped edge replica cannot forward disconnect events.
            const calls = [...activeDirectCalls.values()];
            const owners = call => [call.callerSocketId, call.calleeSocketId || call.miniDate?.targetSocketId].filter(Boolean);
            const snapshots = calls.map(call => [call, owners(call)]);
            if (!calls.length) return;
            const sockets = await io.in(snapshots.flatMap(([, ids]) => ids)).fetchSockets();
            const live = new Set(sockets.map(peer => peer.id));
            for (const [call, ids] of snapshots) {
                if (ids.some(socketId => !live.has(socketId))) {
                    finishDirectCall(io, call, { reason: "partner_disconnected" });
                }
            }
        },
        async dispatch(packet, current) {
            const { event, id, userId, expiresAt, data } = packet;
            if (event === "terminate") {
                if (packet.partnerId) endLocalPair(userId, packet.partnerId);
                else endLocalUserCall(userId, packet.reason);
                return { success: true };
            }
            if (event === "disconnect") {
                const request = pending.get(id);
                if (request) request.connected = false;
            } else if (!directEvents.has(event) || Date.now() >= expiresAt) {
                return { success: false, code: "CALL_UNAUTHORIZED" };
            }
            // Only the authenticated server socket supplies identity, never the client payload.
            const state = pending.get(id) || { connected: true, count: 0 };
            pending.set(id, state);
            state.count++;
            let handler;
            bindDirect({
                id, userId, data: { authExpiresAt: expiresAt },
                get connected() { return state.connected && current(); },
                on: (name, fn) => { if (name === event) handler = fn; },
                join: room => io.in(id).socketsJoin(room),
                emit: (name, payload) => io.to(id).emit(name, payload),
                to: room => io.to(room).except(id),
            });
            try {
                let result;
                await handler(data, value => { result = value; });
                return result || { success: true };
            } finally {
                if (!--state.count && pending.get(id) === state) pending.delete(id);
            }
        },
    }) : null;
    routeDirect = router;
    return io;
};
