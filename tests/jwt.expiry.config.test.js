import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const backend = dirname(dirname(fileURLToPath(import.meta.url)));

const probe = `
import dotenv from "dotenv";
import jwt from "jsonwebtoken";
import { getJwtExpirySeconds, getJwtSecret } from "./src/config/jwt.js";

// Keep the real app bootstrap and dotenv precedence, but redirect its file read.
const configure = dotenv.config.bind(dotenv);
dotenv.config = (options) => configure({ ...options, path: process.env.ENGAZE_JWT_FIXTURE });
await import("./src/app.js");
const token = jwt.sign({ id: "fixture" }, getJwtSecret(), { expiresIn: getJwtExpirySeconds() });
const { iat, exp } = jwt.verify(token, getJwtSecret());
console.log(JSON.stringify({ iat, exp }));
`;

function runWithEnv(fileContents, injected) {
    const directory = mkdtempSync(join(tmpdir(), "engaze-jwt-"));
    const file = join(directory, ".env");
    writeFileSync(file, fileContents);
    try {
        const env = {
            ...process.env,
            NODE_ENV: "test",
            MONGO_URI: "mongodb://127.0.0.1:1/engaze_test",
            JWT_SECRET: "isolated-jwt-expiry-fixture-secret",
            ENGAZE_JWT_FIXTURE: file,
        };
        // Windows process environments are case-insensitive.
        for (const key of Object.keys(env)) {
            if (key.toUpperCase() === "JWT_EXPIRES_IN") delete env[key];
        }
        if (injected !== undefined) env.JWT_EXPIRES_IN = injected;
        const result = spawnSync(process.execPath, ["--input-type=module", "-"], {
            cwd: backend, env, input: probe, encoding: "utf8", timeout: 10_000,
        });
        assert.ifError(result.error);
        return result;
    } finally {
        unlinkSync(file);
        rmdirSync(directory);
    }
}

function assertLifetime(result, seconds) {
    assert.equal(result.status, 0, result.stderr);
    const { iat, exp } = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
    assert.ok(Number.isInteger(iat));
    assert.ok(Number.isInteger(exp));
    assert.equal(exp - iat, seconds);
    assert.ok(Math.abs(Date.now() / 1000 - iat) < 15);
}

test("app startup loads JWT expiry from the file before resolving it", () => {
    assertLifetime(runWithEnv("JWT_EXPIRES_IN=2h\n"), 7200);
});

test("process-injected JWT expiry uses the same units and takes precedence", () => {
    assertLifetime(runWithEnv("", "2h"), 7200);
    assertLifetime(runWithEnv("JWT_EXPIRES_IN=2h\n", " 90M "), 5400);
});

test("missing and blank expiry use seven days", () => {
    assertLifetime(runWithEnv(""), 604800);
    assertLifetime(runWithEnv("JWT_EXPIRES_IN='   '\n"), 604800);
    assertLifetime(runWithEnv("", "   "), 604800);
});

test("invalid JWT expiry fails startup without echoing the configured value", () => {
    for (const [file, injected] of [
        ["JWT_EXPIRES_IN=malformed-fixture\n", undefined],
        ["", "3600"],
        ["", "0s"],
        ["", "-2h"],
        ["", "31d"],
        ["", "9007199254740993w"],
    ]) {
        const result = runWithEnv(file, injected);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /JWT_EXPIRES_IN must be a whole-number duration/);
        assert.doesNotMatch(result.stderr, /malformed-fixture/);
    }
});
