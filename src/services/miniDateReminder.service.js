import mongoose from "mongoose";
import { MiniDate } from "../models/miniDate.model.js";
import { Notification } from "../models/notification.model.js";
import { MiniDateError, requireMiniDateMatch } from "./miniDate.service.js";
import { createNotification } from "./notification.service.js";

export async function sendDueMiniDateReminders(io, now = new Date()) {
    if (mongoose.connection.readyState !== 1) return;
    await Notification.init();
    const due = { status: "accepted", remindedAt: null, remindAt: { $lte: now }, startsAt: { $gt: now } };
    const dates = await MiniDate.find(due).sort("remindAt").limit(20).lean();
    for (const date of dates) {
        try {
            const partner = await requireMiniDateMatch(date.conversation, date.proposer);
            if (partner !== String(date.invitee)) continue;
            if (!(await MiniDate.exists({ ...due, inviteId: date.inviteId }))) continue;
            const data = { conversationId: date.conversation, miniDateId: date.inviteId };
            const reminders = await Promise.all([
                createNotification({ recipient: date.proposer, sender: date.invitee, type: "mini_date_reminder", data, io }),
                createNotification({ recipient: date.invitee, sender: date.proposer, type: "mini_date_reminder", data, io }),
            ]);
            if (reminders.every(Boolean)) {
                await MiniDate.updateOne({ inviteId: date.inviteId, remindedAt: null }, { $set: { remindedAt: now } });
            }
        } catch (error) {
            if (error instanceof MiniDateError && [403, 404].includes(error.status)) {
                await MiniDate.updateOne({ ...due, inviteId: date.inviteId }, { $set: { remindedAt: now } });
            } else {
                console.warn("Mini-date reminder failed:", error.name);
            }
        }
    }
}

export function startMiniDateReminders(io) {
    let stopped = false;
    let timer;
    async function scan() {
        try {
            await sendDueMiniDateReminders(io);
        } catch (error) {
            console.warn("Mini-date reminder sweep failed:", error.name);
        } finally {
            if (!stopped) {
                timer = setTimeout(scan, 20_000);
                timer.unref();
            }
        }
    }
    void scan();
    return () => {
        stopped = true;
        clearTimeout(timer);
    };
}
