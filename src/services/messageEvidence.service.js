import { Message } from "../models/message.model.js";
import { DeletedMessageEvidence, DELETED_MESSAGE_RETENTION_DAYS } from "../models/deletedMessageEvidence.model.js";

const REPORT_EVIDENCE_LIMIT = 30;

/**
 * Replaces a message with the deletion notice, first retaining the original for
 * abuse reports. If the original cannot be retained the message is left as is,
 * so the sender can retry and evidence is never silently lost.
 */
export async function deleteMessageContentForEveryone(message) {
    if (message.isDeletedForEveryone) return;
    await DeletedMessageEvidence.updateOne(
        { message: message._id },
        {
            $setOnInsert: {
                conversation: message.conversation,
                sender: message.sender,
                content: message.content,
                expiresAt: new Date(Date.now() + DELETED_MESSAGE_RETENTION_DAYS * 24 * 3600 * 1000),
            },
        },
        { upsert: true }
    );
    message.isDeletedForEveryone = true;
    message.content = "This message was deleted";
    message.deletedAt = new Date();
    await message.save();
}

/**
 * Snapshot of the latest messages in a reported conversation, oldest first,
 * including retained originals of messages deleted for everyone.
 */
export async function collectConversationEvidence(conversationId) {
    const messages = await Message.find({ conversation: conversationId })
        .sort({ createdAt: -1, _id: -1 })
        .limit(REPORT_EVIDENCE_LIMIT)
        .lean();
    const deletedIds = messages.filter((m) => m.isDeletedForEveryone).map((m) => m._id);
    const originals = deletedIds.length
        ? await DeletedMessageEvidence.find({ message: { $in: deletedIds } }).lean()
        : [];
    const originalText = new Map(originals.map((o) => [o.message.toString(), o.content]));
    return messages.reverse().map((m) => ({
        message: m._id,
        sender: m.sender,
        content: originalText.get(m._id.toString()) ?? m.content,
        sentAt: m.createdAt,
        deletedForEveryone: Boolean(m.isDeletedForEveryone),
    }));
}
