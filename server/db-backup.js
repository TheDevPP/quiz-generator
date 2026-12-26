import { PutObjectCommand, ListObjectsV2Command, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { createWriteStream, mkdirSync, readFileSync, unlinkSync } from "fs";
import { dirname, join } from "path";
import { pipeline } from "stream/promises";
import { tmpdir } from "os";
import Database from "better-sqlite3";

// --- Backup to R2 ---

export async function backupToR2(db, r2Client, bucket) {
  let tempBackupPath = null;

  try {
    // Never backup an empty database
    const questionCount = db.prepare("SELECT COUNT(*) as count FROM questions").get().count;
    if (questionCount === 0) {
      console.log("[Backup] Skipping backup: database has 0 questions");
      return { backed_up: false, reason: "empty_database" };
    }

    // Create a consistent backup using SQLite's backup API
    // This ensures we get a point-in-time snapshot even with concurrent writes
    tempBackupPath = join(tmpdir(), `quiz-backup-${Date.now()}.db`);
    const backupPromise = db.backup(tempBackupPath);
    await backupPromise;

    // Read the backup file as a buffer
    const buffer = readFileSync(tempBackupPath);

    const backedUpPaths = [];

    // Upload as latest.db (always overwrite)
    await r2Client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: "backups/latest.db",
        Body: buffer,
        ContentType: "application/x-sqlite3",
      })
    );
    backedUpPaths.push("backups/latest.db");

    // Upload as daily backup if today's doesn't exist yet
    const today = new Date().toISOString().split("T")[0]; // YYYY-MM-DD
    const dailyKey = `backups/daily/${today}.db`;

    try {
      await r2Client.send(new HeadObjectCommand({ Bucket: bucket, Key: dailyKey }));
      // Daily backup already exists for today, skip
    } catch (err) {
      if (err.name === "NotFound" || err.$metadata?.httpStatusCode === 404) {
        // Daily backup doesn't exist, create it
        await r2Client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: dailyKey,
            Body: buffer,
            ContentType: "application/x-sqlite3",
          })
        );
        backedUpPaths.push(dailyKey);
      } else {
        throw err; // Real error, not just 404
      }
    }

    console.log(`[Backup] Uploaded to R2: ${backedUpPaths.join(", ")} (${(buffer.length / 1024).toFixed(2)} KB)`);

    // Clean up old daily backups
    await cleanOldDailyBackups(r2Client, bucket);

    return { backed_up: true, paths: backedUpPaths };
  } catch (err) {
    console.error(`[Backup] Failed to backup to R2: ${err.message}`);
    throw err;
  } finally {
    // Clean up temporary backup file
    if (tempBackupPath) {
      try {
        unlinkSync(tempBackupPath);
      } catch (err) {
        // Ignore cleanup errors
      }
    }
  }
}

// --- Restore from R2 ---

export async function restoreFromR2(dbPath, r2Client, bucket) {
  try {
    // Try to download latest.db
    const getResponse = await r2Client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: "backups/latest.db",
      })
    );

    // Ensure directory exists
    mkdirSync(dirname(dbPath), { recursive: true });

    // Write to disk
    const writeStream = createWriteStream(dbPath);
    await pipeline(getResponse.Body, writeStream);

    const size = getResponse.ContentLength || 0;
    console.log(`[Restore] Database restored to ${dbPath} from backups/latest.db (${(size / 1024).toFixed(2)} KB)`);
    return { restored: true, backup: "backups/latest.db", size };
  } catch (err) {
    // Check if it's a "not found" error (no backup exists)
    if (err.name === "NoSuchKey" || err.$metadata?.httpStatusCode === 404) {
      console.log("[Restore] No backup found in R2 (backups/latest.db does not exist)");
      return { restored: false, reason: "no_backup" };
    }

    // Any other error (network, auth, etc.) should halt startup
    console.error(`[Restore] FATAL: Failed to restore from R2: ${err.message}`);
    throw err;
  }
}

// --- Clean Old Daily Backups ---

export async function cleanOldDailyBackups(r2Client, bucket, keepDays = 14) {
  try {
    const listResponse = await r2Client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: "backups/daily/",
      })
    );

    const dailyBackups = (listResponse.Contents || [])
      .filter((obj) => obj.Key.endsWith(".db"))
      .sort((a, b) => {
        // Sort by filename (YYYY-MM-DD.db) descending
        const dateA = a.Key.split("/").pop().replace(".db", "");
        const dateB = b.Key.split("/").pop().replace(".db", "");
        return dateB.localeCompare(dateA);
      });

    if (dailyBackups.length <= keepDays) {
      return; // Nothing to clean
    }

    const toDelete = dailyBackups.slice(keepDays);
    console.log(`[Cleanup] Deleting ${toDelete.length} old daily backup(s)`);

    for (const backup of toDelete) {
      await r2Client.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: backup.Key,
        })
      );
      console.log(`[Cleanup] Deleted: ${backup.Key}`);
    }
  } catch (err) {
    console.error(`[Cleanup] Failed to clean old daily backups: ${err.message}`);
  }
}

// --- Debounced Backup Scheduler ---

let backupTimer = null;

export function scheduleBackup(db, r2Client, bucket) {
  // Clear existing timer
  if (backupTimer) {
    clearTimeout(backupTimer);
  }

  // Schedule new backup in 10 seconds
  backupTimer = setTimeout(async () => {
    backupTimer = null; // Clear reference
    try {
      await backupToR2(db, r2Client, bucket);
    } catch (err) {
      // Non-blocking: log error but don't crash the server
      console.error(`[Backup] Scheduled backup failed: ${err.message}`);
    }
  }, 10000); // 10 seconds
}

// --- Flush Pending Backup (for graceful shutdown) ---

export async function flushPendingBackup(db, r2Client, bucket) {
  if (backupTimer) {
    console.log("[Backup] Flushing pending backup before shutdown");
    clearTimeout(backupTimer);
    backupTimer = null;
    try {
      await backupToR2(db, r2Client, bucket);
    } catch (err) {
      console.error(`[Backup] Failed to flush pending backup: ${err.message}`);
    }
  }
}
