import mongoose from "mongoose";
import { MiniDate } from "../models/miniDate.model.js";
import { Conversation } from "../models/conversation.model.js";
import { Match } from "../models/match.model.js";
import { Block } from "../models/block.model.js";
import { User, evaluateAccountStatus } from "../models/user.model.js";
import { checkUserEligibility } from "./eligibility.service.js";

const MINUTE = 60_000;
const INVITE_WINDOW_MS = 10 * MINUTE;

export class MiniDateError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export async function requireMiniDateMatch(conversationId, userId) {
    if (!mongoose.isObjectIdOrHexString(conversationId)) {
        throw new MiniDateError(400, "Invalid conversation.");
    }
    const conversation = await Conversation.findById(conversationId).select("participants match").lean();
    const participants = conversation?.participants?.map(String);
    const actor = String(userId);
    const partner = participants?.find(id => id !== actor);
    if (participants?.length !== 2 || !participants.includes(actor) || !partner || !conversation.match) {
        throw new MiniDateError(404, "Conversation not available.");
    }
    const [match, blocked] = await Promise.all([
        Match.findOne({ _id: conversation.match, status: "active", users: { $all: [actor, partner] } }).select("_id").lean(),
        Block.isBlockedBidirectional(actor, partner),
    ]);
    if (!match || blocked) throw new MiniDateError(403, "An active match is required.");
    return partner;
}

export function miniDateView(date, now = Date.now()) {
    if (!date) return null;
    const expired = date.joinUntil <= new Date(now) && ["pending", "accepted"].includes(date.status);
    return {
        id: String(date.inviteId),
        conversationId: String(date.conversation),
        proposer: String(date.proposer),
        invitee: String(date.invitee),
        callType: date.callType,
        startsAt: date.startsAt,
        joinUntil: date.joinUntil,
        status: expired ? "expired" : date.status,
        serverTime: now,
    };
}

export async function proposeMiniDate({ conversationId, proposer, invitee, startsAt, callType, replaceInviteId }) {
    const now = Date.now();
    const start = typeof startsAt === "string" ? Date.parse(startsAt) : NaN;
    if (!Number.isFinite(start) || start < now + MINUTE || start > now + 7 * 24 * 60 * MINUTE) {
        throw new MiniDateError(400, "Choose a time between one minute and seven days from now.");
    }
    if (!["audio", "video"].includes(callType)) throw new MiniDateError(400, "Choose audio or video.");
    const replacement = replaceInviteId !== undefined;
    if (replacement && !mongoose.isObjectIdOrHexString(replaceInviteId)) {
        throw new MiniDateError(400, "Invalid invite.");
    }
    const criteria = replacement
        ? { inviteId: replaceInviteId, invitee: proposer, status: "pending", joinUntil: { $gt: new Date(now) } }
        : { $or: [{ status: { $nin: ["pending", "accepted"] } }, { joinUntil: { $lte: new Date(now) } }] };
    try {
        const date = await MiniDate.findOneAndUpdate(
            {
                _id: conversationId,
                conversation: conversationId,
                ...criteria,
            },
            {
                $set: {
                    inviteId: new mongoose.Types.ObjectId(), proposer, invitee, callType,
                    startsAt: new Date(start), joinUntil: new Date(start + INVITE_WINDOW_MS),
                    remindAt: new Date(Math.max(now, start - 5 * MINUTE)), remindedAt: null, status: "pending",
                },
            },
            { upsert: !replacement, returnDocument: "after", runValidators: true },
        );
        if (!date) throw new MiniDateError(409, "This invite is no longer available to reschedule.");
        return date;
    } catch (error) {
        if (error.code === 11000) throw new MiniDateError(409, "There is already an active invite in this chat.");
        throw error;
    }
}

export async function respondToMiniDate({ conversationId, userId, inviteId, action }) {
    if (!mongoose.isObjectIdOrHexString(inviteId) || !["accept", "decline", "cancel"].includes(action)) {
        throw new MiniDateError(400, "Invalid invite action.");
    }
    const criteria = { conversation: conversationId, inviteId, joinUntil: { $gt: new Date() } };
    if (action === "cancel") {
        criteria.$or = [{ proposer: userId }, { invitee: userId }];
        criteria.status = { $in: ["pending", "accepted"] };
    } else {
        criteria.invitee = userId;
        criteria.status = "pending";
    }
    const status = { accept: "accepted", decline: "declined", cancel: "cancelled" }[action];
    const date = await MiniDate.findOneAndUpdate(criteria, { $set: { status } }, { returnDocument: "after" });
    if (!date) throw new MiniDateError(409, "This invite is no longer available for that action.");
    return date;
}

export async function getJoinableMiniDate(inviteId, userId) {
    if (!mongoose.isObjectIdOrHexString(inviteId)) throw new MiniDateError(400, "Invalid invite.");
    const now = new Date();
    const date = await MiniDate.findOne({
        inviteId, status: "accepted", startsAt: { $lte: now }, joinUntil: { $gt: now },
        $or: [{ proposer: userId }, { invitee: userId }],
    }).lean();
    if (!date) throw new MiniDateError(409, "This date is no longer joinable or has not started yet.");
    const partner = await requireMiniDateMatch(date.conversation, userId);
    if (![date.proposer, date.invitee].some(id => String(id) === partner)) {
        throw new MiniDateError(403, "An active match is required.");
    }
    const users = await User.find({ _id: { $in: [userId, partner] } })
        .select("name dob gender bio photos isProfileComplete status suspensionExpiresAt").lean();
    if (users.length !== 2 || users.some(user => !evaluateAccountStatus(user, now).allowed || !checkUserEligibility(user).isEligible)) {
        throw new MiniDateError(403, "Both participants must be eligible to join.");
    }
    return { date, partner };
}

export function claimMiniDate(inviteId) {
    return MiniDate.updateOne(
        { inviteId, status: "accepted", joinUntil: { $gt: new Date() } },
        { $set: { status: "started" } },
    );
}
