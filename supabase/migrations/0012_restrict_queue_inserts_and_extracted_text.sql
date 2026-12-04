-- Restrict client queue inserts and cap extracted text.
--
-- Pull request #16 edited supabase/migrations/0005_document_processing_queue.sql,
-- which is already applied on main (0001 through 0010, plus 0011). This
-- migration applies that same change on top of the existing schema instead of
-- rewriting 0005.

-- Owners can write extracted_text through the Data API, and the vectorize
-- worker embeds whatever is stored. Cap it at MAX_FILE_SIZE from the
-- extract-text function so it never exceeds what a permitted upload yields.
ALTER TABLE public.grant_application_documents
ADD CONSTRAINT grant_application_documents_extracted_text_size
CHECK (octet_length(extracted_text) <= 10485760);

ALTER TABLE public.grant_application_section_documents
ADD CONSTRAINT grant_application_section_documents_extracted_text_size
CHECK (octet_length(extracted_text) <= 10485760);

-- The row stays 'extracted'. The worker claims it by moving it from
-- 'extracted' to 'vectorizing', so only rows extract-text finished are run.
CREATE OR REPLACE FUNCTION notify_vectorize_function()
RETURNS TRIGGER AS $$
DECLARE
  edge_function_url text;
  payload jsonb;
  request_id bigint;
  response record;
BEGIN
  edge_function_url := 'https://lzzqttfkqbskoqxwpair.functions.supabase.co/vectorize-worker';

  payload := jsonb_build_object(
    'type', 'DOCUMENT_EXTRACTED',
    'document_id', NEW.document_id,
    'document_type', NEW.document_type,
    'status', NEW.status
  );

  SELECT net.http_post(
    url := edge_function_url,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || private.get_config('service_role_key')
    ),
    body := payload
  ) INTO request_id;

  -- Wait up to 5 seconds for response
  PERFORM pg_sleep(0.5);

  SELECT * INTO response
  FROM net._http_response
  WHERE id = request_id;

  -- Log the response
  PERFORM log_processing_event(
    NEW.document_id,
    NEW.document_type,
    'Edge function response',
    jsonb_build_object(
      'request_id', request_id,
      'status_code', response.status_code,
      'content', response.content,
      'error', response.error_msg
    )
  );

  -- Handle errors
  IF response.status_code >= 400 OR response.error_msg IS NOT NULL OR response.timed_out THEN
    UPDATE document_processing_queue
    SET status = 'failed',
        error = COALESCE(response.error_msg, 'HTTP ' || response.status_code)
    WHERE id = NEW.id
      AND status = 'extracted';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Data API callers may only enqueue a document for extraction. The worker
-- picks rows by status and created_at, so those and the other processing
-- fields are always set here, not taken from the request.
CREATE OR REPLACE FUNCTION enforce_client_queue_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;

  NEW.status := 'pending';
  NEW.attempts := 0;
  NEW.error := NULL;
  NEW.created_at := NOW();
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS enforce_client_queue_insert
  ON document_processing_queue;

CREATE TRIGGER enforce_client_queue_insert
  BEFORE INSERT ON document_processing_queue
  FOR EACH ROW
  EXECUTE FUNCTION enforce_client_queue_insert();

DROP POLICY IF EXISTS "Users can queue their own documents"
  ON document_processing_queue;

CREATE POLICY "Users can queue their own documents"
  ON document_processing_queue
  FOR INSERT
  TO authenticated
  WITH CHECK (
    status = 'pending'
    AND (
      (
        document_type = 'application'
        AND EXISTS (
          SELECT 1 FROM grant_application_documents gad
          JOIN grant_applications ga ON gad.grant_application_id = ga.id
          WHERE gad.id = document_id
          AND ga.user_id = auth.uid()
        )
      )
      OR
      (
        document_type = 'section'
        AND EXISTS (
          SELECT 1 FROM grant_application_section_documents gasd
          JOIN grant_application_section gas ON gasd.grant_application_section_id = gas.id
          JOIN grant_applications ga ON gas.grant_application_id = ga.id
          WHERE gasd.id = document_id
          AND ga.user_id = auth.uid()
        )
      )
    )
  );
