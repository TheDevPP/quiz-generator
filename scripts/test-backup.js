#!/usr/bin/env node

/**
 * Database Backup System Test Suite
 *
 * Tests the R2-based backup and restore functionality for the SQLite database.
 * Run with: node scripts/test-backup.js
 */

import "dotenv/config";
import { S3Client, ListObjectsV2Command, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { existsSync, unlinkSync } from "fs";
import Database from "better-sqlite3";
import { backupToR2, restoreFromR2 } from "../server/db-backup.js";
import { randomUUID } from "crypto";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// --- Setup ---

const TEST_DB_PATH = join(__dirname, "..", "data", "quiz-test.db");
const R2 = new S3Client({
  region: "auto",
  endpoint: process.env.CLOUDFLARE_R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.CLOUDFLARE_R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY,
  },
});
const BUCKET = process.env.CLOUDFLARE_R2_BUCKET_NAME;

// --- Test Helpers ---

function cleanup() {
  if (existsSync(TEST_DB_PATH)) {
    unlinkSync(TEST_DB_PATH);
  }
}

function createTestDb(path) {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      question_text TEXT NOT NULL,
      correct_answer TEXT NOT NULL,
      explanation TEXT NOT NULL,
      option_a TEXT NOT NULL,
      option_b TEXT NOT NULL,
      option_c TEXT NOT NULL,
      option_d TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_review'
    );
  `);
  return db;
}

function addTestQuestions(db, count) {
  const insert = db.prepare(
    "INSERT INTO questions (id, category, question_text, correct_answer, explanation, option_a, option_b, option_c, option_d) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  for (let i = 0; i < count; i++) {
    insert.run(
      randomUUID(),
      "General Health",
      `Test question ${i + 1}`,
      "A",
      "Test explanation",
      "Correct answer",
      "Wrong answer 1",
      "Wrong answer 2",
      "Wrong answer 3"
    );
  }
}

async function cleanupR2TestBackups() {
  try {
    const listResponse = await R2.send(
      new ListObjectsV2Command({
        Bucket: BUCKET,
        Prefix: "backups/",
      })
    );

    const backups = listResponse.Contents || [];
    for (const backup of backups) {
      await R2.send(
        new DeleteObjectCommand({
          Bucket: BUCKET,
          Key: backup.Key,
        })
      );
    }
  } catch (err) {
    console.error(`Warning: Failed to clean R2 backups: ${err.message}`);
  }
}

// --- Tests ---

async function testEmptyDbProtection() {
  console.log("\n📋 Test: Empty DB Protection");
  console.log("Creating an empty database...");

  cleanup();
  const db = createTestDb(TEST_DB_PATH);

  const result = await backupToR2(db, R2, BUCKET);

  if (!result.backed_up && result.reason === "empty_database") {
    console.log("✅ PASS: Empty database was not backed up");
  } else {
    console.log("❌ FAIL: Empty database should not be backed up");
  }

  db.close();
  cleanup();
}

async function testBasicBackup() {
  console.log("\n📋 Test: Basic Backup");
  console.log("Creating database with 5 test questions...");

  cleanup();
  const db = createTestDb(TEST_DB_PATH);
  addTestQuestions(db, 5);

  console.log("Backing up to R2...");
  const result = await backupToR2(db, R2, BUCKET);

  if (result.backed_up && result.paths.includes("backups/latest.db")) {
    console.log("✅ PASS: Backup created successfully");
    console.log(`   Paths: ${result.paths.join(", ")}`);
  } else {
    console.log("❌ FAIL: Backup failed");
  }

  db.close();
  cleanup();
}

async function testRestore() {
  console.log("\n📋 Test: Restore from R2");
  console.log("Deleting local database...");

  cleanup();

  console.log("Restoring from R2...");
  const result = await restoreFromR2(TEST_DB_PATH, R2, BUCKET);

  if (result.restored) {
    console.log("✅ PASS: Database restored successfully");
    console.log(`   Backup: ${result.backup}`);
    console.log(`   Size: ${(result.size / 1024).toFixed(2)} KB`);

    // Verify data
    const db = new Database(TEST_DB_PATH);
    const count = db.prepare("SELECT COUNT(*) as count FROM questions").get().count;
    db.close();

    if (count === 5) {
      console.log(`✅ PASS: Data verified (${count} questions restored)`);
    } else {
      console.log(`❌ FAIL: Expected 5 questions, got ${count}`);
    }
  } else {
    console.log("❌ FAIL: Restore failed");
    console.log(`   Reason: ${result.reason}`);
  }

  cleanup();
}

async function testR2FailurePath() {
  console.log("\n📋 Test: R2 Failure Path (Invalid Credentials)");
  console.log("Creating R2 client with invalid credentials...");

  cleanup();

  const invalidR2 = new S3Client({
    region: "auto",
    endpoint: process.env.CLOUDFLARE_R2_ENDPOINT,
    credentials: {
      accessKeyId: "invalid_key",
      secretAccessKey: "invalid_secret",
    },
  });

  console.log("Attempting restore with invalid credentials...");

  try {
    await restoreFromR2(TEST_DB_PATH, invalidR2, BUCKET);
    console.log("❌ FAIL: Should have thrown an error");
  } catch (err) {
    console.log("✅ PASS: Correctly threw error on R2 failure");
    console.log(`   Error: ${err.message}`);
  }

  cleanup();
}

async function testNoBackupExists() {
  console.log("\n📋 Test: No Backup Exists (Fresh Start)");
  console.log("Cleaning all R2 backups...");

  await cleanupR2TestBackups();
  cleanup();

  console.log("Attempting restore with no backup...");
  const result = await restoreFromR2(TEST_DB_PATH, R2, BUCKET);

  if (!result.restored && result.reason === "no_backup") {
    console.log("✅ PASS: Correctly handled missing backup (fresh start)");
  } else {
    console.log("❌ FAIL: Should return { restored: false, reason: 'no_backup' }");
  }

  cleanup();
}

async function testDailyBackupRotation() {
  console.log("\n📋 Test: Daily Backup Rotation");
  console.log("Creating backup to generate daily snapshot...");

  cleanup();
  const db = createTestDb(TEST_DB_PATH);
  addTestQuestions(db, 3);

  await backupToR2(db, R2, BUCKET);

  // List daily backups
  const listResponse = await R2.send(
    new ListObjectsV2Command({
      Bucket: BUCKET,
      Prefix: "backups/daily/",
    })
  );

  const dailyBackups = (listResponse.Contents || []).filter(obj => obj.Key.endsWith(".db"));
  const today = new Date().toISOString().split("T")[0];
  const todayBackupExists = dailyBackups.some(b => b.Key.includes(today));

  if (todayBackupExists) {
    console.log("✅ PASS: Daily backup created for today");
    console.log(`   Total daily backups: ${dailyBackups.length}`);
  } else {
    console.log("❌ FAIL: Daily backup not found");
  }

  db.close();
  cleanup();
}

async function testBucketPrivacy() {
  console.log("\n📋 Test: Bucket Privacy (Manual Check)");
  console.log("⚠️  MANUAL TEST REQUIRED:");
  console.log("   1. Go to your Cloudflare R2 dashboard");
  console.log("   2. Check bucket settings for public access");
  console.log("   3. Verify that 'backups/' prefix has NO public access rules");
  console.log("   4. All backup operations use authenticated AWS SDK calls");
  console.log("   ✅ This test suite uses credentials from .env (not public access)");
}

// --- Main ---

async function runTests() {
  console.log("=== Database Backup System Test Suite ===");
  console.log(`R2 Bucket: ${BUCKET}`);
  console.log(`Test DB Path: ${TEST_DB_PATH}`);

  try {
    await testEmptyDbProtection();
    await testBasicBackup();
    await testRestore();
    await testR2FailurePath();
    await testNoBackupExists();
    await testDailyBackupRotation();
    testBucketPrivacy();

    console.log("\n=== All Tests Complete ===");
    console.log("✅ Test suite finished. Review results above.");

  } catch (err) {
    console.error("\n❌ Test suite failed with error:");
    console.error(err);
    process.exit(1);
  } finally {
    cleanup();
  }
}

runTests();
