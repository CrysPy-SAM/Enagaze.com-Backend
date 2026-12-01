import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { User } from "../src/models/user.model.js";
import { getMongoConnectionOptions } from "../src/config/database.js";

const filename = fileURLToPath(import.meta.url);
const legacyFields = [
    { normalizedUsername: null },
    { normalizedUsername: "" },
    { usernameSetupCompleted: null },
    { usernameLastChangedAt: { $exists: false } },
];

async function updateLegacyUser(user, logger) {
    const filter = { _id: user._id, username: user.username ?? null };
    const changes = {};
    if (!user.normalizedUsername && typeof user.username === "string" && user.username.trim()) {
        filter.normalizedUsername = user.normalizedUsername ?? null;
        changes.normalizedUsername = user.username.trim().toLowerCase();
    }
    if (user.usernameSetupCompleted == null) {
        filter.usernameSetupCompleted = null;
        changes.usernameSetupCompleted = true;
    }
    if (user.usernameLastChangedAt === undefined) {
        filter.usernameLastChangedAt = { $exists: false };
        changes.usernameLastChangedAt = null;
    }
    if (!Object.keys(changes).length) return 0;

    // Use the raw snapshot as a compare condition. Mongoose setters could trim
    // a legacy username before matching it, and defaults could hide missing fields.
    const write = async () => (await User.collection.updateOne(filter, { $set: changes })).modifiedCount;
    try {
        return await write();
    } catch (error) {
        if (error.code !== 11000 || !changes.normalizedUsername) throw error;
        changes.normalizedUsername = `${changes.normalizedUsername.slice(0, 14)}_${String(user._id).slice(-4)}`;
        try {
            return await write();
        } catch (fallbackError) {
            if (fallbackError.code !== 11000) throw fallbackError;
            logger.warn(`Unresolved normalized username collision for user ${user._id}; left unchanged.`);
            return 0;
        }
    }
}

export async function backfillLegacyUsers({ logger = console, batchSize = 100 } = {}) {
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 500) {
        throw new Error("Username migration batch size must be an integer from 1 to 500.");
    }

    let after;
    let updatedCount = 0;
    while (true) {
        const batch = await User.find({ $or: legacyFields, ...(after ? { _id: { $gt: after } } : {}) })
            .select("_id username normalizedUsername usernameSetupCompleted usernameLastChangedAt")
            .sort({ _id: 1 }).limit(batchSize).lean();
        if (!batch.length) break;

        for (const user of batch) updatedCount += await updateLegacyUser(user, logger);
        after = batch.at(-1)._id;
    }

    logger.log(`Username backfill completed. Updated ${updatedCount} user documents.`);
    return updatedCount;
}

if (process.argv[1] && path.resolve(process.argv[1]) === filename) {
    dotenv.config({ path: path.join(path.dirname(filename), "../.env"), quiet: true });
    try {
        if (!process.env.MONGO_URI?.trim()) throw new Error("Missing MongoDB configuration");
        await mongoose.connect(process.env.MONGO_URI, getMongoConnectionOptions());
        // Ensure model index initialization has settled before collision-sensitive writes.
        await User.init();
        await backfillLegacyUsers();
    } catch {
        console.error("Username migration failed. Check MongoDB configuration and retry the command.");
        process.exitCode = 1;
    } finally {
        await mongoose.disconnect();
    }
}
