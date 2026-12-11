import { createHash } from "node:crypto";

export const authTokenDigest = (token) => createHash("sha256").update(token).digest("hex");

export const isAuthTokenRevoked = (user, digest) =>
    user.revokedAuthTokens?.some((entry) => entry.digest === digest) ?? false;

/**
 * Centralized JWT Configuration & Secret Validation
 * Ensures consistent signing, verification, and failsafe production startup.
 */

const DISALLOWED_PRODUCTION_SECRETS = new Set([
    "engaze_super_secret_jwt_key_2026_dev_secure",
    "engaze_local_dev_only_jwt_secret_never_use_in_production",
    "your_jwt_secret_key_change_in_production",
    "your_jwt_secret",
    "your_jwt_secret_here",
    "your_super_secret_jwt_key",
    "your_super_strong_random_jwt_secret_key_here",
    "replace_with_a_secure_random_at_least_32_char_hex_secret_in_production",
    "secret",
    "dev_secret",
    "development_secret",
    "change_me",
    "default_secret",
    "123456",
    "12345678",
    "password",
]);

// Deterministic dev-only secret so restarts during local testing don't invalidate tokens
const DEV_FALLBACK_SECRET = "engaze_local_dev_only_jwt_secret_never_use_in_production";

/**
 * Normalizes a raw secret string: trims whitespace and strips enclosing quotes if present.
 *
 * @param {any} val
 * @returns {string}
 */
export const normalizeSecret = (val) => {
    if (!val) return "";
    let s = String(val).trim();
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
        s = s.slice(1, -1).trim();
    }
    return s;
};

const SECONDS_PER_UNIT = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
const DEFAULT_EXPIRY_SECONDS = 7 * SECONDS_PER_UNIT.d;
const MAX_EXPIRY_SECONDS = 30 * SECONDS_PER_UNIT.d;

// Read at startup/signing time, after dotenv has loaded any file configuration.
// Pass numeric seconds to jsonwebtoken to avoid its unitless-string milliseconds behavior.
export const getJwtExpirySeconds = () => {
    const value = process.env.JWT_EXPIRES_IN?.trim();
    if (!value) return DEFAULT_EXPIRY_SECONDS;

    const duration = /^(\d+)\s*([smhdw])$/i.exec(value);
    const seconds = duration && Number(duration[1]) * SECONDS_PER_UNIT[duration[2].toLowerCase()];
    if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_EXPIRY_SECONDS) {
        throw new Error("JWT_EXPIRES_IN must be a whole-number duration from 1s through 30d using s, m, h, d, or w.");
    }
    return seconds;
};

/**
 * Validates JWT configuration at server bootstrap or in test suites.
 * In production: terminates the process (or throws) if JWT_SECRET is missing, too short, or an insecure placeholder.
 * In development: logs a visible warning and permits local testing.
 *
 * @param {Object} options
 * @param {boolean} [options.exitOnError=true] - If true, calls process.exit(1) on failure.
 * @returns {boolean} - Returns true if validation passed.
 */
export const validateJwtConfig = ({ exitOnError = true } = {}) => {
    const isProduction = process.env.NODE_ENV === "production";
    const rawSecret = process.env.JWT_SECRET;
    const trimmed = normalizeSecret(rawSecret);

    if (isProduction) {
        let failureReason = null;

        if (!trimmed) {
            failureReason = "JWT_SECRET environment variable is required in production.";
        } else if (DISALLOWED_PRODUCTION_SECRETS.has(trimmed.toLowerCase())) {
            failureReason = "JWT_SECRET cannot use an insecure development placeholder in production.";
        } else if (trimmed.length < 32) {
            failureReason = "JWT_SECRET must be at least 32 characters long in production for cryptographic safety.";
        }

        if (failureReason) {
            const fatalMsg = `❌ FATAL STARTUP CONFIGURATION ERROR: ${failureReason}`;
            console.error(fatalMsg);
            if (exitOnError) {
                process.exit(1);
            }
            throw new Error(fatalMsg);
        }
    } else {
        if (!trimmed) {
            console.warn(
                "⚠️ [DEV ONLY] Warning: JWT_SECRET is not configured in .env. Using development fallback key. Do NOT deploy with this configuration."
            );
        }
    }

    try {
        getJwtExpirySeconds();
    } catch (error) {
        console.error(`FATAL STARTUP CONFIGURATION ERROR: ${error.message}`);
        if (exitOnError) process.exit(1);
        throw error;
    }

    return true;
};

/**
 * Returns the centralized JWT secret.
 * All modules (auth middleware, user controller, socket manager) MUST use this function.
 *
 * @returns {string} The active JWT secret
 */
export const getJwtSecret = () => {
    const trimmed = normalizeSecret(process.env.JWT_SECRET);

    if (trimmed) {
        if (process.env.NODE_ENV === "production") {
            if (trimmed.length < 32 || DISALLOWED_PRODUCTION_SECRETS.has(trimmed.toLowerCase())) {
                throw new Error("FATAL: Insecure JWT_SECRET used in production environment.");
            }
        }
        return trimmed;
    }

    if (process.env.NODE_ENV === "production") {
        throw new Error("FATAL: JWT_SECRET environment variable is missing in production.");
    }

    return DEV_FALLBACK_SECRET;
};
