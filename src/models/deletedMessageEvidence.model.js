import mongoose, { Schema } from "mongoose";

export const DELETED_MESSAGE_RETENTION_DAYS = 30;

/**
 * Original text of messages removed with "delete for everyone".
 *
 * Kept apart from Message so that no chat query can return it. It is only read
 * when a participant reports the conversation, and expires automatically.
 */
const deletedMessageEvidenceSchema = new Schema({
    message: { type: Schema.Types.ObjectId, ref: "Message", required: true, unique: true },
    conversation: { type: Schema.Types.ObjectId, ref: "Conversation", required: true, index: true },
    sender: { type: Schema.Types.ObjectId, ref: "User", required: true },
    content: { type: String, required: true, maxlength: 2000 },
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
});

export const DeletedMessageEvidence = mongoose.model("DeletedMessageEvidence", deletedMessageEvidenceSchema);
