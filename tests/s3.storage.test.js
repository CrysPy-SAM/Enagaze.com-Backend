import { createMockJpegWithExif } from "./helpers/mockImages.js";
import { stripMetadata } from "../src/services/imageValidation.service.js";
import { deleteRetiredPhoto, extractPhotoKey, preparePhotoMutation, savePhotoMutation, sweepPhotoCleanup } from "../src/services/photoCleanup.service.js";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import mongoose from "mongoose";

import { User } from "../src/models/user.model.js";
import {
    validateStorageConfig,
    S3StorageAdapter,
    StorageUnavailableAdapter,
    DevMockStorageAdapter,
    getStorageAdapter,
    setStorageAdapter,
    requestPhotoUploadAuthorization,
    confirmPhotoUpload,
    deleteProfilePhoto,
    createUploadToken,
    verifyUploadToken,
} from "../src/services/storage.service.js";
import {
    generatePresignedPutUrl,
    signS3Request,
    resolveEndpoint,
    uriEncode,
    sha256Hex,
} from "../src/services/s3Signer.service.js";

const publishedKeyFor = (key) => key.slice(0, key.lastIndexOf("/") + 1).replace(/^profile-photo-uploads\//, "profile-photos/") +
    "final-" + sha256Hex(key) + /\.(jpe?g|png|webp)$/i.exec(key)[0];

describe("Prompt 16: Production-Ready S3/R2 Profile Photo Storage Integration Suite", () => {
    const userAliceId = new mongoose.Types.ObjectId("65cb11111111111111111111");
    const userBobId = new mongoose.Types.ObjectId("65cb22222222222222222222");

    it("recognizes staging URLs as managed objects for profile mutation checks", () => {
        const key = `profile-photo-uploads/${userAliceId}/fixture.jpg`;
        assert.equal(extractPhotoKey(`https://photos.engaze.com/${key}`), key);
    });

    let originalEnv;
    let mockAlice;
    let mockBob;

    const validAwsEnv = {
        STORAGE_PROVIDER: "s3",
        STORAGE_BUCKET: "engaze-profile-photos",
        STORAGE_REGION: "us-east-1",
        STORAGE_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
        STORAGE_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        STORAGE_PUBLIC_BASE_URL: "https://photos.engaze.com",
    };

    const validR2Env = {
        STORAGE_PROVIDER: "r2",
        STORAGE_BUCKET: "engaze-r2-photos",
        STORAGE_REGION: "auto",
        STORAGE_ENDPOINT: "https://0123456789abcdef.r2.cloudflarestorage.com",
        STORAGE_ACCESS_KEY_ID: "r2_access_key_123456",
        STORAGE_SECRET_ACCESS_KEY: "r2_secret_key_78901234567",
        STORAGE_PUBLIC_BASE_URL: "https://photos.engaze.com",
    };

    before(() => {
        originalEnv = { ...process.env };
    });

    after(() => {
        process.env = { ...originalEnv };
        setStorageAdapter(null);
    });

    const originalExists = User.exists;
    const originalUpdateOne = User.updateOne;

    async function runDueCleanup(key) {
        const item = mockAlice.photoCleanup.find((intent) => intent.key === key);
        assert.ok(item, "cleanup intent was persisted");
        return deleteRetiredPhoto({
            key, userId: userAliceId, adapter: getStorageAdapter(), now: item.dueAt,
        });
    }

    beforeEach(() => {
        setStorageAdapter(null);
        process.env.JWT_SECRET = "test-jwt-secret-for-s3-integration-minimum-32-chars";

        mockAlice = {
            _id: userAliceId,
            name: "Alice Active",
            photos: ["https://photos.engaze.com/profile-photos/65cb11111111111111111111/existing1.jpg"],
            save: async function () {
                return this;
            },
        };

        mockBob = {
            _id: userBobId,
            name: "Bob Builder",
            photos: ["https://photos.engaze.com/profile-photos/65cb22222222222222222222/existingBob.jpg"],
            save: async function () {
                return this;
            },
        };

        mockAlice.photoCleanup = [];
        mockBob.photoCleanup = [];
        User.exists = (filter) => ({ read: async () => {
            if (filter.photos) {
                return [mockAlice, mockBob].some((user) => user.photos.some((url) => filter.photos.test(url)));
            }
            const { key, dueAt } = filter.photoCleanup.$elemMatch;
            return mockAlice.photoCleanup.some((item) => item.key === key && item.dueAt <= dueAt.$lte);
        } });
        User.updateOne = async (filter, update) => {
            if (update.$push) mockAlice.photoCleanup.push(update.$push.photoCleanup);
            if (update.$pull) {
                mockAlice.photoCleanup = mockAlice.photoCleanup.filter((item) => item.key !== update.$pull.photoCleanup.key);
            }
            if (update.$max) {
                const item = mockAlice.photoCleanup.find((intent) => intent.key === filter["photoCleanup.key"]);
                if (item) item.dueAt = update.$max["photoCleanup.$[item].dueAt"];
            }
        };
        User.findById = async (id) => {
            if (String(id) === String(userAliceId)) return mockAlice;
            if (String(id) === String(userBobId)) return mockBob;
            return null;
        };
    });

    afterEach(() => {
        User.exists = originalExists;
        User.updateOne = originalUpdateOne;
        setStorageAdapter(null);
        process.env = { ...originalEnv };
    });

    describe("Durable photo cleanup", () => {
        const key = `profile-photos/${userAliceId}/test-photo.jpg`;
        const privatePath = `/api/v1/users/profile/photo/media/${encodeURIComponent(key)}`;

        it("extracts the same key from encoded, legacy, CDN and bucket URL paths", () => {
            for (const url of [
                privatePath, `https://api.example.com${privatePath}?v=2`,
                `/api/v1/users/profile/photo/media/${encodeURIComponent(encodeURIComponent(key))}`,
                `/api/v1/users/profile/photo/media/${key}`,
                `https://cdn.example.com/photos/${key}#preview`,
                `https://bucket.s3.amazonaws.com/${key}?signed=fixture`,
            ]) assert.equal(extractPhotoKey(url), key);
            for (const url of [
                "https://cdn.example.com/%zz", `https://outside.example/?key=/${key}`,
                `https://cdn.example.com/${key}/extra`, "file:///private",
            ]) assert.equal(extractPhotoKey(url), null);
        });

        it("recovers a committed intent after dispatch was skipped and retries an S3 false result", async (t) => {
            mockAlice.photos = [privatePath];
            preparePhotoMutation(mockAlice, []);
            await savePhotoMutation(mockAlice);
            t.mock.method(User, "find", () => ({
                select: () => ({ limit: () => ({ lean: async () => [mockAlice] }) }),
            }));
            let attempts = 0;
            const adapter = { deleteObject: async () => ++attempts > 1 };
            const dueAt = mockAlice.photoCleanup[0].dueAt;
            await sweepPhotoCleanup(adapter, new Date(dueAt.getTime() - 1));
            assert.equal(attempts, 0);
            await sweepPhotoCleanup(adapter, dueAt);
            assert.equal(attempts, 1);
            assert.equal(mockAlice.photoCleanup.length, 1);
            await sweepPhotoCleanup(adapter, mockAlice.photoCleanup[0].dueAt);
            assert.equal(attempts, 2);
            assert.equal(mockAlice.photoCleanup.length, 0);
            assert.deepEqual(await deleteRetiredPhoto({ key, userId: userAliceId, adapter }), {
                deleted: false, reason: "no_due_intent",
            });
            assert.equal(attempts, 2);
        });

        it("does not delete an active alias in any user or accept an unowned key", async () => {
            mockAlice.photoCleanup = [{ key, dueAt: new Date(0) }];
            mockBob.photos = [`https://api.example.com${privatePath}`];
            const adapter = { deleteObject: async () => assert.fail("Active photo reached storage deletion") };
            assert.equal((await deleteRetiredPhoto({ key, userId: userAliceId, adapter })).reason, "referenced");
            assert.equal((await deleteRetiredPhoto({ key, userId: userBobId, adapter })).reason, "unauthorized_key");
            assert.equal((await deleteRetiredPhoto({ key, adapter })).reason, "unauthorized_key");
            assert.equal((await deleteRetiredPhoto({
                key: `profile-photos/${userAliceId}/../active.jpg`, userId: userAliceId, adapter,
            })).reason, "unauthorized_key");
        });

        it("atomically saves the photo and intent and rejects a concurrent stale replacement", async (t) => {
            const first = User.hydrate({ _id: userAliceId, name: "Alice Active", username: "alice_active", password: "fixture-password", photos: [privatePath], __v: 0 });
            const second = User.hydrate({ _id: userAliceId, name: "Alice Active", username: "alice_active", password: "fixture-password", photos: [privatePath], __v: 0 });
            const replacement = `https://cdn.example.com/profile-photos/${userAliceId}/replacement.jpg`;
            const other = `https://cdn.example.com/profile-photos/${userAliceId}/other.jpg`;
            preparePhotoMutation(first, [replacement]);
            preparePhotoMutation(second, [other]);
            let stored = { photos: [privatePath], photoCleanup: [] };
            t.mock.method(User.collection, "updateOne", async (filter, update) => {
                if (String(stored.photos) !== String(filter.photos)) return { matchedCount: 0 };
                stored = {
                    photos: update.$set.photos,
                    photoCleanup: [...stored.photoCleanup, ...update.$push.photoCleanup.$each],
                };
                return { matchedCount: 1, modifiedCount: 1 };
            });
            await savePhotoMutation(first);
            await assert.rejects(() => savePhotoMutation(second), { statusCode: 409 });
            assert.deepEqual(stored.photos, [replacement]);
            assert.deepEqual(stored.photoCleanup.map((intent) => intent.key), [key]);
        });
    });

    describe("1. Environment Configuration & Validation", () => {
        it("validates complete AWS S3 configuration successfully", () => {
            const result = validateStorageConfig(validAwsEnv);
            assert.equal(result.valid, true);
            assert.equal(result.config.provider, "s3");
            assert.equal(result.config.bucket, "engaze-profile-photos");
            assert.equal(result.config.region, "us-east-1");
            assert.equal(result.config.accessKeyId, "AKIAIOSFODNN7EXAMPLE");
            assert.equal(result.config.secretAccessKey, "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY");
            assert.equal(result.config.publicBaseUrl, "https://photos.engaze.com");
            assert.equal(result.config.endpoint, null);
            assert.equal(result.config.forcePathStyle, false);
        });

        it("validates complete Cloudflare R2 configuration with custom endpoint successfully", () => {
            const result = validateStorageConfig(validR2Env);
            assert.equal(result.valid, true);
            assert.equal(result.config.provider, "r2");
            assert.equal(result.config.bucket, "engaze-r2-photos");
            assert.equal(result.config.region, "auto");
            assert.equal(result.config.endpoint, "https://0123456789abcdef.r2.cloudflarestorage.com");
            assert.equal(result.config.forcePathStyle, true);
        });

        it("supports provider-specific fallback variable names (AWS_S3_BUCKET, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY)", () => {
            const fallbackEnv = {
                STORAGE_PROVIDER: "s3",
                AWS_S3_BUCKET: "fallback-aws-bucket",
                AWS_REGION: "eu-west-1",
                AWS_ACCESS_KEY_ID: "AWS_ACCESS_KEY_XYZ",
                AWS_SECRET_ACCESS_KEY: "AWS_SECRET_KEY_12345678",
                AWS_S3_PUBLIC_URL: "https://cdn.engaze.com",
            };
            const result = validateStorageConfig(fallbackEnv);
            assert.equal(result.valid, true);
            assert.equal(result.config.bucket, "fallback-aws-bucket");
            assert.equal(result.config.region, "eu-west-1");
            assert.equal(result.config.publicBaseUrl, "https://cdn.engaze.com");
        });

        it("fails validation when STORAGE_PROVIDER is missing or unsupported", () => {
            const result = validateStorageConfig({ ...validAwsEnv, STORAGE_PROVIDER: "local_disk" });
            assert.equal(result.valid, false);
            assert.ok(result.reason.includes("STORAGE_PROVIDER is not set to 's3' or 'r2'"));
        });

        it("fails validation when storage bucket is missing or empty", () => {
            const result = validateStorageConfig({ ...validAwsEnv, STORAGE_BUCKET: "" });
            assert.equal(result.valid, false);
            assert.ok(result.reason.includes("Missing required storage bucket configuration"));
        });

        it("fails validation when storage access key is missing or too short", () => {
            const result = validateStorageConfig({ ...validAwsEnv, STORAGE_ACCESS_KEY_ID: "abc" });
            assert.equal(result.valid, false);
            assert.ok(result.reason.includes("Missing or invalid storage access key ID"));
        });

        it("fails validation when storage secret key is missing or too short", () => {
            const result = validateStorageConfig({ ...validAwsEnv, STORAGE_SECRET_ACCESS_KEY: "short" });
            assert.equal(result.valid, false);
            assert.ok(result.reason.includes("Missing or invalid storage secret access key"));
        });

        it("fails validation when publicBaseUrl is missing or not an HTTP/HTTPS URL", () => {
            const result = validateStorageConfig({ ...validAwsEnv, STORAGE_PUBLIC_BASE_URL: "ftp://photos.com" });
            assert.equal(result.valid, false);
            assert.ok(result.reason.includes("public delivery base URL"));
        });

        it("validation failure messages never print secret keys or credentials", () => {
            const badEnv = {
                STORAGE_PROVIDER: "s3",
                STORAGE_BUCKET: "",
                STORAGE_ACCESS_KEY_ID: "MY_CONFIDENTIAL_KEY_ID",
                STORAGE_SECRET_ACCESS_KEY: "SUPER_SECRET_VALUE_DO_NOT_LEAK",
                STORAGE_PUBLIC_BASE_URL: "https://photos.engaze.com",
            };
            const result = validateStorageConfig(badEnv);
            assert.equal(result.valid, false);
            assert.equal(result.reason.includes("SUPER_SECRET_VALUE_DO_NOT_LEAK"), false);
            assert.equal(result.reason.includes("MY_CONFIDENTIAL_KEY_ID"), false);
        });
    });

    describe("2. Fail-Closed Behavior in Production & Unconfigured State", () => {
        it("returns StorageUnavailableAdapter in production when storage configuration is missing", () => {
            delete process.env.STORAGE_PROVIDER;
            delete process.env.STORAGE_BUCKET;
            process.env.NODE_ENV = "production";

            const adapter = getStorageAdapter();
            assert.equal(adapter.name, "unavailable");
        });

        it("never returns DevMockStorageAdapter in production under any circumstances", () => {
            process.env.NODE_ENV = "production";
            process.env.STORAGE_PROVIDER = "mock"; // Attempted dev bypass

            const adapter = getStorageAdapter();
            assert.notEqual(adapter.name, "mock");
            assert.equal(adapter.name, "unavailable");
        });

        it("StorageUnavailableAdapter rejects presigned upload request with 503 STORAGE_UNAVAILABLE", async () => {
            const unavailable = new StorageUnavailableAdapter("Missing S3 credentials");
            setStorageAdapter(unavailable);

            await assert.rejects(
                async () => {
                    await requestPhotoUploadAuthorization(mockAlice, {
                        filename: "test.jpg",
                        contentType: "image/jpeg",
                        fileSize: 1024 * 100,
                    });
                },
                (err) => {
                    assert.equal(err.statusCode, 503);
                    assert.equal(err.code, "STORAGE_UNAVAILABLE");
                    assert.ok(err.message.includes("temporarily unavailable"));
                    return true;
                }
            );
        });

        it("StorageUnavailableAdapter rejects upload confirmation with 503 STORAGE_UNAVAILABLE", async () => {
            const unavailable = new StorageUnavailableAdapter("Missing S3 credentials");
            setStorageAdapter(unavailable);

            const uploadToken = createUploadToken({
                userId: userAliceId,
                key: "profile-photos/65cb11111111111111111111/photo.jpg",
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
            });

            await assert.rejects(
                async () => {
                    await confirmPhotoUpload(userAliceId, {
                        key: "profile-photos/65cb11111111111111111111/photo.jpg",
                        uploadToken,
                    });
                },
                (err) => {
                    assert.equal(err.statusCode, 503);
                    assert.equal(err.code, "STORAGE_UNAVAILABLE");
                    return true;
                }
            );
        });
    });

    describe("3. Presigned Upload URL Generation & SigV4 Signing", () => {
        let s3Adapter;

        beforeEach(() => {
            const validation = validateStorageConfig(validAwsEnv);
            s3Adapter = new S3StorageAdapter(validation.config);
            setStorageAdapter(s3Adapter);
        });

        it("generates presigned upload URL with valid SigV4 parameters and permanent public URL", async () => {
            const authResult = await requestPhotoUploadAuthorization(mockAlice, {
                filename: "selfie.jpg",
                contentType: "image/jpeg",
                fileSize: 1024 * 500,
            });

            assert.equal(authResult.provider, "s3");
            assert.ok(authResult.uploadUrl.startsWith("https://engaze-profile-photos.s3.amazonaws.com/profile-photo-uploads/"));
            assert.ok(authResult.uploadUrl.includes("X-Amz-Algorithm=AWS4-HMAC-SHA256"));
            assert.ok(authResult.uploadUrl.includes("X-Amz-Credential="));
            assert.ok(authResult.uploadUrl.includes("X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost"));
            assert.ok(authResult.uploadUrl.includes("X-Amz-Signature="));
            assert.ok(authResult.uploadUrl.includes("X-Amz-Expires=300"));

            // Permanent public delivery URL uses configured CDN, not expiring presigned query string
            assert.ok(authResult.publicUrl.startsWith("https://photos.engaze.com/profile-photos/"));
            assert.equal(authResult.publicUrl.includes("X-Amz-Signature"), false);

            // Server-issued HMAC token is attached
            assert.ok(authResult.uploadToken);
            const verified = verifyUploadToken(authResult.uploadToken, userAliceId, authResult.key);
            assert.equal(verified.userId, String(userAliceId));
            assert.equal(verified.key, authResult.key);
            assert.equal(verified.expectedMime, "image/jpeg");
        });

        it("Cloudflare R2 adapter generates path-style presigned URL targeted to R2 endpoint", async () => {
            const r2Validation = validateStorageConfig(validR2Env);
            const r2Adapter = new S3StorageAdapter(r2Validation.config);
            setStorageAdapter(r2Adapter);

            const authResult = await requestPhotoUploadAuthorization(mockAlice, {
                filename: "avatar.png",
                contentType: "image/png",
                fileSize: 1024 * 300,
            });

            assert.equal(authResult.provider, "r2");
            assert.ok(authResult.uploadUrl.startsWith("https://0123456789abcdef.r2.cloudflarestorage.com/engaze-r2-photos/profile-photo-uploads/"));
            assert.equal(new URL(authResult.uploadUrl).searchParams.get("X-Amz-SignedHeaders"), "content-length;content-type;host");
            assert.ok(authResult.uploadUrl.includes("X-Amz-Algorithm=AWS4-HMAC-SHA256"));
            assert.ok(authResult.uploadUrl.includes("auto%2Fs3%2Faws4_request"));
            assert.ok(authResult.publicUrl.startsWith("https://photos.engaze.com/profile-photos/"));
        });

        it("includes the exact content length in the upload signature", () => {
            const options = {
                config: s3Adapter.config,
                key: "profile-photo-uploads/fixture/test.jpg",
                contentType: "image/jpeg",
                date: new Date("2026-01-01T00:00:00Z"),
            };
            const signature = (contentLength) => new URL(generatePresignedPutUrl({
                ...options, contentLength,
            })).searchParams.get("X-Amz-Signature");
            assert.notEqual(signature(128), signature(129));
            assert.throws(() => signature(128.5), /invalid content length/);
        });

        it("rejects unauthorized MIME types before generating presigned URL", async () => {
            await assert.rejects(
                async () => {
                    await requestPhotoUploadAuthorization(mockAlice, {
                        filename: "malicious.exe",
                        contentType: "application/x-msdownload",
                        fileSize: 1024,
                    });
                },
                (err) => {
                    assert.ok(err.message.includes("Invalid or unsupported content type"));
                    return true;
                }
            );
        });

        it("rejects files exceeding MAX_PHOTO_BYTES before generating presigned URL", async () => {
            await assert.rejects(
                async () => {
                    await requestPhotoUploadAuthorization(mockAlice, {
                        filename: "giant.jpg",
                        contentType: "image/jpeg",
                        fileSize: 10 * 1024 * 1024, // 10MB > 5MB limit
                    });
                },
                (err) => {
                    assert.ok(err.message.includes("exceeds maximum allowed limit"));
                    return true;
                }
            );
        });
    });

    describe("4. Upload Confirmation & Server-Authoritative Metadata Checks", () => {
        it("confirms upload and updates profile when object exists and matches token metadata", async () => {
            const key = `profile-photos/${userAliceId}/photo1.jpg`;
            const uploadToken = createUploadToken({
                userId: userAliceId,
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
            });

            // Mock S3 REST HEAD returning 200 with 150KB image/jpeg
            const mockFetch = async (url, options) => {
                if (options.method === "PUT") return { status: 200 };
                if (options.method === "GET") {
                    return { status: 200, arrayBuffer: async () => stripMetadata(createMockJpegWithExif(), "image/jpeg") };
                }
                if (options.method === "HEAD") {
                    return {
                        status: 200,
                        headers: new Map([
                            ["content-length", "153600"],
                            ["content-type", "image/jpeg"],
                            ["etag", '"abc123etag"'],
                        ]),
                    };
                }
                return { status: 404 };
            };

            const s3Adapter = new S3StorageAdapter(validateStorageConfig(validAwsEnv).config, { fetchFn: mockFetch });
            setStorageAdapter(s3Adapter);

            const result = await confirmPhotoUpload(userAliceId, { key, uploadToken });
            assert.equal(result.success, true);
            assert.equal(result.publicUrl, `https://photos.engaze.com/${publishedKeyFor(key)}`);
            assert.ok(result.photos.includes(`https://photos.engaze.com/${publishedKeyFor(key)}`));
        });

        it("keeps the published object unchanged after the upload key is overwritten", async () => {
            const objects = new Map();
            let failFirstAcknowledgement = true;
            const adapter = new S3StorageAdapter(validateStorageConfig(validAwsEnv).config, {
                fetchFn: async (url, options) => {
                    const key = decodeURIComponent(new URL(url).pathname.slice(1));
                    if (options.method === "PUT") {
                        assert.equal(options.headers["if-none-match"], "*");
                        if (objects.has(key)) return { status: 412 };
                        objects.set(key, Buffer.from(options.body));
                        if (failFirstAcknowledgement) { failFirstAcknowledgement = false; throw new Error("Lost response"); }
                        return { status: 200 };
                    }
                    const buffer = objects.get(key);
                    if (!buffer) return { status: 404 };
                    return {
                        status: 200,
                        headers: new Map([["content-length", String(buffer.length)], ["content-type", "image/jpeg"]]),
                        arrayBuffer: async () => buffer,
                    };
                },
            });
            setStorageAdapter(adapter);
            const auth = await requestPhotoUploadAuthorization(mockAlice, { contentType: "image/jpeg", fileSize: 128 });
            const uploadKey = decodeURIComponent(new URL(auth.uploadUrl).pathname.slice(1));
            assert.equal(uploadKey, auth.key);
            const finalized = publishedKeyFor(uploadKey);
            assert.notEqual(uploadKey, finalized);
            const fixture = createMockJpegWithExif();
            objects.set(uploadKey, fixture);
            const input = { key: uploadKey, uploadToken: auth.uploadToken };
            const first = await confirmPhotoUpload(userAliceId, input);
            assert.equal(first.publicUrl, auth.publicUrl);
            assert.deepEqual(objects.get(finalized), stripMetadata(fixture, "image/jpeg"));
            assert.ok(mockAlice.photoCleanup.some(intent => intent.key === uploadKey));

            // Model another valid write to the upload capability's original key.
            objects.set(uploadKey, Buffer.from("replacement fixture"));
            const retry = await confirmPhotoUpload(userAliceId, input);
            assert.deepEqual(retry.photos, first.photos);
            assert.deepEqual(objects.get(finalized), stripMetadata(fixture, "image/jpeg"));

            // Simulate the snapshot of another confirmation already winning the final PUT.
            const competing = await requestPhotoUploadAuthorization(mockAlice, { contentType: "image/jpeg", fileSize: 128 });
            const winningKey = publishedKeyFor(competing.key);
            const winningBytes = Buffer.from(stripMetadata(fixture, "image/jpeg"));
            winningBytes[winningBytes.length - 3] = 1;
            objects.set(competing.key, fixture);
            objects.set(winningKey, winningBytes);
            await assert.rejects(
                confirmPhotoUpload(userAliceId, { key: competing.key, uploadToken: competing.uploadToken }),
                { statusCode: 503 },
            );
            assert.deepEqual(objects.get(winningKey), winningBytes);
            assert.deepEqual(mockAlice.photos, first.photos);
        });

        it("does not publish an object when metadata exists but GET cannot verify its bytes", async () => {
            const key = "profile-photos/" + userAliceId + "/transient-read.jpg";
            const uploadToken = createUploadToken({ userId: userAliceId, key, expectedMime: "image/jpeg", maxSizeBytes: 1024 });
            const previous = [...mockAlice.photos];
            let available = false;
            const adapter = new S3StorageAdapter(validateStorageConfig(validAwsEnv).config, {
                fetchFn: async (_url, { method }) => method === "HEAD"
                    ? { status: 200, headers: new Map([["content-length", "128"], ["content-type", "image/jpeg"]]) }
                    : available
                        ? { status: 200, arrayBuffer: async () => stripMetadata(createMockJpegWithExif(), "image/jpeg") }
                        : { status: 503 },
            });
            setStorageAdapter(adapter);
            await assert.rejects(confirmPhotoUpload(userAliceId, { key, uploadToken }), { statusCode: 503 });
            assert.deepEqual(mockAlice.photos, previous);
            available = true;
            assert.equal((await confirmPhotoUpload(userAliceId, { key, uploadToken })).success, true);
        });

        it("cancels an S3 read that exceeds its byte budget", async () => {
            let cancelled = false;
            const adapter = new S3StorageAdapter(validateStorageConfig(validAwsEnv).config, {
                fetchFn: async () => ({
                    status: 200,
                    body: new ReadableStream({
                        pull(controller) { controller.enqueue(new Uint8Array(9)); },
                        cancel() { cancelled = true; },
                    }),
                }),
            });
            await assert.rejects(adapter.getObject("profile-photos/fixture/photo.jpg", 8), { statusCode: 413 });
            assert.equal(cancelled, true);
        });

        it("rejects confirmation with 400 when object does not exist in storage", async () => {
            const key = `profile-photos/${userAliceId}/nonexistent.jpg`;
            const uploadToken = createUploadToken({
                userId: userAliceId,
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
            });

            // Mock S3 HEAD returning 404 Not Found
            const mockFetch = async () => ({ status: 404, headers: new Map() });
            const s3Adapter = new S3StorageAdapter(validateStorageConfig(validAwsEnv).config, { fetchFn: mockFetch });
            setStorageAdapter(s3Adapter);

            await assert.rejects(
                async () => {
                    await confirmPhotoUpload(userAliceId, { key, uploadToken });
                },
                (err) => {
                    assert.equal(err.statusCode, 400);
                    assert.ok(err.message.includes("Uploaded photo not found in storage"));
                    return true;
                }
            );
        });

        it("rejects oversized object, deletes it from S3, and leaves existing photos intact", async () => {
            const key = `profile-photos/${userAliceId}/oversized.jpg`;
            const uploadToken = createUploadToken({
                userId: userAliceId,
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
            });

            let deleteCalledWith = null;

            // Mock S3 HEAD returning 8MB (exceeds 5MB limit)
            const mockFetch = async (url, options) => {
                if (options.method === "HEAD") {
                    return {
                        status: 200,
                        headers: new Map([
                            ["content-length", String(8 * 1024 * 1024)],
                            ["content-type", "image/jpeg"],
                        ]),
                    };
                }
                if (options.method === "DELETE") {
                    deleteCalledWith = url;
                    return { status: 204 };
                }
                return { status: 404 };
            };

            const s3Adapter = new S3StorageAdapter(validateStorageConfig(validAwsEnv).config, { fetchFn: mockFetch });
            setStorageAdapter(s3Adapter);

            const initialAlicePhotos = [...mockAlice.photos];

            await assert.rejects(
                async () => {
                    await confirmPhotoUpload(userAliceId, { key, uploadToken });
                },
                (err) => {
                    assert.equal(err.statusCode, 400);
                    assert.ok(err.message.includes("exceeds maximum allowed limit"));
                    return true;
                }
            );

            // Verified: Oversized object was deleted from S3
            await runDueCleanup(key);
            assert.ok(deleteCalledWith && deleteCalledWith.includes(key));
            // Verified: Existing profile photos remain preserved
            assert.deepEqual(mockAlice.photos, initialAlicePhotos);
        });

        it("rejects mismatched content-type, deletes it from S3, and leaves existing photos intact", async () => {
            const key = `profile-photos/${userAliceId}/fake-jpeg.png`;
            const uploadToken = createUploadToken({
                userId: userAliceId,
                key,
                expectedMime: "image/jpeg", // Authorized for JPEG
                maxSizeBytes: 5 * 1024 * 1024,
            });

            let deleteCalledWith = null;

            // Mock S3 HEAD returning image/png instead of expected image/jpeg
            const mockFetch = async (url, options) => {
                if (options.method === "HEAD") {
                    return {
                        status: 200,
                        headers: new Map([
                            ["content-length", "204800"],
                            ["content-type", "image/png"],
                        ]),
                    };
                }
                if (options.method === "DELETE") {
                    deleteCalledWith = url;
                    return { status: 204 };
                }
                return { status: 404 };
            };

            const s3Adapter = new S3StorageAdapter(validateStorageConfig(validAwsEnv).config, { fetchFn: mockFetch });
            setStorageAdapter(s3Adapter);

            const initialAlicePhotos = [...mockAlice.photos];

            await assert.rejects(
                async () => {
                    await confirmPhotoUpload(userAliceId, { key, uploadToken });
                },
                (err) => {
                    assert.equal(err.statusCode, 400);
                    assert.ok(err.message.includes("does not match authorized content type"));
                    return true;
                }
            );

            await runDueCleanup(key);

            assert.ok(deleteCalledWith && deleteCalledWith.includes(key));
            assert.deepEqual(mockAlice.photos, initialAlicePhotos);
        });
    });

    describe("5. Authorization & Cross-Account Protection", () => {
        it("rejects confirmation when User Bob attempts to confirm User Alice's upload token", async () => {
            const key = `profile-photos/${userAliceId}/alice.jpg`;
            const aliceToken = createUploadToken({
                userId: userAliceId,
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
            });

            await assert.rejects(
                async () => {
                    // Bob attempts to confirm Alice's token
                    await confirmPhotoUpload(userBobId, { key, uploadToken: aliceToken });
                },
                (err) => {
                    assert.ok(err.message.includes("Upload token is not authorized for this user account"));
                    return true;
                }
            );
        });

        it("rejects confirmation when upload token was tampered with", async () => {
            const key = `profile-photos/${userAliceId}/alice.jpg`;
            const validToken = createUploadToken({
                userId: userAliceId,
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
            });

            const tamperedToken = validToken.slice(0, -5) + "abcde";

            await assert.rejects(
                async () => {
                    await confirmPhotoUpload(userAliceId, { key, uploadToken: tamperedToken });
                },
                (err) => {
                    assert.ok(err.message.includes("Invalid upload authorization token signature"));
                    return true;
                }
            );
        });

        it("rejects confirmation when upload token has expired", async () => {
            const key = `profile-photos/${userAliceId}/alice.jpg`;
            const expiredToken = createUploadToken({
                userId: userAliceId,
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
                expiresAt: Date.now() - 1000, // Expired 1 second ago
            });

            await assert.rejects(
                async () => {
                    await confirmPhotoUpload(userAliceId, { key, uploadToken: expiredToken });
                },
                (err) => {
                    assert.ok(err.message.includes("Upload authorization token has expired"));
                    return true;
                }
            );
        });

        it("rejects confirmation when token targetIndex does not match request targetIndex", async () => {
            const key = `profile-photos/${userAliceId}/alice.jpg`;
            const slotBoundToken = createUploadToken({
                userId: userAliceId,
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
                targetIndex: 0, // Bound strictly to slot 0
            });

            await assert.rejects(
                async () => {
                    await confirmPhotoUpload(userAliceId, {
                        key,
                        uploadToken: slotBoundToken,
                        targetIndex: 2, // Requesting slot 2
                    });
                },
                (err) => {
                    assert.equal(err.statusCode, 400);
                    assert.ok(err.message.includes("Upload token is bound to a different photo slot"));
                    return true;
                }
            );
        });
    });

    describe("6. Safe Photo Replacement & Cleanup Resilience", () => {
        it("cleans up replaced photo from S3 only AFTER database save succeeds", async () => {
            const oldPhotoUrl = "https://photos.engaze.com/profile-photos/65cb11111111111111111111/oldPhoto.jpg";
            mockAlice.photos = [oldPhotoUrl];

            const newKey = `profile-photos/${userAliceId}/newPhoto.jpg`;
            const uploadToken = createUploadToken({
                userId: userAliceId,
                key: newKey,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
                targetIndex: 0,
            });

            let deletedKey = null;

            const mockFetch = async (url, options) => {
                if (options.method === "PUT") return { status: 200 };
                if (options.method === "GET") {
                    return { status: 200, arrayBuffer: async () => stripMetadata(createMockJpegWithExif(), "image/jpeg") };
                }
                if (options.method === "HEAD") {
                    return {
                        status: 200,
                        headers: new Map([
                            ["content-length", "100000"],
                            ["content-type", "image/jpeg"],
                        ]),
                    };
                }
                if (options.method === "DELETE") {
                    deletedKey = url;
                    return { status: 204 };
                }
                return { status: 404 };
            };

            const s3Adapter = new S3StorageAdapter(validateStorageConfig(validAwsEnv).config, { fetchFn: mockFetch });
            setStorageAdapter(s3Adapter);

            const result = await confirmPhotoUpload(userAliceId, { key: newKey, uploadToken, targetIndex: 0 });
            assert.equal(result.success, true);
            assert.equal(mockAlice.photos[0], `https://photos.engaze.com/${publishedKeyFor(newKey)}`);

            await runDueCleanup(`profile-photos/${userAliceId}/oldPhoto.jpg`);
            // Old photo was deleted from S3
            assert.ok(deletedKey && deletedKey.includes("oldPhoto.jpg"));
        });

        it("leaves uploaded bytes available if database save fails", async () => {
            const oldPhotoUrl = "https://photos.engaze.com/profile-photos/65cb11111111111111111111/oldPhoto.jpg";
            mockAlice.photos = [oldPhotoUrl];
            mockAlice.save = async () => {
                throw new Error("Simulated MongoDB write error");
            };

            const newKey = `profile-photos/${userAliceId}/newPhoto.jpg`;
            const uploadToken = createUploadToken({
                userId: userAliceId,
                key: newKey,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
                targetIndex: 0,
            });

            let deletedKey = null;

            const mockFetch = async (url, options) => {
                if (options.method === "PUT") return { status: 200 };
                if (options.method === "GET") {
                    return { status: 200, arrayBuffer: async () => stripMetadata(createMockJpegWithExif(), "image/jpeg") };
                }
                if (options.method === "HEAD") {
                    return {
                        status: 200,
                        headers: new Map([
                            ["content-length", "100000"],
                            ["content-type", "image/jpeg"],
                        ]),
                    };
                }
                if (options.method === "DELETE") {
                    deletedKey = url;
                    return { status: 204 };
                }
                return { status: 404 };
            };

            const s3Adapter = new S3StorageAdapter(validateStorageConfig(validAwsEnv).config, { fetchFn: mockFetch });
            setStorageAdapter(s3Adapter);

            await assert.rejects(
                async () => {
                    await confirmPhotoUpload(userAliceId, { key: newKey, uploadToken, targetIndex: 0 });
                },
                (err) => {
                    assert.ok(err.message.includes("Simulated MongoDB write error"));
                    return true;
                }
            );

            assert.equal(deletedKey, null);
        });

        it("deleteProfilePhoto removes photo from user doc and deletes object from S3", async () => {
            const photoUrl = `https://photos.engaze.com/profile-photos/${userAliceId}/todelete.jpg`;
            mockAlice.photos = [photoUrl];

            let deletedUrl = null;
            const mockFetch = async (url, options) => {
                if (options.method === "DELETE") {
                    deletedUrl = url;
                    return { status: 204 };
                }
                return { status: 200 };
            };

            const s3Adapter = new S3StorageAdapter(validateStorageConfig(validAwsEnv).config, { fetchFn: mockFetch });
            setStorageAdapter(s3Adapter);

            const result = await deleteProfilePhoto(userAliceId, 0);
            assert.equal(result.success, true);
            assert.equal(result.photos.length, 0);
            await runDueCleanup(`profile-photos/${userAliceId}/todelete.jpg`);
            assert.ok(deletedUrl && deletedUrl.includes("todelete.jpg"));
        });

        it("deleteProfilePhoto prevents deleting photos belonging to a different user account", async () => {
            // Suppose photo URL contains another user's key
            const foreignPhotoUrl = `https://photos.engaze.com/profile-photos/${userBobId}/bobsPhoto.jpg`;
            mockAlice.photos = [foreignPhotoUrl];

            let deleteCalled = false;
            const mockFetch = async () => {
                deleteCalled = true;
                return { status: 204 };
            };

            const s3Adapter = new S3StorageAdapter(validateStorageConfig(validAwsEnv).config, { fetchFn: mockFetch });
            setStorageAdapter(s3Adapter);

            const result = await deleteProfilePhoto(userAliceId, 0);
            assert.equal(result.success, true);
            // S3 delete was blocked by security prefix check (key must match profile-photos/${userId}/)
            assert.equal(deleteCalled, false);
        });
    });

    describe("7. S3 Provider Errors & Sanitized Responses", () => {
        it("returns sanitized 503 error when S3 returns 403 Forbidden without disclosing secrets", async () => {
            const key = `profile-photos/${userAliceId}/forbidden.jpg`;
            const uploadToken = createUploadToken({
                userId: userAliceId,
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
            });

            // Mock S3 HEAD returning 403 Access Denied
            const mockFetch = async () => ({ status: 403, headers: new Map() });
            const s3Adapter = new S3StorageAdapter(validateStorageConfig(validAwsEnv).config, { fetchFn: mockFetch });
            setStorageAdapter(s3Adapter);

            await assert.rejects(
                async () => {
                    await confirmPhotoUpload(userAliceId, { key, uploadToken });
                },
                (err) => {
                    assert.equal(err.statusCode, 503);
                    assert.equal(err.code, "STORAGE_UNAVAILABLE");
                    assert.ok(err.message.includes("Storage provider access denied"));
                    // Verified: No secrets or credentials in error message
                    assert.equal(err.message.includes("AKIA"), false);
                    assert.equal(err.message.includes("Secret"), false);
                    return true;
                }
            );
        });

        it("handles network failure gracefully during objectExists with 503 STORAGE_UNAVAILABLE", async () => {
            const mockFetch = async () => {
                throw new Error("getaddrinfo ENOTFOUND engaze-profile-photos.s3.amazonaws.com");
            };
            const s3Adapter = new S3StorageAdapter(validateStorageConfig(validAwsEnv).config, { fetchFn: mockFetch });

            await assert.rejects(
                async () => {
                    await s3Adapter.objectExists("profile-photos/u1/photo.jpg");
                },
                (err) => {
                    assert.equal(err.statusCode, 503);
                    assert.equal(err.code, "STORAGE_UNAVAILABLE");
                    return true;
                }
            );
        });
    });

    describe("8. Private S3 Bucket Support & Media URL Resolution", () => {
        const privateS3Env = {
            STORAGE_PROVIDER: "s3",
            STORAGE_BUCKET: "engaze-profile-photos-unique",
            STORAGE_REGION: "ap-southeast-2",
            STORAGE_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
            STORAGE_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            // Notice: STORAGE_PUBLIC_BASE_URL is intentionally omitted
        };

        it("validates private S3 configuration without STORAGE_PUBLIC_BASE_URL", () => {
            const result = validateStorageConfig(privateS3Env);
            assert.equal(result.valid, true);
            assert.equal(result.config.isPrivate, true);
            assert.equal(result.config.publicBaseUrl, null);
            assert.equal(result.config.region, "ap-southeast-2");
            assert.equal(result.config.bucket, "engaze-profile-photos-unique");
        });

        it("generates presigned download GET URL with SigV4 authentication parameters", async () => {
            const config = validateStorageConfig(privateS3Env).config;
            const adapter = new S3StorageAdapter(config);
            const downloadUrl = await adapter.getPresignedDownloadUrl("profile-photos/alice/pic.jpg", 600);

            assert.ok(downloadUrl.startsWith("https://engaze-profile-photos-unique.s3.ap-southeast-2.amazonaws.com/profile-photos/alice/pic.jpg?"));
            const parsed = new URL(downloadUrl);
            assert.equal(parsed.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
            assert.ok(parsed.searchParams.get("X-Amz-Credential").includes("ap-southeast-2/s3/aws4_request"));
            assert.equal(parsed.searchParams.get("X-Amz-Expires"), "600");
            assert.ok(parsed.searchParams.get("X-Amz-Signature"));
        });

        it("confirms photo upload in private mode and stores backend media path in user profile", async () => {
            const key = `profile-photos/${userAliceId}/avatar.jpg`;
            const uploadToken = createUploadToken({
                userId: userAliceId,
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
            });

            const headersMap = new Map();
            headersMap.set("content-type", "image/jpeg");
            headersMap.set("content-length", "2048");

            const mockFetch = async (url, opts) => {
                if (opts.method === "PUT") return { status: 200 };
                if (opts.method === "GET") {
                    return { status: 200, arrayBuffer: async () => stripMetadata(createMockJpegWithExif(), "image/jpeg") };
                }
                if (opts?.method === "HEAD") {
                    return {
                        status: 200,
                        headers: {
                            get: (h) => headersMap.get(h.toLowerCase()),
                        },
                    };
                }
                return { status: 200, headers: { get: () => null } };
            };

            const config = validateStorageConfig(privateS3Env).config;
            const adapter = new S3StorageAdapter(config, { fetchFn: mockFetch });
            setStorageAdapter(adapter);

            const result = await confirmPhotoUpload(userAliceId, { key, uploadToken });
            assert.equal(result.success, true);
            const expectedUrl = `/api/v1/users/profile/photo/media/${encodeURIComponent(publishedKeyFor(key))}`;
            assert.equal(result.publicUrl, expectedUrl);
            assert.ok(mockAlice.photos.includes(expectedUrl));
        });

        it("cleans up previous private-mode photo key from S3 when photo is replaced", async () => {
            const oldKey = `profile-photos/${userAliceId}/old_private.jpg`;
            mockAlice.photos = [`/api/v1/users/profile/photo/media/${encodeURIComponent(oldKey)}`];

            const newKey = `profile-photos/${userAliceId}/new_private.jpg`;
            const uploadToken = createUploadToken({
                userId: userAliceId,
                key: newKey,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
            });

            const deletedKeys = [];
            const mockFetch = async (url, opts) => {
                if (opts.method === "PUT") return { status: 200 };
                if (opts.method === "GET") {
                    return { status: 200, arrayBuffer: async () => stripMetadata(createMockJpegWithExif(), "image/jpeg") };
                }
                if (opts?.method === "HEAD") {
                    return {
                        status: 200,
                        headers: {
                            get: (h) => (h.toLowerCase() === "content-type" ? "image/jpeg" : "2048"),
                        },
                    };
                }
                if (opts?.method === "DELETE") {
                    deletedKeys.push(url);
                    return { status: 204, headers: { get: () => null } };
                }
                return { status: 200, headers: { get: () => null } };
            };

            const config = validateStorageConfig(privateS3Env).config;
            const adapter = new S3StorageAdapter(config, { fetchFn: mockFetch });
            setStorageAdapter(adapter);

            const result = await confirmPhotoUpload(userAliceId, { key: newKey, uploadToken, targetIndex: 0 });
            assert.equal(result.success, true);
            await runDueCleanup(oldKey);
            assert.equal(deletedKeys.length, 1);
            assert.ok(deletedKeys[0].includes("old_private.jpg"));
        });
    });

    describe("9. Upload Token Security & Signing Secret Failsafe", () => {
        let envBackup;

        beforeEach(() => {
            envBackup = {
                NODE_ENV: process.env.NODE_ENV,
                JWT_SECRET: process.env.JWT_SECRET,
            };
        });

        afterEach(() => {
            if (envBackup.NODE_ENV !== undefined) {
                process.env.NODE_ENV = envBackup.NODE_ENV;
            } else {
                delete process.env.NODE_ENV;
            }
            if (envBackup.JWT_SECRET !== undefined) {
                process.env.JWT_SECRET = envBackup.JWT_SECRET;
            } else {
                delete process.env.JWT_SECRET;
            }
        });

        it("creates an upload token with valid configuration and correct structure", () => {
            process.env.NODE_ENV = "test";
            process.env.JWT_SECRET = "secure_test_signing_key_for_storage_tokens_2026";

            const key = `profile-photos/${userAliceId}/avatar.jpg`;
            const token = createUploadToken({
                userId: userAliceId,
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
                targetIndex: 0,
            });

            assert.equal(typeof token, "string");
            const parts = token.split(".");
            assert.equal(parts.length, 2, "Token must be composed of serialized payload and HMAC signature separated by a dot");

            const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
            assert.equal(payload.userId, String(userAliceId));
            assert.equal(payload.key, key);
            assert.equal(payload.expectedMime, "image/jpeg");
            assert.equal(payload.maxSizeBytes, 5 * 1024 * 1024);
            assert.equal(payload.targetIndex, 0);
            assert.ok(payload.expiresAt > Date.now());
        });

        it("successfully verifies a valid upload token and decodes claims", () => {
            process.env.NODE_ENV = "test";
            process.env.JWT_SECRET = "secure_test_signing_key_for_storage_tokens_2026";

            const key = `profile-photos/${userAliceId}/avatar.jpg`;
            const token = createUploadToken({
                userId: userAliceId,
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
            });

            const verified = verifyUploadToken(token, userAliceId, key);
            assert.equal(verified.userId, String(userAliceId));
            assert.equal(verified.key, key);
            assert.equal(verified.expectedMime, "image/jpeg");
        });

        it("rejects invalid, tampered, or malformed tokens", () => {
            process.env.NODE_ENV = "test";
            process.env.JWT_SECRET = "secure_test_signing_key_for_storage_tokens_2026";

            const key = `profile-photos/${userAliceId}/avatar.jpg`;
            const validToken = createUploadToken({
                userId: userAliceId,
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
            });

            // Missing token
            assert.throws(
                () => verifyUploadToken(null, userAliceId, key),
                /Missing upload authorization token/
            );

            // Malformed token (missing dot)
            assert.throws(
                () => verifyUploadToken("malformed-token-without-dot", userAliceId, key),
                /Malformed upload authorization token/
            );

            // Tampered signature
            const [serializedPart] = validToken.split(".");
            const tamperedSigToken = `${serializedPart}.tampered_signature_bytes`;
            assert.throws(
                () => verifyUploadToken(tamperedSigToken, userAliceId, key),
                /Invalid upload authorization token signature/
            );

            // Tampered payload
            const tamperedPayload = Buffer.from(JSON.stringify({
                userId: String(userBobId),
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
                expiresAt: Date.now() + 60000,
            })).toString("base64url");
            const [, validSig] = validToken.split(".");
            assert.throws(
                () => verifyUploadToken(`${tamperedPayload}.${validSig}`, userBobId, key),
                /Invalid upload authorization token signature/
            );
        });

        it("rejects expired upload tokens", () => {
            process.env.NODE_ENV = "test";
            process.env.JWT_SECRET = "secure_test_signing_key_for_storage_tokens_2026";

            const key = `profile-photos/${userAliceId}/avatar.jpg`;
            const expiredToken = createUploadToken({
                userId: userAliceId,
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
                expiresAt: Date.now() - 5000,
            });

            assert.throws(
                () => verifyUploadToken(expiredToken, userAliceId, key),
                /Upload authorization token has expired/
            );
        });

        it("fails closed in production when signing secret is missing or empty", () => {
            process.env.NODE_ENV = "production";
            delete process.env.JWT_SECRET;

            const key = `profile-photos/${userAliceId}/avatar.jpg`;

            assert.throws(
                () => createUploadToken({ userId: userAliceId, key, expectedMime: "image/jpeg" }),
                /FATAL: JWT_SECRET environment variable is missing in production/
            );

            assert.throws(
                () => verifyUploadToken("some.token", userAliceId, key),
                /FATAL: JWT_SECRET environment variable is missing in production/
            );
        });

        it("fails closed in production when signing secret is insecure or shorter than 32 characters", () => {
            process.env.NODE_ENV = "production";
            process.env.JWT_SECRET = "too_short_secret";

            const key = `profile-photos/${userAliceId}/avatar.jpg`;

            assert.throws(
                () => createUploadToken({ userId: userAliceId, key, expectedMime: "image/jpeg" }),
                /FATAL: Insecure JWT_SECRET used in production/
            );

            assert.throws(
                () => verifyUploadToken("some.token", userAliceId, key),
                /FATAL: Insecure JWT_SECRET used in production/
            );
        });

        it("confirms that no predictable hardcoded secret is accepted as fallback", () => {
            process.env.NODE_ENV = "test";
            process.env.JWT_SECRET = "production_grade_random_secret_string_configured_properly";

            const key = `profile-photos/${userAliceId}/avatar.jpg`;
            const payloadObj = {
                userId: String(userAliceId),
                key,
                expectedMime: "image/jpeg",
                maxSizeBytes: 5 * 1024 * 1024,
                expiresAt: Date.now() + 60000,
            };
            const serialized = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");

            // Forged with former hardcoded fallback: "engaze_jwt_dev_secret_key_12345"
            const forgedSig = crypto
                .createHmac("sha256", "engaze_jwt_dev_secret_key_12345")
                .update(serialized)
                .digest("base64url");
            const forgedToken = `${serialized}.${forgedSig}`;

            // Must reject forged token signed with old fallback
            assert.throws(
                () => verifyUploadToken(forgedToken, userAliceId, key),
                /Invalid upload authorization token signature/
            );
        });
    });
});

