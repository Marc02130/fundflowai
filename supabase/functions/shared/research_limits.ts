/**
 * Size limits for research text sent to the shared OpenAI assistant.
 * @module research_limits
 */

import { EdgeFunctionError, ERROR_CODES } from 'errors'

/** Keep in sync with the CHECK constraint in 0013_limit_research_content.sql. */
export const MAX_RESEARCH_TEXT_BYTES = 50_000;

/** Upper bound on a whole research report prompt, description and history included. */
export const MAX_RESEARCH_PROMPT_BYTES = 200_000;

/** Upper bound on the saved interactions loaded for one report. */
export const MAX_RESEARCH_HISTORY_ROWS = 100;

const encoder = new TextEncoder();

/**
 * UTF-8 byte length. A string never has fewer bytes than UTF-16 code units,
 * so oversized input is rejected without encoding it.
 */
export function researchTextBytes(text: string, limit: number): number {
  if (text.length > limit) return text.length;
  return encoder.encode(text).length;
}

export function tooLarge(what: string, limit: number): EdgeFunctionError {
  return new EdgeFunctionError(
    ERROR_CODES.INVALID_INPUT,
    `${what} exceeds the ${limit} byte limit`,
    { limit_bytes: limit },
    413
  );
}

/** Throws a 413 error when `text` is not a string within `limit` bytes. */
export function assertResearchTextWithinLimit(
  text: unknown,
  what: string,
  limit: number = MAX_RESEARCH_TEXT_BYTES
): asserts text is string {
  if (typeof text !== 'string') {
    throw new EdgeFunctionError(ERROR_CODES.INVALID_INPUT, `${what} must be text`);
  }
  if (researchTextBytes(text, limit) > limit) {
    throw tooLarge(what, limit);
  }
}
