import { test } from "node:test";
import assert from "node:assert/strict";
import { User } from "../src/models/user.model.js";
import { backfillLegacyUsers } from "../scripts/backfillUsernames.js";

const logger = { log() {}, warn() {} };

function setup(t, rows, beforeWrite = async () => {}) {
    const batchLimits = [];
    t.mock.method(User, "find", (filter) => ({
        select: () => ({
            sort: () => ({
                limit: (limit) => {
                    batchLimits.push(limit);
                    return {
                        lean: async () => rows
                            .filter((row) => (!filter._id || row._id > filter._id.$gt) &&
                                (!row.normalizedUsername || row.usernameSetupCompleted == null ||
                                    row.usernameLastChangedAt === undefined))
                            .slice(0, limit)
                            .map((row) => ({ ...row })),
                    };
                },
            }),
        }),
    }));
    t.mock.method(User.collection, "updateOne", async (filter, update) => {
        await beforeWrite(filter, update);
        const row = rows.find((item) => item._id === filter._id);
        const matches = Object.entries(filter).every(([field, value]) => {
            if (value?.$exists === false) return row[field] === undefined;
            return value === null ? row[field] == null : row[field] === value;
        });
        if (!matches) return { modifiedCount: 0 };
        Object.assign(row, update.$set);
        return { modifiedCount: 1 };
    });
    return batchLimits;
}

test("backfill resumes after interruption in bounded pages and is idempotent", async (t) => {
    const rows = [
        { _id: "a", username: " Legacy_A " },
        { _id: "b", username: "Legacy_B", usernameSetupCompleted: false },
        { _id: "c", username: "Legacy_C" },
    ];
    let interrupt = true;
    const limits = setup(t, rows, async ({ _id }) => {
        if (_id === "b" && interrupt) throw new Error("interrupted");
    });
    await assert.rejects(backfillLegacyUsers({ logger, batchSize: 1 }), /interrupted/);
    assert.equal(rows[0].normalizedUsername, "legacy_a");

    interrupt = false;
    assert.equal(await backfillLegacyUsers({ logger, batchSize: 1 }), 2);
    assert.equal(await backfillLegacyUsers({ logger, batchSize: 1 }), 0);
    assert.ok(limits.every((limit) => limit === 1));
    assert.equal(rows[0].username, " Legacy_A ");
    assert.equal(rows[1].usernameSetupCompleted, false);
    assert.equal(rows[2].usernameSetupCompleted, true);
    assert.equal(rows[2].usernameLastChangedAt, null);
});

test("concurrent runners update the same legacy document only once", async (t) => {
    const rows = [{ _id: "a", username: "Legacy" }];
    let arrivals = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    setup(t, rows, async () => {
        if (++arrivals === 2) release();
        await gate;
    });
    const totals = await Promise.all([
        backfillLegacyUsers({ logger }),
        backfillLegacyUsers({ logger }),
    ]);
    assert.deepEqual(totals.sort(), [0, 1]);
    assert.equal(rows[0].normalizedUsername, "legacy");
});

test("a concurrent rename and cooldown update are preserved", async (t) => {
    const cutoff = new Date();
    const rows = [{ _id: "a", username: "OldName" }];
    setup(t, rows, async () => {
        Object.assign(rows[0], {
            username: "NewName", normalizedUsername: "newname",
            usernameSetupCompleted: true, usernameLastChangedAt: cutoff,
        });
    });
    assert.equal(await backfillLegacyUsers({ logger }), 0);
    assert.equal(rows[0].normalizedUsername, "newname");
    assert.equal(rows[0].usernameLastChangedAt, cutoff);
});

test("legacy document hydration still supplies onboarding and cooldown defaults", () => {
    const user = User.hydrate({ username: "Legacy" });
    assert.equal(user.usernameSetupCompleted, true);
    assert.equal(user.usernameLastChangedAt, null);
});
