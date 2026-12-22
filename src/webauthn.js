'use strict';

const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse
} = require('@simplewebauthn/server');
const { signPayload, verifyPayload } = require('./token');

const WEBAUTHN_REG_COOKIE = 'webauthn_reg';
const WEBAUTHN_AUTH_COOKIE = 'webauthn_auth';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

function getRelyingParty(req, config = {}) {
  if (config.publicBaseUrl) {
    try {
      const parsed = new URL(config.publicBaseUrl);
      const reqHost = (req.get('host') || '').split(',')[0].trim();
      // Use request origin when testing on another host (e.g. localhost or preview URL)
      if (!reqHost || reqHost === parsed.host) {
        return {
          rpName: 'QR Attendance System',
          rpID: parsed.hostname,
          origin: parsed.origin
        };
      }
    } catch {
      // Fall back to request headers
    }
  }

  const hostHeader = (req.get('host') || 'localhost:3000').split(',')[0].trim();
  const rpID = hostHeader.replace(/:\d+$/, '');
  const protocol = req.protocol === 'https' || req.secure ? 'https' : 'http';
  return {
    rpName: 'QR Attendance System',
    rpID,
    origin: `${protocol}://${hostHeader}`
  };
}

function issueChallengeToken(appSecret, type, extra, nowMs = Date.now()) {
  return signPayload(appSecret, {
    type,
    ...extra,
    exp: nowMs + CHALLENGE_TTL_MS
  });
}

function verifyChallengeToken(appSecret, token, expectedType, nowMs = Date.now()) {
  const payload = verifyPayload(appSecret, token);
  if (!payload || payload.type !== expectedType || typeof payload.exp !== 'number') {
    return null;
  }
  if (nowMs >= payload.exp || typeof payload.challenge !== 'string') {
    return null;
  }
  return payload;
}

async function createRegistrationOptions({ rpName, rpID, employee }) {
  return generateRegistrationOptions({
    rpName,
    rpID,
    userName: `${employee.name} (${employee.id.slice(0, 6)})`,
    userDisplayName: employee.name,
    userID: Buffer.from(employee.id, 'utf8'),
    attestationType: 'none',
    authenticatorSelection: {
      authenticatorAttachment: 'platform',
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'required'
    }
  });
}

async function verifyRegistration({ response, expectedChallenge, expectedOrigin, expectedRPID }) {
  const verification = await verifyRegistrationResponse({
    response,
    expectedChallenge,
    expectedOrigin,
    expectedRPID,
    requireUserVerification: true
  });

  if (!verification.verified || !verification.registrationInfo) {
    return null;
  }

  const { credential } = verification.registrationInfo;
  return {
    credentialId: credential.id,
    publicKey: Buffer.from(credential.publicKey).toString('base64url'),
    counter: credential.counter,
    transports: credential.transports || []
  };
}

async function createAuthenticationOptions({ rpID }) {
  return generateAuthenticationOptions({
    rpID,
    userVerification: 'required'
  });
}

async function verifyAuthentication({
  response,
  expectedChallenge,
  expectedOrigin,
  expectedRPID,
  employee
}) {
  const verification = await verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin,
    expectedRPID,
    requireUserVerification: true,
    credential: {
      id: employee.credentialId,
      publicKey: Uint8Array.from(Buffer.from(employee.publicKey, 'base64url')),
      counter: Number(employee.counter || 0),
      transports: employee.transports || undefined
    }
  });

  if (!verification.verified || !verification.authenticationInfo) {
    return null;
  }
  return {
    newCounter: verification.authenticationInfo.newCounter
  };
}

module.exports = {
  WEBAUTHN_REG_COOKIE,
  WEBAUTHN_AUTH_COOKIE,
  CHALLENGE_TTL_MS,
  getRelyingParty,
  issueChallengeToken,
  verifyChallengeToken,
  createRegistrationOptions,
  verifyRegistration,
  createAuthenticationOptions,
  verifyAuthentication
};
