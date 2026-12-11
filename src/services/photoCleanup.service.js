import { User } from "../models/user.model.js";

export const PHOTO_UPLOAD_TTL_SECONDS = 300;
const CLEANUP_RETRY_MS = 60_000;
const KEY_PATTERN = /^profile-photos\/([\da-f]{24})\/([a-zA-Z0-9_-][a-zA-Z0-9_.-]*)$/;
const STAGING_KEY_PATTERN = /^profile-photo-uploads\/([\da-f]{24})\/([a-zA-Z0-9_-][a-zA-Z0-9_.-]*)$/;

export function isManagedPhotoKey(key) {
    return typeof key === "string" && KEY_PATTERN.test(key);
}

export function ownsPhotoKey(key, userId) {
    if (typeof key !== "string") return false;
    const owner = KEY_PATTERN.exec(key)?.[1] || STAGING_KEY_PATTERN.exec(key)?.[1];
    return owner === String(userId);
}

export function extractPhotoKey(value) {
    if (typeof value !== "string" || !/^(?:https?:\/\/|\/(?!\/))/i.test(value)) return null;
    try {
        const url = new URL(value, "https://photo.invalid");
        if (url.username || url.password) return null;
        let path = decodeURIComponent(url.pathname);
        // The legacy private media route decodes its already decoded route parameter.
        if (path.includes("/api/v1/users/profile/photo/media/")) path = decodeURIComponent(path);
        const key = path.match(/\/(profile-(?:photos|photo-uploads)\/[^/]+\/[^/]+)$/)?.[1];
        return isManagedPhotoKey(key) || (key && STAGING_KEY_PATTERN.test(key)) ? key : null;
    } catch {
        return null;
    }
}

export function preparePhotoMutation(user, photos, { key, expiresAt, stagingKey } = {}) {
    const previous = [...(user.photos || [])];
    const retained = new Set(photos.map(extractPhotoKey));
    const removed = [...new Set(previous.map(extractPhotoKey))].filter(
        (oldKey) => ownsPhotoKey(oldKey, user._id) && !retained.has(oldKey)
    );
    const initialPhotos = previous.length ? { photos: previous } : {
        $or: [{ photos: [] }, { photos: { $exists: false } }],
    };
    user.$where = {
        ...initialPhotos,
        ...(key ? { "photoCleanup.key": stagingKey ? { $nin: [key, stagingKey] } : { $ne: key }, $expr: { $lt: ["$$NOW", new Date(expiresAt)] } } : {}),
    };
    if (stagingKey && ownsPhotoKey(stagingKey, user._id)) removed.push(stagingKey);
    if (removed.length) {
        if (!user.photoCleanup) user.photoCleanup = [];
        const dueAt = new Date(Math.max(Date.now() + PHOTO_UPLOAD_TTL_SECONDS * 1000, stagingKey ? expiresAt : 0));
        user.photoCleanup.push(...removed.map((oldKey) => ({ key: oldKey, dueAt })));
    }
    user.photos = photos;
    return removed;
}

export async function savePhotoMutation(user) {
    try {
        await user.save();
    } catch (error) {
        if (error.name === "DocumentNotFoundError" || error.name === "VersionError") {
            const conflict = new Error("Photos changed or the upload expired. Refresh and try again.");
            conflict.statusCode = 409;
            throw conflict;
        }
        throw error;
    }
}

export async function retainRejectedUpload(key, userId) {
    if (!ownsPhotoKey(key, userId)) return;
    await User.updateOne({ _id: userId, "photoCleanup.key": { $ne: key } }, {
        $push: { photoCleanup: { key, dueAt: new Date(Date.now() + PHOTO_UPLOAD_TTL_SECONDS * 1000) } },
    });
}

function referencePattern(key) {
    const encoded = [...key].map((character) => {
        const literal = character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return `(?:${literal}|%(?:25)?${character.charCodeAt(0).toString(16)})`;
    }).join("");
    return new RegExp(`(?:/|%(?:25)?2f)${encoded}(?:[?#]|$)`, "i");
}

export async function deleteRetiredPhoto({ key, userId, adapter, now = new Date() }) {
    if (!ownsPhotoKey(key, userId)) return { deleted: false, reason: "unauthorized_key" };
    const intent = { key, dueAt: { $lte: now } };
    if (!(await User.exists({ _id: userId, photoCleanup: { $elemMatch: intent } }).read("primary"))) {
        return { deleted: false, reason: "no_due_intent" };
    }
    if (await User.exists({ photos: referencePattern(key) }).read("primary")) {
        await deferCleanup(userId, key, now);
        return { deleted: false, reason: "referenced" };
    }
    if ((await adapter.deleteObject(key)) !== true) throw new Error("Storage did not confirm photo deletion");
    await User.updateOne({ _id: userId }, { $pull: { photoCleanup: { key } } });
    return { deleted: true, key };
}

export function deferCleanup(userId, key, now = new Date()) {
    return User.updateOne({ _id: userId, "photoCleanup.key": key }, {
        $max: { "photoCleanup.$[item].dueAt": new Date(now.getTime() + CLEANUP_RETRY_MS) },
    }, { arrayFilters: [{ "item.key": key }] });
}

export async function sweepPhotoCleanup(adapter, now = new Date()) {
    const users = await User.find({ "photoCleanup.dueAt": { $lte: now } })
        .select("_id photoCleanup").limit(10).lean();
    for (const user of users) {
        const keys = new Set(user.photoCleanup.filter((item) => item.dueAt <= now).map((item) => item.key));
        for (const key of [...keys].slice(0, 10)) {
            try {
                await deleteRetiredPhoto({ key, userId: user._id, adapter, now });
            } catch {
                await deferCleanup(user._id, key, now);
                console.warn("Profile photo cleanup deferred for retry");
            }
        }
    }
}

export function startPhotoCleanupSweep(getAdapter) {
    let running = false;
    const timer = setInterval(async () => {
        if (running) return;
        running = true;
        try {
            await sweepPhotoCleanup(getAdapter());
        } catch {
            console.warn("Profile photo cleanup sweep failed and will retry");
        } finally {
            running = false;
        }
    }, CLEANUP_RETRY_MS);
    timer.unref();
    return () => clearInterval(timer);
}
