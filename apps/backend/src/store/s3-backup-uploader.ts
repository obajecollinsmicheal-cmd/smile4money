import { createReadStream, statSync } from "node:fs";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

export interface S3BackupOptions {
  bucket: string;
  region: string;
  prefix?: string;
}

/** Create an uploader that writes encrypted snapshots to a private S3 bucket. */
export function createS3BackupUploader(
  options: S3BackupOptions,
): (filePath: string, objectKey: string) => Promise<void> {
  if (!options.bucket.trim()) {
    throw new Error("BACKUP_S3_BUCKET is required for offsite backups");
  }

  const client = new S3Client({ region: options.region });
  const prefix = options.prefix?.replace(/^\/+|\/+$/g, "");

  return async (filePath, objectKey) => {
    const key = [prefix, objectKey].filter(Boolean).join("/");
    await client.send(
      new PutObjectCommand({
        Bucket: options.bucket,
        Key: key,
        Body: createReadStream(filePath),
        ContentLength: statSync(filePath).size,
        ContentType: "application/octet-stream",
        ServerSideEncryption: "AES256",
      }),
    );
  };
}
