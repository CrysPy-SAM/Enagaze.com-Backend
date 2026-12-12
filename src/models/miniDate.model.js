import mongoose from "mongoose";

const { Schema } = mongoose;
const schema = new Schema({
    conversation: { type: Schema.Types.ObjectId, required: true, unique: true },
    inviteId: { type: Schema.Types.ObjectId, required: true, unique: true },
    proposer: { type: Schema.Types.ObjectId, required: true },
    invitee: { type: Schema.Types.ObjectId, required: true },
    callType: { type: String, enum: ["audio", "video"], required: true },
    startsAt: { type: Date, required: true },
    joinUntil: { type: Date, required: true },
    remindAt: { type: Date, required: true },
    remindedAt: { type: Date, default: null },
    status: {
        type: String,
        enum: ["pending", "accepted", "declined", "cancelled", "started"],
        required: true,
    },
}, { timestamps: true, bufferCommands: false });

schema.index({ status: 1, remindedAt: 1, remindAt: 1 });
schema.index({ joinUntil: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });

export const MiniDate = mongoose.model("MiniDate", schema);
