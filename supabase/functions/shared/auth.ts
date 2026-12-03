/**
 * Authentication module for Edge Functions.
 * @module auth
 */

import { EdgeFunctionError, ERROR_CODES } from './errors.ts';
import { supabase as defaultSupabase } from './db.ts';

/**
 * Authentication error interface.
 */
export interface AuthError extends Error {
  code: string;
  details?: Record<string, any>;
}

/**
 * Validates a user session token.
 * @param {string} authHeader - Authorization header containing the session token
 * @param {any} [supabaseClient=defaultSupabase] - Supabase client instance
 * @returns {Promise<string>} User ID from the validated session
 * @throws {EdgeFunctionError} If session is invalid or expired
 */
export async function validateUserSession(
  authHeader: string,
  supabaseClient = defaultSupabase
): Promise<string> {
  try {
    const token = authHeader.replace('Bearer ', '');
    const { data: { user }, error } = await supabaseClient.auth.getUser(token);

    if (error || !user) {
      throw new EdgeFunctionError(
        ERROR_CODES.AUTH_ERROR,
        'Invalid or expired session'
      );
    }

    return user.id;
  } catch (error) {
    if (error instanceof EdgeFunctionError) {
      throw error;
    }
    throw new EdgeFunctionError(
      ERROR_CODES.AUTH_ERROR,
      'Failed to validate user session',
      { error: error instanceof Error ? error.message : String(error) }
    );
  }
}

function accessDenied(): EdgeFunctionError {
  return new EdgeFunctionError(
    ERROR_CODES.AUTH_ERROR,
    'User does not have access to this application',
    undefined,
    403
  );
}

/**
 * Validates a user's access to a grant application.
 * @param {string} userId - User ID to validate
 * @param {string} grantApplicationId - Grant application ID to check access for
 * @param {any} [supabaseClient=defaultSupabase] - Supabase client instance
 * @returns {Promise<boolean>} Always true; denial is thrown
 * @throws {EdgeFunctionError} If the user does not own the application or validation fails
 */
export async function validateUserAccess(
  userId: string,
  grantApplicationId: string,
  supabaseClient = defaultSupabase
): Promise<boolean> {
  await getOwnedApplication(userId, grantApplicationId, 'id', supabaseClient);
  return true;
}

/**
 * Loads a grant application only if it belongs to the user. Callers should act
 * on the returned row rather than re-reading the application by id.
 * @param {string} userId - User ID that must own the application
 * @param {string} grantApplicationId - Grant application ID
 * @param {string} columns - Columns to select
 * @param {any} [supabaseClient=defaultSupabase] - Supabase client instance
 * @returns {Promise<T>} The owned application row
 * @throws {EdgeFunctionError} If the user does not own the application or the lookup fails
 */
export async function getOwnedApplication<T = Record<string, any>>(
  userId: string,
  grantApplicationId: string,
  columns: string,
  supabaseClient: any = defaultSupabase
): Promise<T> {
  if (!userId || !grantApplicationId) {
    throw accessDenied();
  }

  let result;
  try {
    result = await supabaseClient
      .from('grant_applications')
      .select(columns)
      .eq('id', grantApplicationId)
      .eq('user_id', userId)
      .maybeSingle();
  } catch (error) {
    throw new EdgeFunctionError(
      ERROR_CODES.AUTH_ERROR,
      'Failed to validate user access',
      { error: error instanceof Error ? error.message : String(error) }
    );
  }

  const { data, error } = result;
  if (error) {
    if (error.code === 'PGRST116') {
      throw accessDenied();
    }
    throw new EdgeFunctionError(
      ERROR_CODES.AUTH_ERROR,
      'Failed to validate user access',
      { error: error.message ?? String(error) }
    );
  }
  if (!data) {
    throw accessDenied();
  }
  return data as T;
}