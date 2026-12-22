'use strict';

const crypto = require('crypto');

/**
 * Constant-time equality check for arbitrary strings via SHA-256 digest comparison.
 */
function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function getSlot(unixSeconds, rotateSeconds) {
  return Math.floor(unixSeconds / rotateSeconds);
}

/**
 * Generate the 16-hex-character HMAC-SHA256 QR token for a given session and time slot.
 */
function generateQrToken(sessionSecret, sessionId, slot) {
  return crypto
    .createHmac('sha256', sessionSecret)
    .update(`${sessionId}:${slot}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Generate a permanent 16-hex-character HMAC-SHA256 static QR token for an always-open session.
 */
function generateStaticQrToken(sessionSecret, sessionId) {
  return crypto
    .createHmac('sha256', sessionSecret)
    .update(`${sessionId}:static`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Verify a static QR token in constant time.
 */
function verifyStaticQrToken(sessionSecret, sessionId, candidateToken) {
  if (typeof candidateToken !== 'string' || !/^[0-9a-f]{16}$/.test(candidateToken)) {
    return false;
  }
  const expected = generateStaticQrToken(sessionSecret, sessionId);
  return constantTimeEqual(expected, candidateToken);
}

/**
 * Verify a QR token against the current and immediately preceding rotation slots in constant time.
 */
function verifyQrToken(
  sessionSecret,
  sessionId,
  candidateToken,
  nowSeconds = Math.floor(Date.now() / 1000),
  rotateSeconds = 30
) {
  if (typeof candidateToken !== 'string' || !/^[0-9a-f]{16}$/.test(candidateToken)) {
    return false;
  }

  const currentSlot = getSlot(nowSeconds, rotateSeconds);
  const currentToken = generateQrToken(sessionSecret, sessionId, currentSlot);
  const previousToken = generateQrToken(sessionSecret, sessionId, currentSlot - 1);

  const matchesCurrent = constantTimeEqual(currentToken, candidateToken);
  const matchesPrevious = constantTimeEqual(previousToken, candidateToken);
  return matchesCurrent || matchesPrevious;
}

/**
 * Sign a JSON payload into `<base64urlPayload>.<base64urlHmac>`.
 */
function signPayload(secret, payload) {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

/**
 * Verify and decode a token produced by signPayload. Returns null if invalid.
 */
function verifyPayload(secret, token) {
  if (typeof token !== 'string') {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return null;
  }
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) {
    return null;
  }
  const expectedSig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  if (!constantTimeEqual(expectedSig, providedSig)) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

module.exports = {
  constantTimeEqual,
  getSlot,
  generateQrToken,
  generateStaticQrToken,
  verifyStaticQrToken,
  verifyQrToken,
  signPayload,
  verifyPayload
};
