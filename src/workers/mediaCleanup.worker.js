import { getStorageAdapter } from "../services/storage.service.js";
import { deleteRetiredPhoto } from "../services/photoCleanup.service.js";

export async function processMediaCleanupJob(job) {
    const { key, userId } = job.data || {};
    if (!key || typeof key !== "string") throw new Error("Invalid job data: key must be a non-empty string.");
    return deleteRetiredPhoto({ key, userId, adapter: getStorageAdapter() });
}
