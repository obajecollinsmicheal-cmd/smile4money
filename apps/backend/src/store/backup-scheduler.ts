import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  backupFileName,
  backupSqliteDatabase,
  decryptBackupFile,
  encryptBackupFile,
  pruneBackups,
  restoreSqliteDatabase,
  verifySqliteBackup,
} from "./sqlite-backup.js";

export interface BackupDatabase {
  name: string;
  path: string;
}

export interface BackupResult {
  database: string;
  ok: boolean;
  backupPath?: string;
  error?: string;
}

export interface BackupSchedulerOptions {
  databases: BackupDatabase[];
  backupDir: string;
  intervalMs: number;
  retentionMs: number;
  encryptionKey: string;
  upload: (filePath: string, objectKey: string) => Promise<void>;
}

export class BackupScheduler extends EventEmitter {
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<BackupResult[]>;

  constructor(private readonly options: BackupSchedulerOptions) {
    super();
    if (!options.encryptionKey) {
      throw new Error("BACKUP_ENCRYPTION_KEY is required for automated backups");
    }
    if (!options.upload) {
      throw new Error("An offsite backup uploader is required");
    }
    if (options.databases.length === 0) {
      throw new Error("At least one database must be configured for backup");
    }
    if (!Number.isSafeInteger(options.intervalMs) || options.intervalMs <= 0) {
      throw new Error("Backup interval must be a positive integer");
    }
    if (!Number.isFinite(options.retentionMs) || options.retentionMs <= 0) {
      throw new Error("Backup retention must be a positive duration");
    }
  }

  runOnce(now = new Date()): Promise<BackupResult[]> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.runCycle(now).finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  start(): void {
    if (this.timer) return;
    const run = () => {
      void this.runOnce().catch((error: unknown) => {
        this.emit("scheduler_error", error);
      });
    };
    run();
    this.timer = setInterval(run, this.options.intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.inFlight;
  }

  async restore(backupPath: string, targetPath: string) {
    if (!backupPath.endsWith(".enc")) {
      return restoreSqliteDatabase(backupPath, targetPath);
    }

    const temporaryDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), "oracle-backup-restore-"),
    );
    const decryptedPath = path.join(
      temporaryDirectory,
      path.basename(backupPath, ".enc"),
    );
    try {
      decryptBackupFile(backupPath, this.options.encryptionKey, decryptedPath);
      return await restoreSqliteDatabase(decryptedPath, targetPath);
    } finally {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  }

  private async runCycle(now: Date): Promise<BackupResult[]> {
    const results: BackupResult[] = [];
    fs.mkdirSync(this.options.backupDir, { recursive: true });

    for (const database of this.options.databases) {
      let plainBackupPath: string | undefined;
      let encryptedBackupPath: string | undefined;
      try {
        const fileName = backupFileName(database.path, now);
        plainBackupPath = path.join(this.options.backupDir, fileName);
        await backupSqliteDatabase(database.path, plainBackupPath);
        const verification = await verifySqliteBackup(plainBackupPath);
        if (!verification.ok) {
          throw new Error(
            `backup verification failed: ${verification.integrity.join("; ")}`,
          );
        }

        encryptedBackupPath = encryptBackupFile(
          plainBackupPath,
          this.options.encryptionKey,
        );
        const objectKey = path.posix.join(
          database.name,
          path.basename(encryptedBackupPath),
        );
        await this.options.upload(encryptedBackupPath, objectKey);

        const result: BackupResult = {
          database: database.name,
          backupPath: encryptedBackupPath,
          ok: true,
        };
        results.push(result);
        this.emit("backup", result);
      } catch (error) {
        if (
          plainBackupPath &&
          plainBackupPath !== encryptedBackupPath &&
          fs.existsSync(plainBackupPath)
        ) {
          fs.rmSync(plainBackupPath, { force: true });
        }
        const result: BackupResult = {
          database: database.name,
          ...(encryptedBackupPath ? { backupPath: encryptedBackupPath } : {}),
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
        results.push(result);
        this.emit("backup", result);
      }

      try {
        pruneBackups(
          this.options.backupDir,
          database.path,
          this.options.retentionMs,
          now.getTime(),
        );
      } catch (error) {
        this.emit("scheduler_error", error);
      }
    }

    return results;
  }
}
