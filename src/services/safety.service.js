import { retryWrite } from "../utils/retry.js";
import mongoose from "mongoose";
import { Block } from "../models/block.model.js";
import { Report, REPORT_CATEGORIES, REPORT_CONTEXTS } from "../models/report.model.js";
import { Match } from "../models/match.model.js";
import { Conversation } from "../models/conversation.model.js";
import { User } from "../models/user.model.js";
import { collectConversationEvidence } from "./messageEvidence.service.js";
import { endActiveCallBetweenUsers } from "../controllers/randomCallManager.js";
import { getIO, terminateDirectCallBetweenUsers } from "../controllers/socketManager.js";

/**
 * Check if two users have a bidirectional block relationship
 */
export async function isBlockedBidirectional(userIdA, userIdB) {
    return Block.isBlockedBidirectional(userIdA, userIdB);
}

/**
 * Retrieve all user IDs blocked by or blocking a given user
 */
export async function getBlockedUserIds(userId) {
    return Block.getBlockedUserIds(userId);
}

/**
 * Block a target user (idempotent, breaks matches, cleans up calls and chat)
 */
export async function blockUser(blockerId, blockedId, reason = "") {
    if (!blockerId || !blockedId) {
        throw new Error("Both blockerId and blockedId are required");
    }

    const blockerStr = blockerId.toString();
    const blockedStr = blockedId.toString();

    if (blockerStr === blockedStr) {
        const err = new Error("You cannot block your own account");
        err.statusCode = 400;
        throw err;
    }

    if (!mongoose.Types.ObjectId.isValid(blockedId)) {
        const err = new Error("Invalid target user ID");
        err.statusCode = 400;
        throw err;
    }

    // Verify target user exists
    const targetUser = await User.findById(blockedId).select("_id");
    if (!targetUser) {
        const err = new Error("Target user not found");
        err.statusCode = 404;
        throw err;
    }

    // 1. Persist block record (upsert for idempotency)
    const blockRecord = await Block.findOneAndUpdate(
        { blocker: blockerId, blocked: blockedId },
        {
            $setOnInsert: {
                blocker: blockerId,
                blocked: blockedId,
                reason: String(reason || "").trim().slice(0, 500),
            },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    const io = getIO();
    const userPair = Match.getCanonicalPair(blockerId, blockedId);
    const cleanup = await Promise.allSettled([
        retryWrite(() => terminateDirectCallBetweenUsers(blockerId, blockedId)),
        retryWrite(() => io && endActiveCallBetweenUsers(blockerId, blockedId, io)),
        retryWrite(async () => {
            const match = await Match.findOne({ userPair });
            if (!match) return;
            if (match.status !== "unmatched") {
                match.status = "unmatched";
                match.unmatchedBy = blockerId;
                match.unmatchedAt = new Date();
                await match.save();
            }
            for (const id of [blockedStr, blockerStr]) {
                io?.to(`user:${id}`).emit("match:unmatched", { matchId: match._id });
            }
        }),
    ]);
    if (cleanup.some(result => result.status === "rejected")) {
        throw new Error("Block saved. Please retry to complete cleanup.");
    }

    return {
        success: true,
        block: blockRecord,
    };
}

/**
 * Unblock a target user
 */
export async function unblockUser(blockerId, blockedId) {
    if (!blockerId || !blockedId) {
        throw new Error("Both blockerId and blockedId are required");
    }

    const blockerStr = blockerId.toString();
    const blockedStr = blockedId.toString();

    if (blockerStr === blockedStr) {
        const err = new Error("Invalid user ID");
        err.statusCode = 400;
        throw err;
    }

    if (!mongoose.Types.ObjectId.isValid(blockedId)) {
        const err = new Error("Invalid target user ID");
        err.statusCode = 400;
        throw err;
    }

    const result = await Block.deleteOne({ blocker: blockerId, blocked: blockedId });

    return {
        success: true,
        unblocked: result.deletedCount > 0,
    };
}

/**
 * Report a user with context, category, and audit metadata
 */
export async function reportUser(reporterId, reportedUserId, payload = {}) {
    const { category, reason = "", context, conversationId, callId } = payload;

    if (!reporterId || !reportedUserId) {
        throw new Error("Both reporterId and reportedUserId are required");
    }

    const reporterStr = reporterId.toString();
    const reportedStr = reportedUserId.toString();

    if (reporterStr === reportedStr) {
        const err = new Error("You cannot submit a report against yourself");
        err.statusCode = 400;
        throw err;
    }

    if (!mongoose.Types.ObjectId.isValid(reportedUserId)) {
        const err = new Error("Invalid reported user ID");
        err.statusCode = 400;
        throw err;
    }

    if (!category || !REPORT_CATEGORIES.includes(category)) {
        const err = new Error(`Category must be one of: ${REPORT_CATEGORIES.join(", ")}`);
        err.statusCode = 400;
        throw err;
    }

    if (!context || !REPORT_CONTEXTS.includes(context)) {
        const err = new Error(`Context must be one of: ${REPORT_CONTEXTS.join(", ")}`);
        err.statusCode = 400;
        throw err;
    }

    // Verify reported user exists
    const reportedUser = await User.findById(reportedUserId).select("_id");
    if (!reportedUser) {
        const err = new Error("Reported user profile not found");
        err.statusCode = 404;
        throw err;
    }

    // If conversationId is provided, verify reporter is actually a participant
    let validatedConvId = null;
    let evidence;
    if (conversationId) {
        if (!mongoose.Types.ObjectId.isValid(conversationId)) {
            const err = new Error("Invalid conversation ID reference");
            err.statusCode = 400;
            throw err;
        }

        const conv = await Conversation.findById(conversationId);
        if (!conv) {
            const err = new Error("Referenced conversation not found");
            err.statusCode = 404;
            throw err;
        }

        const isParticipant = conv.participants.some(
            (p) => p.toString() === reporterStr
        );
        if (!isParticipant) {
            const err = new Error("You cannot report on a conversation you are not a participant in");
            err.statusCode = 403;
            throw err;
        }
        validatedConvId = conv._id;
        // Only snapshot the conversation the reporter had with the reported user.
        if (conv.participants.some((p) => p.toString() === reportedStr)) {
            evidence = await collectConversationEvidence(conv._id);
        }
    }

    // Message evidence is stored for moderators only and never returned to the reporter
    const newReport = new Report({
        reporter: reporterId,
        reportedUser: reportedUserId,
        category,
        reason: String(reason || "").trim().slice(0, 1000),
        context,
        conversation: validatedConvId,
        evidence,
        callId: callId ? String(callId).trim().slice(0, 100) : null,
        status: "pending",
    });

    await newReport.save();
    newReport.evidence = undefined;

    return {
        success: true,
        reportId: newReport._id,
        report: newReport,
        message: "Report submitted successfully. Our safety team will review it.",
    };
}

/**
 * Unmatch a mutual match relationship
 */
export async function unmatch(actingUserId, matchId) {
    if (!actingUserId || !matchId) {
        throw new Error("actingUserId and matchId are required");
    }

    if (!mongoose.Types.ObjectId.isValid(matchId)) {
        const err = new Error("Invalid match ID");
        err.statusCode = 400;
        err.status = 400;
        throw err;
    }

    const match = await Match.findById(matchId);
    if (!match) {
        const err = new Error("Match not found");
        err.statusCode = 404;
        err.status = 404;
        throw err;
    }

    const isParticipant = match.users.some(
        (u) => u.toString() === actingUserId.toString()
    );
    if (!isParticipant) {
        const err = new Error("You are not authorized to unmatch this relationship");
        err.statusCode = 403;
        err.status = 403;
        throw err;
    }

    const partner = match.users.find((user) => user.toString() !== actingUserId.toString());

    // Idempotent: if already unmatched, return success
    if (match.status === "unmatched") {
        await terminateDirectCallBetweenUsers(actingUserId, partner);
        return {
            success: true,
            message: "Match is already unmatched",
            matchId: match._id,
            match,
        };
    }

    match.status = "unmatched";
    match.unmatchedBy = actingUserId;
    match.unmatchedAt = new Date();
    await match.save();
    await terminateDirectCallBetweenUsers(actingUserId, partner);

    // Notify other participant neutrally to update their matches list
    const io = getIO();
    if (io) {
        for (const user of match.users) {
            io.to(`user:${user.toString()}`).emit("match:unmatched", {
                matchId: match._id,
            });
        }
    }

    return {
        success: true,
        message: "Unmatched successfully",
        matchId: match._id,
        match,
    };
}
