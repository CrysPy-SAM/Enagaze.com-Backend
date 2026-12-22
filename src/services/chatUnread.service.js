import mongoose from "mongoose";
import { Conversation } from "../models/conversation.model.js";
import { Message } from "../models/message.model.js";
import { Block } from "../models/block.model.js";
import { safeLean } from "../utils/queryHelper.js";

export const isChatDbReady = () => Boolean(mongoose.connection?.readyState === 1 || (Conversation.find && Conversation.find !== mongoose.Model.find));

export function visibleChatParticipant(user, now = Date.now()) {
    if (!user || user.status === "deleted" || user.status === "banned") return false;
    return user.status !== "suspended" ||
        Boolean(user.suspensionExpiresAt && new Date(user.suspensionExpiresAt).getTime() <= now);
}

export async function unreadByConversation(conversations, user) {
    const counts = new Map();
    const ids = [user, String(user)];
    // Bound query size even when the global badge spans many pages.
    for (let i = 0; i < conversations.length; i += 250) {
        const batch = conversations.slice(i, i + 250);
        const match = {
            conversation: { $in: batch.map(c => c._id) },
            sender: { $ne: user, $nin: ids },
            readBy: { $ne: user, $nin: ids },
            deletedFor: { $ne: user, $nin: ids },
            isDeletedForEveryone: { $ne: true },
        };
        const cleared = [];
        for (const conv of batch) {
            const entry = conv.clearedAt?.find(c => String(c.user?._id || c.user) === String(user));
            if (entry?.at) cleared.push({ conversation: conv._id, createdAt: { $lte: new Date(entry.at) } });
        }
        if (cleared.length) match.$nor = cleared;
        const rows = await Message.aggregate([
            { $match: match },
            { $group: { _id: "$conversation", count: { $sum: 1 } } },
        ]);
        for (const row of rows) counts.set(String(row._id), row.count);
    }
    return counts;
}

export const calculateUserUnreadCount = async (userId) => {
    if (!userId || !isChatDbReady()) throw new Error("Unread counts unavailable");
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
                    { path: "participants", select: "_id status suspensionExpiresAt" },
                ])
        ),
    ]);
    const blockedSet = new Set(blockedUserIds.map((id) => id.toString()));

    const activeConvs = conversations.filter((conv) => {
        if (!conv.match || conv.match.status !== "active") return false;
        const otherParticipant = (conv.participants || []).find(
            (p) => p && (p._id || p).toString() !== userObjId.toString()
        );
        if (!visibleChatParticipant(otherParticipant)) return false;
        const otherId = (otherParticipant._id || otherParticipant).toString();
        if (blockedSet.has(otherId)) return false;
        return true;
    });

    const counts = await unreadByConversation(activeConvs, userObjId);
    return {
        totalUnreadCount: [...counts.values()].reduce((sum, n) => sum + n, 0),
        unreadConversationsCount: counts.size,
        conversationsUnread: Object.fromEntries(counts),
    };
};
