'use strict';

const crypto = require('crypto');

const REG_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

function hashRegToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function mapPublicEmployee(row) {
  if (!row) return null;
  const regExpiresMs = row.reg_token_expires_at ? Date.parse(row.reg_token_expires_at) : 0;
  return {
    id: row.id,
    name: row.name,
    active: Boolean(row.active),
    registered: Boolean(row.credential_id && row.public_key),
    hasPendingLink: Boolean(row.reg_token_hash && regExpiresMs > Date.now()),
    registeredAt: row.registered_at || null,
    createdAt: row.created_at
  };
}

function mapFullEmployee(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    active: Boolean(row.active),
    credentialId: row.credential_id || null,
    publicKey: row.public_key || null,
    counter: Number(row.counter || 0),
    transports: Array.isArray(row.transports) ? row.transports : null,
    regTokenHash: row.reg_token_hash || null,
    regTokenExpiresAt: row.reg_token_expires_at || null,
    registeredAt: row.registered_at || null
  };
}

/**
 * Create an employee & passkey store backed by the Supabase `employees` table.
 */
function createEmployeeStore(supabase) {
  async function init() {
    // Schema managed via supabase/schema.sql
  }

  async function listEmployees() {
    const { data, error } = await supabase
      .from('employees')
      .select('id, name, active, credential_id, public_key, reg_token_hash, reg_token_expires_at, registered_at, created_at')
      .order('created_at', { ascending: true });

    if (error) {
      throw new Error(`Failed to list employees: ${error.message}`);
    }
    return (data || []).map(mapPublicEmployee);
  }

  async function createEmployeeWithRegToken(name, nowMs = Date.now()) {
    const id = crypto.randomBytes(12).toString('hex');
    const regToken = crypto.randomBytes(24).toString('base64url');
    const row = {
      id,
      name,
      reg_token_hash: hashRegToken(regToken),
      reg_token_expires_at: new Date(nowMs + REG_TOKEN_TTL_MS).toISOString(),
      credential_id: null,
      public_key: null,
      counter: 0,
      transports: null,
      registered_at: null,
      active: true,
      created_at: new Date(nowMs).toISOString()
    };

    const { data, error } = await supabase
      .from('employees')
      .insert(row)
      .select('*')
      .single();

    if (error) {
      throw new Error(`Failed to create employee: ${error.message}`);
    }
    return { employee: mapPublicEmployee(data), regToken };
  }

  async function regenerateRegToken(employeeId, nowMs = Date.now()) {
    const regToken = crypto.randomBytes(24).toString('base64url');
    const { data, error } = await supabase
      .from('employees')
      .update({
        reg_token_hash: hashRegToken(regToken),
        reg_token_expires_at: new Date(nowMs + REG_TOKEN_TTL_MS).toISOString(),
        credential_id: null,
        public_key: null,
        counter: 0,
        transports: null,
        registered_at: null,
        active: true
      })
      .eq('id', employeeId)
      .select('*')
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to reset employee registration: ${error.message}`);
    }
    if (!data) {
      const err = new Error('Employee not found');
      err.statusCode = 404;
      throw err;
    }
    return { employee: mapPublicEmployee(data), regToken };
  }

  async function deleteEmployee(employeeId) {
    const { data, error } = await supabase
      .from('employees')
      .delete()
      .eq('id', employeeId)
      .select('id')
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to delete employee: ${error.message}`);
    }
    if (!data) {
      const err = new Error('Employee not found');
      err.statusCode = 404;
      throw err;
    }
    return { deleted: true, id: data.id };
  }

  async function getEmployeeByRegToken(regToken, nowMs = Date.now()) {
    if (typeof regToken !== 'string' || !regToken.trim()) {
      return null;
    }
    const tokenHash = hashRegToken(regToken.trim());
    const { data, error } = await supabase
      .from('employees')
      .select('*')
      .eq('reg_token_hash', tokenHash)
      .eq('active', true)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to verify registration token: ${error.message}`);
    }
    if (!data) {
      return null;
    }
    const expiresMs = Date.parse(data.reg_token_expires_at);
    if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
      return null;
    }
    return mapFullEmployee(data);
  }

  async function completeRegistration(employeeId, { credentialId, publicKey, counter, transports }) {
    const { data, error } = await supabase
      .from('employees')
      .update({
        credential_id: credentialId,
        public_key: publicKey,
        counter: Number(counter || 0),
        transports: Array.isArray(transports) ? transports : null,
        reg_token_hash: null,
        reg_token_expires_at: null,
        registered_at: new Date().toISOString()
      })
      .eq('id', employeeId)
      .select('*')
      .single();

    if (error) {
      if (error.code === '23505') {
        const err = new Error('This passkey is already registered to another employee');
        err.statusCode = 409;
        throw err;
      }
      throw new Error(`Failed to save passkey: ${error.message}`);
    }
    return mapPublicEmployee(data);
  }

  async function getEmployeeByCredentialId(credentialId) {
    if (typeof credentialId !== 'string' || !credentialId) {
      return null;
    }
    const { data, error } = await supabase
      .from('employees')
      .select('*')
      .eq('credential_id', credentialId)
      .eq('active', true)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to look up passkey: ${error.message}`);
    }
    return mapFullEmployee(data);
  }

  async function updateCredentialCounter(employeeId, newCounter) {
    const { error } = await supabase
      .from('employees')
      .update({ counter: Number(newCounter) })
      .eq('id', employeeId);

    if (error) {
      throw new Error(`Failed to update passkey counter: ${error.message}`);
    }
  }

  return {
    init,
    listEmployees,
    createEmployeeWithRegToken,
    regenerateRegToken,
    deleteEmployee,
    getEmployeeByRegToken,
    completeRegistration,
    getEmployeeByCredentialId,
    updateCredentialCounter
  };
}

module.exports = {
  REG_TOKEN_TTL_MS,
  hashRegToken,
  createEmployeeStore
};
