'use strict';

const crypto = require('crypto');

function cborEncodeUint(major, val) {
  const prefix = major << 5;
  if (val < 24) return Buffer.from([prefix | val]);
  if (val < 256) return Buffer.from([prefix | 24, val]);
  if (val < 65536) {
    const b = Buffer.alloc(3);
    b[0] = prefix | 25;
    b.writeUInt16BE(val, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = prefix | 26;
  b.writeUInt32BE(val, 1);
  return b;
}

function cborEncodeInt(val) {
  if (val >= 0) return cborEncodeUint(0, val);
  return cborEncodeUint(1, -1 - val);
}

function cborEncodeBytes(buf) {
  return Buffer.concat([cborEncodeUint(2, buf.length), buf]);
}

function cborEncodeText(str) {
  const buf = Buffer.from(str, 'utf8');
  return Buffer.concat([cborEncodeUint(3, buf.length), buf]);
}

function cborEncodePair(key, valBuf) {
  const kBuf = typeof key === 'number' ? cborEncodeInt(key) : cborEncodeText(key);
  return Buffer.concat([kBuf, valBuf]);
}

function cborEncodeMap(entries) {
  const parts = [cborEncodeUint(5, entries.length)];
  for (const [k, v] of entries) {
    parts.push(cborEncodePair(k, v));
  }
  return Buffer.concat(parts);
}

/**
 * Minimal software WebAuthn ES256 authenticator for testing real @simplewebauthn/server flows.
 */
function createVirtualPasskey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const xBuf = Buffer.from(jwk.x, 'base64url');
  const yBuf = Buffer.from(jwk.y, 'base64url');
  const credentialIdBuf = crypto.randomBytes(16);
  const credentialId = credentialIdBuf.toString('base64url');
  let counter = 0;

  // COSE EC2 P-256 public key
  const coseKey = cborEncodeMap([
    [1, cborEncodeInt(2)], // kty: EC2
    [3, cborEncodeInt(-7)], // alg: ES256
    [-1, cborEncodeInt(1)], // crv: P-256
    [-2, cborEncodeBytes(xBuf)],
    [-3, cborEncodeBytes(yBuf)]
  ]);

  function createRegistrationResponse({ challenge, rpId, origin }) {
    counter += 1;
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge,
        origin,
        crossOrigin: false
      }),
      'utf8'
    );

    const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
    const flags = Buffer.from([0x45]); // UP (0x01) | UV (0x04) | AT (0x40)
    const signCount = Buffer.alloc(4);
    signCount.writeUInt32BE(counter, 0);
    const aaguid = Buffer.alloc(16, 0);
    const credLen = Buffer.alloc(2);
    credLen.writeUInt16BE(credentialIdBuf.length, 0);

    const authData = Buffer.concat([
      rpIdHash,
      flags,
      signCount,
      aaguid,
      credLen,
      credentialIdBuf,
      coseKey
    ]);

    const attestationObject = cborEncodeMap([
      ['fmt', cborEncodeText('none')],
      ['attStmt', cborEncodeMap([])],
      ['authData', cborEncodeBytes(authData)]
    ]);

    return {
      id: credentialId,
      rawId: credentialId,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        attestationObject: attestationObject.toString('base64url'),
        transports: ['internal']
      }
    };
  }

  function createAuthenticationResponse({ challenge, rpId, origin, userId }) {
    counter += 1;
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin,
        crossOrigin: false
      }),
      'utf8'
    );
    const clientDataHash = crypto.createHash('sha256').update(clientDataJSON).digest();

    const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
    const flags = Buffer.from([0x05]); // UP (0x01) | UV (0x04)
    const signCount = Buffer.alloc(4);
    signCount.writeUInt32BE(counter, 0);

    const authData = Buffer.concat([rpIdHash, flags, signCount]);
    const signature = crypto.sign('sha256', Buffer.concat([authData, clientDataHash]), privateKey);

    return {
      id: credentialId,
      rawId: credentialId,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
        userHandle: userId ? Buffer.from(userId, 'utf8').toString('base64url') : null
      }
    };
  }

  return {
    credentialId,
    createRegistrationResponse,
    createAuthenticationResponse
  };
}

module.exports = {
  createVirtualPasskey
};
