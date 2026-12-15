/**
 * OpenAI Assistants API integration module.
 * Provides a configured client and utilities for working with the Assistants API v2.
 * @module openai_assistant
 */

import OpenAI from 'https://esm.sh/openai@7.72.0';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AssistantCreateParams } from 'openai/resources/beta/assistants.mjs';
import type { Message } from 'openai/resources/beta/threads/messages.mjs';
import { EdgeFunctionError, ERROR_CODES } from './errors.ts';

// Re-export types
export type { AssistantCreateParams, Message };

// Must match grant_applications_description_length in
// supabase/migrations/0015_limit_grant_application_description.sql
export const MAX_GRANT_DESCRIPTION_LENGTH = 10000;

/**
 * Rejects a grant description that is not text or is longer than
 * MAX_GRANT_DESCRIPTION_LENGTH, before it is placed in any OpenAI request.
 * Rows stored before the database limit existed are refused here as well.
 */
export function assertGrantDescriptionLength(description: unknown): void {
  if (description === null || description === undefined) return;
  if (typeof description !== 'string') {
    throw new EdgeFunctionError(ERROR_CODES.INVALID_INPUT, 'Grant description must be text');
  }
  // Count code points like char_length; a code point is at most two UTF-16 units
  if (
    description.length > MAX_GRANT_DESCRIPTION_LENGTH &&
    (description.length > 2 * MAX_GRANT_DESCRIPTION_LENGTH ||
      [...description].length > MAX_GRANT_DESCRIPTION_LENGTH)
  ) {
    throw new EdgeFunctionError(
      ERROR_CODES.INVALID_INPUT,
      `Grant description must be at most ${MAX_GRANT_DESCRIPTION_LENGTH} characters`
    );
  }
}

// Initialize OpenAI client with v2 Assistants API support
export const assistantClient = new OpenAI({
  apiKey: Deno.env.get('OPENAI_API_KEY'),
  maxRetries: 2,
  timeout: 120000, // 2 minute timeout
  defaultHeaders: {
    'OpenAI-Beta': 'assistants=v2'
  }
}) as OpenAI & {
  beta: {
    assistants: {
      create: (params: AssistantCreateParams) => Promise<any>;
      files: {
        create: (assistantId: string, params: { file_id: string }) => Promise<any>;
      };
    };
    threads: {
      create: () => Promise<any>;
      messages: {
        create: (threadId: string, params: any) => Promise<any>;
        list: (threadId: string, params?: any) => Promise<{ data: any[] }>;
      };
      runs: {
        create: (threadId: string, params: any) => Promise<any>;
        retrieve: (runId: string, params: { thread_id: string }) => Promise<any>;
        cancel: (runId: string, params: { thread_id: string }) => Promise<any>;
        submitToolOutputs: (runId: string, params: { thread_id: string; tool_outputs: unknown }) => Promise<any>;
      };
    };
  };
};

/**
 * Creates an assistant with specified parameters.
 * @param {AssistantCreateParams} params - Parameters for creating the assistant
 * @returns {Promise<Assistant>} Created assistant
 * @throws {EdgeFunctionError} If assistant creation fails
 */
export async function createAssistant(params: AssistantCreateParams) {
  try {
    console.log('Creating assistant with params:', JSON.stringify(params, null, 2));
    const assistant = await assistantClient.beta.assistants.create(params);
    console.log('Assistant created successfully:', assistant.id);
    return assistant;
  } catch (error) {
    console.error('Assistant creation error:', error);
    throw new EdgeFunctionError(
      ERROR_CODES.AI_ERROR,
      `Failed to create assistant: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Creates a new thread for assistant interactions.
 * @returns {Promise<Thread>} Created thread
 * @throws {EdgeFunctionError} If thread creation fails
 */
export async function createThread() {
  try {
    console.log('Creating new thread');
    const thread = await assistantClient.beta.threads.create();
    console.log('Thread created successfully:', thread.id);
    return thread;
  } catch (error) {
    console.error('Thread creation error:', error);
    throw new EdgeFunctionError(
      ERROR_CODES.AI_ERROR,
      `Failed to create thread: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Adds a message to a thread.
 * @param {string} threadId - ID of the thread
 * @param {string} content - Message content
 * @param {string} role - Message role (default: 'user')
 * @returns {Promise<ThreadMessage>} Created message
 * @throws {EdgeFunctionError} If message creation fails
 */
export async function addMessage(
  threadId: string,
  content: string,
  role: 'user' | 'assistant' = 'user'
) {
  try {
    console.log(`Adding message to thread ${threadId}`);
    const message = await assistantClient.beta.threads.messages.create(threadId, {
      role,
      content
    });
    console.log('Message added successfully:', message.id);
    return message;
  } catch (error) {
    console.error('Message creation error:', error);
    throw new EdgeFunctionError(
      ERROR_CODES.AI_ERROR,
      `Failed to add message: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Performs a literature search using various sources.
 * @param {string} query - Search query
 * @returns {Promise<Array<Object>>} Search results
 */
async function searchLiterature(query: string) {
  try {
    console.log('Searching literature for:', query);
    // For now, return a basic response indicating the search was attempted
    // TODO: Implement actual literature search using PubMed/Google Scholar APIs
    return {
      results: [{
        message: `Literature search was attempted for: "${query}". Integration with academic search APIs is pending.`
      }]
    };
  } catch (error) {
    console.error('Literature search error:', error);
    return { results: [] };
  }
}

/**
 * Longest time a single run is polled. Kept below the edge function wall-clock limit
 * so the run is cancelled by this code rather than orphaned by the platform.
 */
export const DEFAULT_RUN_DEADLINE_MS = 120_000;

/**
 * How long an applicant's run lease stays valid if its holder never releases it.
 * Matches OpenAI's own run expiry, so a run orphaned by a killed worker still counts.
 */
const RUN_LEASE_TTL_MS = 10 * 60_000;

const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled', 'expired', 'incomplete']);

export interface RunAssistantOptions {
  /** Maximum time to wait for the run before cancelling it */
  deadlineMs?: number;
  /** Aborting cancels the run, e.g. the incoming Request's signal */
  signal?: AbortSignal;
}

/**
 * Identifies who a run is billed to and when it must stop.
 */
export interface AssistantRunScope {
  ownerId: string;
  signal: AbortSignal;
}

function waitOrAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function cancelRun(threadId: string, runId: string) {
  try {
    await assistantClient.beta.threads.runs.cancel(runId, { thread_id: threadId });
    console.log('Run cancelled:', runId);
  } catch (error) {
    console.error('Run cancellation error:', error);
  }
}

/**
 * Runs an assistant on a thread and waits for completion.
 * The run is cancelled if the deadline elapses, the signal aborts, or polling fails.
 * @param {string} threadId - ID of the thread
 * @param {string} assistantId - ID of the assistant
 * @param {number} [pollInterval=1000] - Interval in ms to check run status
 * @param {RunAssistantOptions} [options] - Deadline and abort signal
 * @returns {Promise<Run>} Completed run
 * @throws {EdgeFunctionError} If run fails, times out, or is aborted
 */
export async function runAssistant(
  threadId: string,
  assistantId: string,
  pollInterval: number = 1000,
  options: RunAssistantOptions = {}
) {
  const deadlineMs = options.deadlineMs ?? DEFAULT_RUN_DEADLINE_MS;
  const stop = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(deadlineMs)])
    : AbortSignal.timeout(deadlineMs);
  let run: { id: string } | undefined;
  let settled = false;
  try {
    if (stop.aborted) throw stop.reason;
    console.log(`Running assistant ${assistantId} on thread ${threadId}`);
    run = await assistantClient.beta.threads.runs.create(threadId, {
      assistant_id: assistantId
    });
    console.log('Run created:', run!.id);

    while (true) {
      if (stop.aborted) throw stop.reason;
      const status = await assistantClient.beta.threads.runs.retrieve(run!.id, { thread_id: threadId });
      if (TERMINAL_RUN_STATUSES.has(status.status)) settled = true;
      console.log('Run status:', status.status);

      if (status.status === 'completed') {
        return status;
      }
      if (status.status === 'failed') {
        throw new Error(`Run failed: ${status.last_error?.message}`);
      }
      if (status.status === 'expired') {
        throw new Error('Run timed out');
      }
      if (status.status === 'requires_action' && status.required_action?.submit_tool_outputs) {
        console.log('Tool calls requested:', status.required_action.submit_tool_outputs.tool_calls);
        const toolCalls = status.required_action.submit_tool_outputs.tool_calls;
        
        // Process each tool call
        const toolOutputs = await Promise.all(toolCalls.map(async (call: {
          id: string;
          function: { name: string; arguments: string };
        }) => {
          if (call.function.name === 'search_literature') {
            const query = JSON.parse(call.function.arguments).query;
            const results = await searchLiterature(query);
            return {
              tool_call_id: call.id,
              output: JSON.stringify(results)
            };
          }
          // Default empty response for unknown tools
          return {
            tool_call_id: call.id,
            output: JSON.stringify({ results: [] })
          };
        }));

        await assistantClient.beta.threads.runs.submitToolOutputs(run!.id, {
          thread_id: threadId,
          tool_outputs: toolOutputs
        });
      }
      if (settled) {
        throw new Error(`Run ended with status ${status.status}`);
      }
      await waitOrAbort(pollInterval, stop);
    }
  } catch (error) {
    if (run && !settled) {
      await cancelRun(threadId, run.id);
    }
    console.error('Assistant run error:', error);
    throw new EdgeFunctionError(
      ERROR_CODES.AI_ERROR,
      `Failed to run assistant: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

let leaseClient: SupabaseClient | undefined;
function getLeaseClient(): SupabaseClient {
  leaseClient ??= createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    { auth: { persistSession: false } }
  );
  return leaseClient;
}

async function releaseRunLease(ownerId: string, token: string) {
  const { error } = await getLeaseClient()
    .from('grant_applications')
    .update({ assistant_run_lease: null, assistant_run_lease_expires_at: null })
    .eq('user_id', ownerId)
    .eq('assistant_run_lease', token);
  if (error) console.error('Run lease release error:', error);
}

/**
 * Takes the applicant's single assistant-run lease, stored on every application they own.
 * The claim only matches applications with no lease, so concurrent requests cannot both win.
 * @returns {Promise<string>} Lease token to release
 * @throws {EdgeFunctionError} 429 if the applicant already has an active run
 */
async function acquireRunLease(ownerId: string): Promise<string> {
  const db = getLeaseClient();
  const busy = () => new EdgeFunctionError(
    ERROR_CODES.CONFLICT,
    'Another AI request is still running for this account. Try again when it finishes.',
    undefined,
    429
  );

  const { data: held, error: heldError } = await db
    .from('grant_applications')
    .select('id, assistant_run_lease, assistant_run_lease_expires_at')
    .eq('user_id', ownerId)
    .not('assistant_run_lease', 'is', null);
  if (heldError) {
    throw new EdgeFunctionError(ERROR_CODES.DB_ERROR, 'Failed to check active AI runs', heldError, 500);
  }
  const now = Date.now();
  for (const row of held ?? []) {
    const expiresAt = row.assistant_run_lease_expires_at ? Date.parse(row.assistant_run_lease_expires_at) : 0;
    if (!(expiresAt <= now)) continue;
    await db
      .from('grant_applications')
      .update({ assistant_run_lease: null, assistant_run_lease_expires_at: null })
      .eq('id', row.id)
      .eq('assistant_run_lease', row.assistant_run_lease);
  }

  const token = crypto.randomUUID();
  const { data: claimed, error: claimError } = await db
    .from('grant_applications')
    .update({
      assistant_run_lease: token,
      assistant_run_lease_expires_at: new Date(now + RUN_LEASE_TTL_MS).toISOString()
    })
    .eq('user_id', ownerId)
    .is('assistant_run_lease', null)
    .select('id');
  if (claimError) {
    throw new EdgeFunctionError(ERROR_CODES.DB_ERROR, 'Failed to reserve AI run', claimError, 500);
  }
  if (!claimed || claimed.length === 0) throw busy();

  // An application created after another request took the lease is unclaimed, so it alone
  // could satisfy the claim above; refuse if any other lease is still on the account.
  const { data: others, error: othersError } = await db
    .from('grant_applications')
    .select('id, assistant_run_lease')
    .eq('user_id', ownerId)
    .not('assistant_run_lease', 'is', null);
  if (othersError || (others ?? []).some((row: { assistant_run_lease: string }) => row.assistant_run_lease !== token)) {
    await releaseRunLease(ownerId, token);
    if (othersError) {
      throw new EdgeFunctionError(ERROR_CODES.DB_ERROR, 'Failed to check active AI runs', othersError, 500);
    }
    throw busy();
  }
  return token;
}

/**
 * Whether a failed assistant call must not be retried or replaced by a fallback run:
 * the request ended, or the applicant already has a run in progress.
 */
export function isRunRefused(scope: AssistantRunScope, error: unknown): boolean {
  return scope.signal.aborted || (error instanceof EdgeFunctionError && error.statusCode === 429);
}

/**
 * Runs an assistant on behalf of an applicant, allowing one active run per applicant.
 * The run is cancelled when scope.signal aborts or the deadline elapses.
 * @param {AssistantRunScope} scope - Applicant the run is billed to and the request's signal
 * @param {string} threadId - ID of the thread
 * @param {string} assistantId - ID of the assistant
 * @returns {Promise<Run>} Completed run
 * @throws {EdgeFunctionError} 429 if the applicant already has an active run, or if the run fails
 */
export async function runAssistantForOwner(
  scope: AssistantRunScope,
  threadId: string,
  assistantId: string
) {
  if (scope.signal.aborted) {
    throw new EdgeFunctionError(ERROR_CODES.AI_ERROR, 'Request was cancelled', undefined, 499);
  }
  const token = await acquireRunLease(scope.ownerId);
  try {
    return await runAssistant(threadId, assistantId, 1000, { signal: scope.signal });
  } finally {
    await releaseRunLease(scope.ownerId, token);
  }
}

/**
 * Gets the latest messages from a thread.
 * @param {string} threadId - ID of the thread
 * @param {object} [options] - Options for listing messages
 * @returns {Promise<Array<ThreadMessage>>} Thread messages
 * @throws {EdgeFunctionError} If message retrieval fails
 */
export async function getMessages(
  threadId: string,
  options: { limit?: number; order?: 'asc' | 'desc' } = {}
) {
  try {
    console.log(`Getting messages from thread ${threadId}`);
    const messages = await assistantClient.beta.threads.messages.list(threadId, options);
    return messages.data;
  } catch (error) {
    console.error('Message retrieval error:', error);
    throw new EdgeFunctionError(
      ERROR_CODES.AI_ERROR,
      `Failed to get messages: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Uploads files to an assistant.
 * @param {string} assistantId - ID of the assistant
 * @param {Array<{ id: string, content: string, name: string }>} files - Array of file objects to upload
 * @returns {Promise<Array>} Uploaded files
 * @throws {EdgeFunctionError} If file upload fails
 */
export async function uploadFilesToAssistant(
  assistantId: string,
  files: Array<{ id: string; content: string; name: string }>
) {
  try {
    console.log(`Uploading ${files.length} files to assistant ${assistantId}`);
    
    const uploadedFiles = await Promise.all(
      files.map(async (file) => {
        // Create a File object from the content
        const fileBlob = new File(
          [file.content],
          file.name,
          { type: 'text/markdown' }
        );

        // Upload file to OpenAI
        const uploadedFile = await assistantClient.files.create({
          file: fileBlob,
          purpose: 'assistants'
        });

        // Attach file to assistant using the create method
        await assistantClient.beta.assistants.files.create(
          assistantId,
          { file_id: uploadedFile.id }
        );

        return uploadedFile;
      })
    );

    console.log('Files uploaded successfully:', uploadedFiles.map(f => f.id));
    return uploadedFiles;
  } catch (error) {
    console.error('File upload error:', error);
    throw new EdgeFunctionError(
      ERROR_CODES.AI_ERROR,
      `Failed to upload files: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Deletes an assistant.
 * @param {string} assistantId - ID of the assistant to delete
 * @returns {Promise<boolean>} True if deletion was successful
 * @throws {EdgeFunctionError} If assistant deletion fails
 */
export async function deleteAssistant(assistantId: string) {
  try {
    console.log(`Deleting assistant ${assistantId}`);
    await assistantClient.beta.assistants.delete(assistantId);
    console.log('Assistant deleted successfully');
    return true;
  } catch (error) {
    console.error('Assistant deletion error:', error);
    throw new EdgeFunctionError(
      ERROR_CODES.AI_ERROR,
      `Failed to delete assistant: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Deletes a vector store.
 * @param {string} vectorStoreId - ID of the vector store to delete
 * @returns {Promise<boolean>} True if deletion was successful
 * @throws {EdgeFunctionError} If vector store deletion fails
 */
export async function deleteVectorStore(vectorStoreId: string) {
  try {
    console.log(`Deleting vector store ${vectorStoreId}`);
    await assistantClient.vectorStores.delete(vectorStoreId);
    console.log('Vector store deleted successfully');
    return true;
  } catch (error) {
    console.error('Vector store deletion error:', error);
    throw new EdgeFunctionError(
      ERROR_CODES.AI_ERROR,
      `Failed to delete vector store: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Deletes a thread.
 * @param {string} threadId - ID of the thread to delete
 * @returns {Promise<boolean>} True if deletion was successful
 * @throws {EdgeFunctionError} If thread deletion fails
 */
export async function deleteThread(threadId: string) {
  try {
    console.log(`Deleting thread ${threadId}`);
    await assistantClient.beta.threads.delete(threadId);
    console.log('Thread deleted successfully');
    return true;
  } catch (error) {
    console.error('Thread deletion error:', error);
    throw new EdgeFunctionError(
      ERROR_CODES.AI_ERROR,
      `Failed to delete thread: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * OpenAI objects to release together.
 */
export interface OpenAIResources {
  assistants?: string[];
  threads?: string[];
  vectorStores?: string[];
}

/**
 * Deletes every listed OpenAI object, continuing past individual failures.
 * @param {OpenAIResources} resources - Objects to delete
 */
export async function releaseOpenAIResources(resources: OpenAIResources) {
  await Promise.allSettled([
    ...(resources.assistants ?? []).map((id) => deleteAssistant(id)),
    ...(resources.threads ?? []).map((id) => deleteThread(id)),
    ...(resources.vectorStores ?? []).map((id) => deleteVectorStore(id))
  ]);
}

/**
 * Saves a newly created thread on an application only while the application has no thread.
 * If another request saved a thread first, the new thread is deleted and the saved one is returned,
 * so concurrent callers never leave an unreferenced thread on the OpenAI account.
 * @param {object} db - Supabase client allowed to update grant_applications
 * @param {string} applicationId - Application to attach the thread to
 * @param {string} threadId - Thread created by the caller
 * @param {string} [ownerId] - When set, only an application owned by this user is updated
 * @returns {Promise<string>} Thread ID stored on the application
 * @throws {EdgeFunctionError} If the thread cannot be stored or resolved
 */
export async function claimApplicationThread(
  db: { from(table: string): any },
  applicationId: string,
  threadId: string,
  ownerId?: string
): Promise<string> {
  let claim = db
    .from('grant_applications')
    .update({ openai_thread_id: threadId })
    .eq('id', applicationId)
    .is('openai_thread_id', null);
  if (ownerId) claim = claim.eq('user_id', ownerId);
  const { data: claimed, error: claimError } = await claim.select('openai_thread_id');

  if (!claimError && claimed && claimed.length > 0) {
    return threadId;
  }

  await releaseOpenAIResources({ threads: [threadId] });
  if (claimError) {
    throw new EdgeFunctionError(ERROR_CODES.DB_ERROR, 'Failed to save thread on application', claimError);
  }

  let lookup = db
    .from('grant_applications')
    .select('openai_thread_id')
    .eq('id', applicationId);
  if (ownerId) lookup = lookup.eq('user_id', ownerId);
  const { data: current, error: lookupError } = await lookup.maybeSingle();

  if (lookupError || !current?.openai_thread_id) {
    throw new EdgeFunctionError(ERROR_CODES.NOT_FOUND, 'Application thread could not be resolved', undefined, 404);
  }
  return current.openai_thread_id;
} 