'use strict';

const { createClient } = require('@supabase/supabase-js');

/**
 * Create a server-side Supabase client using the service role key.
 */
function createSupabaseClient(config, extraOptions = {}) {
  return createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    },
    ...extraOptions
  });
}

module.exports = {
  createSupabaseClient
};
