import Call from "../../src/models/call.model.js";

export function stubCallHistory() {
    const records = new Map();
    const { findOne, findOneAndUpdate } = Call;
    Call.findOneAndUpdate = async ({ callId }, update) => {
        if (!records.has(callId)) records.set(callId, { ...update.$setOnInsert, save: async () => {} });
        return records.get(callId);
    };
    Call.findOne = async ({ callId }) => records.get(callId);
    return () => Object.assign(Call, { findOne, findOneAndUpdate });
}
