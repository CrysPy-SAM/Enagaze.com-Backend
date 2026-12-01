import mongoose from "mongoose";
import { Conversation } from "../models/conversation.model.js";
import { Message } from "../models/message.model.js";
import { Block } from "../models/block.model.js";
import { safeLean } from "../utils/queryHelper.js";

export const isChatDbReady = () => Boolean(mongoose.connection?.readyState === 1 || (Conversation.find && Conversation.find !== mongoose.Model.find));

export const calculateUserUnreadCount = async (userId) => {
    if (!userId || !isChatDbReady()) {
        return { totalUnreadCount: 0, unreadConversationsCount: 0, conversationsUnread: {} };
    }

    try {
        const userObjId = mongoose.Types.ObjectId.isValid(userId)
            ? new mongoose.Types.ObjectId(userId.toString())
            : userId;

        const [blockedUserIds, conversations] = await Promise.all([
            Block.getBlockedUserIds(userObjId),
            safeLean(
                Conversation.find({
                    participants: userObjId,
                    hiddenFor: { $ne: userObjId },
                })
                    .select("_id match participants clearedAt")
                    .populate([
                        { path: "match", select: "status" },
                        { path: "participants", select: "_id status" },
                    ])
            ),
        ]);
        const blockedSet = new Set(blockedUserIds.map((id) => id.toString()));

        const activeConvs = conversations.filter((conv) => {
            if (!conv.match || conv.match.status !== "active") return false;
            const otherParticipant = (conv.participants || []).find(
                (p) => p && (p._id || p).toString() !== userObjId.toString()
            );
            if (!otherParticipant) return false;
            if (otherParticipant.status === "deleted" || otherParticipant.status === "suspended") return false;
            const otherId = (otherParticipant._id || otherParticipant).toString();
            if (blockedSet.has(otherId)) return false;
            return true;
        });

        const activeConvIds = activeConvs.map((c) =>
            mongoose.Types.ObjectId.isValid(c._id) ? new mongoose.Types.ObjectId(c._id.toString()) : c._id
        );

        if (activeConvIds.length === 0) {
            return { totalUnreadCount: 0, unreadConversationsCount: 0, conversationsUnread: {} };
        }

        let conversationsUnread = {};
        let totalUnreadCount = 0;
        const allUserIds = [userObjId, userObjId.toString()];

        const counts = await Promise.all(
            activeConvs.map(async (conv) => {
                const cId = conv._id;
                const cIdStr = cId.toString();
                const clearedEntry = Array.isArray(conv.clearedAt)
                    ? conv.clearedAt.find((c) => (c.user?._id || c.user)?.toString() === userObjId.toString())
                    : null;
                const clearedAt = clearedEntry?.at ? new Date(clearedEntry.at) : null;
                const query = {
                        conversation: cId,
                        sender: { $ne: userObjId, $nin: allUserIds },
                        readBy: { $ne: userObjId, $nin: allUserIds },
                        deletedFor: { $ne: userObjId, $nin: allUserIds },
                        isDeletedForEveryone: { $ne: true },
                    };
                if (clearedAt) {
                    query.createdAt = { $gt: clearedAt };
                }
                return Message.countDocuments(query);
            })
        );

        activeConvs.forEach((conv, idx) => {
            const count = counts[idx] || 0;
            if (count > 0) {
                conversationsUnread[conv._id.toString()] = count;
                totalUnreadCount += count;
            }
        });

        const unreadConversationsCount = Object.keys(conversationsUnread).length;

        return {
            totalUnreadCount,
            unreadConversationsCount,
            conversationsUnread,
        };
    } catch (err) {
        console.error("calculateUserUnreadCount error:", err);
        return { totalUnreadCount: 0, unreadConversationsCount: 0, conversationsUnread: {} };
    }
};
