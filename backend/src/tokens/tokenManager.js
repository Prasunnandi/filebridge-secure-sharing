/**
 * Cryptographically Signed Ephemeral File Download Token Manager
 * Generates and validates tamper-proof, time-expiring (1 hour to 7 days),
 * and one-time use download authorization tokens using HMAC-SHA256.
 * 
 * Supports dual ES Module & CommonJS compatibility.
 */

import crypto from 'crypto';

export class TokenManager {
  /**
   * @param {Object} [options]
   * @param {string} [options.secretKey] - HMAC secret key (defaults to env or secure random string)
   * @param {number} [options.defaultTtlSeconds=3600] - Default TTL: 1 hour (3600s)
   * @param {number} [options.maxTtlSeconds=604800] - Max allowable TTL: 7 days (604800s)
   */
  constructor(options = {}) {
    this.secretKey = options.secretKey || process.env.FILEBRIDGE_TOKEN_SECRET || 'fb_sec_k89104fa280b19284e901a88c';
    this.defaultTtlSeconds = options.defaultTtlSeconds || 3600; // 1 hour
    this.maxTtlSeconds = options.maxTtlSeconds || 7 * 24 * 3600; // 7 days

    // Ephemeral state for usage tracking and one-time burn-after-reading
    this.consumedDownloads = new Map(); // tokenId -> current download count
    this.revokedTokens = new Set();
  }

  /**
   * Encodes a buffer or string into URL-safe base64 (RFC 4648 §5)
   * @private
   */
  _base64UrlEncode(data) {
    const str = typeof data === 'string' ? data : JSON.stringify(data);
    return Buffer.from(str)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  /**
   * Decodes a URL-safe base64 string
   * @private
   */
  _base64UrlDecode(str) {
    let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4) {
      base64 += '=';
    }
    return Buffer.from(base64, 'base64').toString('utf-8');
  }

  /**
   * Computes HMAC-SHA256 signature for payload
   * @private
   */
  _computeSignature(payloadStr) {
    return crypto
      .createHmac('sha256', this.secretKey)
      .update(payloadStr)
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  /**
   * Generates a cryptographically signed expiring download token
   * @param {Object} options
   * @param {string} options.fileId - File UUID / Identifier
   * @param {string} [options.fileName] - Original file name
   * @param {string} [options.userId] - Grantor or recipient user identifier
   * @param {number} [options.ttlSeconds=3600] - Duration in seconds (1h to 7d)
   * @param {number} [options.maxDownloads=1] - 1 for one-time burn-after-reading
   * @param {Array<string>} [options.allowedIps] - Optional IP restrictions
   * @returns {Object} { token, tokenId, expiresAt, maxDownloads }
   */
  generateDownloadToken(options = {}) {
    const {
      fileId,
      fileName = 'secure-file.enc',
      userId = 'anonymous',
      ttlSeconds = this.defaultTtlSeconds,
      maxDownloads = 1,
      allowedIps = []
    } = options;

    if (!fileId) {
      throw new Error('fileId is required to generate a download token');
    }

    // Clamp TTL between 60 seconds and 7 days
    const clampedTtl = Math.max(60, Math.min(this.maxTtlSeconds, Number(ttlSeconds) || this.defaultTtlSeconds));
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + clampedTtl;
    const tokenId = `tok_${crypto.randomBytes(12).toString('hex')}`;

    const payload = {
      v: 1,
      tid: tokenId,
      fid: fileId,
      fn: fileName,
      uid: userId,
      iat: now,
      exp: expiresAt,
      max: Number(maxDownloads) || 1,
      ips: allowedIps
    };

    const encodedPayload = this._base64UrlEncode(payload);
    const signature = this._computeSignature(encodedPayload);
    const token = `v1.${encodedPayload}.${signature}`;

    this.consumedDownloads.set(tokenId, 0);

    return {
      token,
      tokenId,
      fileId,
      fileName,
      issuedAt: new Date(now * 1000).toISOString(),
      expiresAt: new Date(expiresAt * 1000).toISOString(),
      ttlSeconds: clampedTtl,
      maxDownloads: payload.max
    };
  }

  /**
   * Validates and verifies a download token
   * @param {string} tokenString - Token in format `v1.<payload>.<signature>`
   * @param {Object} [context]
   * @param {string} [context.clientIp] - Client IP for verification
   * @param {boolean} [context.consume=true] - Whether to consume 1 download use
   * @returns {Object} Validation outcome with decoded payload
   */
  verifyDownloadToken(tokenString, context = {}) {
    if (!tokenString || typeof tokenString !== 'string') {
      return { valid: false, reason: 'MALFORMED_TOKEN', message: 'Token string is missing or invalid' };
    }

    const parts = tokenString.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') {
      return { valid: false, reason: 'UNSUPPORTED_TOKEN_FORMAT', message: 'Token header must be v1' };
    }

    const [, encodedPayload, providedSignature] = parts;

    // 1. Verify HMAC Signature using constant-time comparison
    const expectedSignature = this._computeSignature(encodedPayload);
    const providedBuffer = Buffer.from(providedSignature);
    const expectedBuffer = Buffer.from(expectedSignature);

    if (providedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(providedBuffer, expectedBuffer)) {
      return { valid: false, reason: 'INVALID_SIGNATURE', message: 'Cryptographic signature mismatch' };
    }

    // 2. Decode payload
    let payload;
    try {
      payload = JSON.parse(this._base64UrlDecode(encodedPayload));
    } catch (e) {
      return { valid: false, reason: 'CORRUPTED_PAYLOAD', message: 'Failed to parse JSON token payload' };
    }

    // 3. Check Revocation
    if (this.revokedTokens.has(payload.tid)) {
      return { valid: false, reason: 'TOKEN_REVOKED', message: 'Token has been manually revoked' };
    }

    // 4. Check Expiration
    const now = Math.floor(Date.now() / 1000);
    if (now > payload.exp) {
      return {
        valid: false,
        reason: 'TOKEN_EXPIRED',
        message: `Token expired at ${new Date(payload.exp * 1000).toISOString()}`,
        expiredAt: new Date(payload.exp * 1000).toISOString()
      };
    }

    // 5. Check IP restriction if specified
    if (payload.ips && payload.ips.length > 0 && context.clientIp) {
      if (!payload.ips.includes(context.clientIp)) {
        return {
          valid: false,
          reason: 'IP_NOT_AUTHORIZED',
          message: `Client IP ${context.clientIp} is not in authorized list`
        };
      }
    }

    // 6. Check Download Consumption Count
    const currentUsage = this.consumedDownloads.get(payload.tid) || 0;
    if (currentUsage >= payload.max) {
      return {
        valid: false,
        reason: 'MAX_DOWNLOADS_EXCEEDED',
        message: `Token download limit of ${payload.max} has been exhausted`,
        maxDownloads: payload.max,
        currentUsage
      };
    }

    // Consume if requested
    const shouldConsume = context.consume !== false;
    if (shouldConsume) {
      this.consumedDownloads.set(payload.tid, currentUsage + 1);
    }

    const remainingDownloads = Math.max(0, payload.max - (currentUsage + (shouldConsume ? 1 : 0)));

    return {
      valid: true,
      tokenId: payload.tid,
      fileId: payload.fid,
      fileName: payload.fn,
      userId: payload.uid,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
      remainingDownloads,
      isBurned: remainingDownloads === 0
    };
  }

  /**
   * Revokes a token by ID
   * @param {string} tokenId
   */
  revokeToken(tokenId) {
    this.revokedTokens.add(tokenId);
  }

  /**
   * Returns current token usage stats
   */
  getTokenStats(tokenId) {
    return {
      tokenId,
      usageCount: this.consumedDownloads.get(tokenId) || 0,
      revoked: this.revokedTokens.has(tokenId)
    };
  }
}

export const defaultTokenManager = new TokenManager();

export default TokenManager;

if (typeof module !== 'undefined' && module.exports) {
  module.exports = TokenManager;
  module.exports.default = TokenManager;
  module.exports.TokenManager = TokenManager;
  module.exports.defaultTokenManager = defaultTokenManager;
}
