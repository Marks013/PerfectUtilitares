CREATE TABLE "PdfFileDeletion" (
    "jobId" TEXT NOT NULL PRIMARY KEY,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX "PdfFileDeletion_availableAt_idx" ON "PdfFileDeletion" ("availableAt");

-- Cascaded deletes take this path too. A short delay lets an in-flight worker
-- observe its missing job and stop before the collector removes the files.
CREATE FUNCTION queue_pdf_file_deletion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO "PdfFileDeletion" ("jobId", "availableAt")
    VALUES (OLD.id, CURRENT_TIMESTAMP + INTERVAL '2 minutes')
    ON CONFLICT ("jobId") DO NOTHING;
    RETURN OLD;
END;
$$;

CREATE TRIGGER pdf_job_queue_file_deletion
AFTER DELETE ON "PdfJob"
FOR EACH ROW EXECUTE FUNCTION queue_pdf_file_deletion();
