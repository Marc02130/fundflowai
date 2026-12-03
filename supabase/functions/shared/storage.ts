/**
 * Storage path helpers for Edge Functions.
 * @module storage
 */

// supabase-js places object paths into the request URL without encoding them,
// so characters such as '%', '?', '#' or '\' could change which object the
// storage API resolves. Only plain file-name characters are accepted.
const SAFE_SEGMENT = /^[A-Za-z0-9._ ()-]+$/;

/**
 * Checks that a storage object path lives inside a grant application's folder.
 *
 * Storage policies scope objects by their first path segment
 * (`{application_id}/...`). Service-role clients bypass those policies, so any
 * path they read or write on behalf of a user must pass this check first.
 *
 * @param {string} path - Object path within the bucket
 * @param {string} applicationId - Grant application the caller is authorized for
 * @returns {boolean} Whether the path is a plain object path under that application
 */
export function isPathInApplication(path: unknown, applicationId: unknown): path is string {
  if (typeof path !== 'string' || typeof applicationId !== 'string' || !applicationId) {
    return false;
  }

  const segments = path.split('/');
  if (segments.length < 2 || segments[0] !== applicationId) {
    return false;
  }

  return segments
    .slice(1)
    .every((segment) => SAFE_SEGMENT.test(segment) && segment !== '.' && segment !== '..');
}

/**
 * Reduces a file name to characters that are safe to use as a single path segment.
 * @param {string} fileName - Original file name
 * @returns {string} Sanitized file name
 */
export function sanitizeFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[^A-Za-z0-9.-]/g, '_').replace(/_{2,}/g, '_').replace(/^\.+/, '');
  return cleaned || 'visualization.png';
}
