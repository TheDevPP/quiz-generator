#!/usr/bin/env node

import "dotenv/config";
import { S3Client } from "@aws-sdk/client-s3";
import { restoreFromR2 } from "../server/db-backup.js";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// --- Parse CLI args ---

const args = process.argv.slice(2);
let targetPath = process.env.DB_PATH || join(__dirname, "..", "data", "quiz.db");

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--to-path" && args[i + 1]) {
    targetPath = args[i + 1];
    i++;
  }
}

// --- R2 Client ---

const R2 = new S3Client({
  region: "auto",
  endpoint: process.env.CLOUDFLARE_R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.CLOUDFLARE_R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY,
  },
});

const BUCKET = process.env.CLOUDFLARE_R2_BUCKET_NAME;

// --- Main ---

console.log("=== Database Restore Tool ===");
console.log(`Target path: ${targetPath}`);
console.log(`R2 bucket: ${BUCKET}`);
console.log("");

try {
  const result = await restoreFromR2(targetPath, R2, BUCKET);

  if (result.restored) {
    console.log("");
    console.log("✅ Restore successful!");
    console.log(`   Backup: ${result.backup}`);
    console.log(`   Size: ${(result.size / 1024).toFixed(2)} KB`);
    process.exit(0);
  } else {
    console.log("");
    console.log("⚠️  No backup found in R2");
    console.log(`   Reason: ${result.reason}`);
    console.log("   The database will start fresh when the server runs.");
    process.exit(0);
  }
} catch (err) {
  console.log("");
  console.log("❌ Restore failed");
  console.log(`   Error: ${err.message}`);
  process.exit(1);
}
