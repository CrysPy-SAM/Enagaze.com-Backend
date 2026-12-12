import { MiniDate } from "../models/miniDate.model.js";
import { MiniDateError, miniDateView, proposeMiniDate, requireMiniDateMatch, respondToMiniDate } from "../services/miniDate.service.js";
import { createNotification } from "../services/notification.service.js";

export async function handleMiniDate(req, res) {
    try {
        const { conversationId } = req.params;
        const partner = await requireMiniDateMatch(conversationId, req.user._id);
        if (req.method === "GET") {
            const date = await MiniDate.findOne({ conversation: conversationId }).lean();
            return res.json({ date: miniDateView(date) });
        }
        const date = req.method === "POST"
            ? await proposeMiniDate({ ...req.body, conversationId, proposer: req.user._id, invitee: partner })
            : await respondToMiniDate({ ...req.body, conversationId, userId: req.user._id });
        const view = miniDateView(date);
        const io = req.app.get("io");
        io?.to(`user:${req.user._id}`).to(`user:${partner}`).emit("mini-date:updated", { conversationId: view.conversationId });
        if (req.method === "POST") {
            await createNotification({
                recipient: partner, sender: req.user._id, type: "mini_date_invite",
                data: { conversationId, miniDateId: date.inviteId }, io,
            });
        }
        return res.status(req.method === "POST" ? 201 : 200).json({ date: view });
    } catch (error) {
        if (error instanceof MiniDateError) return res.status(error.status).json({ message: error.message });
        console.error("Mini-date request failed:", error.name);
        return res.status(500).json({ message: "Could not update this date." });
    }
}
