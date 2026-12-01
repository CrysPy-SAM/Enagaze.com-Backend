export function applyConversationUpdate(conversations, filter, pipeline) {
    const conversation = conversations.find((item) => String(item._id) === String(filter._id));
    const matches = (branch) => Object.entries(branch).every(([field, expected]) => {
        const actual = conversation[field];
        if (expected?.$lt instanceof Date) return actual < expected.$lt;
        if (expected?.$lt) return actual != null && String(actual) < String(expected.$lt);
        if (expected instanceof Date) return actual?.getTime() === expected.getTime();
        return expected === null ? actual == null : actual === expected;
    });
    if (!conversation || !filter.$or.some(matches)) return { matchedCount: 0, modifiedCount: 0 };
    const { lastMessage, lastMessageAt } = pipeline[0].$set;
    conversation.lastMessage = lastMessage;
    conversation.lastMessageAt = lastMessageAt;
    conversation.hiddenFor = (conversation.hiddenFor || []).filter((user) =>
        (conversation.clearedAt || []).some((clear) =>
            String(clear.user) === String(user) && clear.at >= lastMessageAt)
    );
    return { matchedCount: 1, modifiedCount: 1 };
}

export function claimMessageDispatch(messages, filter, update) {
    const message = messages.find((item) =>
        String(item._id) === String(filter._id) && item.sendPending === filter.sendPending
    );
    if (!message) return { modifiedCount: 0 };
    message.sendPending = update.$set.sendPending;
    return { modifiedCount: 1 };
}
