#!/usr/bin/env node
/**
 * scripts/restore-firestore.mjs
 *
 * Safe Firestore Restore Utility for Harikrishna Transports.
 * Restores documents back to Firestore from a local backup JSON file.
 *
 * USAGE:
 *   node scripts/restore-firestore.mjs [backup_file.json] [options]
 *
 * OPTIONS:
 *   --confirm / -y    Skip interactive confirmation prompt
 *   --help / -h       Show help banner
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { initializeApp } from 'firebase/app';
import {
  getFirestore,
  doc,
  writeBatch,
  Timestamp,
} from 'firebase/firestore';

function loadEnv() {
  const envPath = path.resolve('.env');
  if (!fs.existsSync(envPath)) return {};
  const content = fs.readFileSync(envPath, 'utf8');
  const env = {};
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx !== -1) {
      env[trimmed.slice(0, eqIdx).trim()] = trimmed.slice(eqIdx + 1).trim();
    }
  }
  return env;
}

function askQuestion(query) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) =>
    rl.question(query, (ans) => {
      rl.close();
      resolve(ans.trim().toLowerCase());
    })
  );
}

// Rehydrate timestamps from serialized JSON objects
function reviveFirestoreTypes(obj) {
  if (obj === null || typeof obj !== 'object') return obj;

  if (Array.isArray(obj)) {
    return obj.map(reviveFirestoreTypes);
  }

  // Check if object is a serialized Firestore Timestamp
  if (
    typeof obj.seconds === 'number' &&
    typeof obj.nanoseconds === 'number' &&
    Object.keys(obj).length === 2
  ) {
    return new Timestamp(obj.seconds, obj.nanoseconds);
  }

  const result = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      result[key] = reviveFirestoreTypes(value);
    }
  }
  return result;
}

function findLatestBackup() {
  const files = fs
    .readdirSync('.')
    .filter((f) => f.startsWith('backup_firestore_') && f.endsWith('.json'))
    .sort()
    .reverse();
  return files[0] || null;
}

async function main() {
  const args = process.argv.slice(2);
  let backupFile = null;
  let confirm = false;

  for (const arg of args) {
    if (arg === '--confirm' || arg === '-y') {
      confirm = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`
USAGE:
  node scripts/restore-firestore.mjs [backup_file.json]

EXAMPLES:
  # Restore from a specific backup:
  node scripts/restore-firestore.mjs backup_firestore_2026-11-21T05-55-10.json

  # Restore from the most recent backup automatically:
  node scripts/restore-firestore.mjs
`);
      return;
    } else if (!arg.startsWith('-')) {
      backupFile = arg;
    }
  }

  if (!backupFile) {
    backupFile = findLatestBackup();
    if (!backupFile) {
      console.error('❌ Error: No backup file specified and no backup_firestore_*.json found in current directory.');
      console.error('Usage: node scripts/restore-firestore.mjs <backup_file.json>');
      process.exit(1);
    }
    console.log(`ℹ️ No file specified. Automatically using most recent backup: ${backupFile}`);
  }

  if (!fs.existsSync(backupFile)) {
    console.error(`❌ Error: Backup file '${backupFile}' does not exist.`);
    process.exit(1);
  }

  console.log(`
┌─────────────────────────────────────────────────────────────┐
│          FIRESTORE RESTORE UTILITY                          │
└─────────────────────────────────────────────────────────────┘`);

  const raw = fs.readFileSync(backupFile, 'utf8');
  let backupData = null;
  try {
    backupData = JSON.parse(raw);
  } catch (err) {
    console.error(`❌ Error parsing backup JSON file:`, err.message);
    process.exit(1);
  }

  const env = loadEnv();
  const apiKey = env.VITE_FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY;
  const projectId = env.VITE_FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID;

  if (!apiKey || !projectId) {
    console.error('❌ Error: Firebase environment variables not found in .env.');
    process.exit(1);
  }

  console.log(`🔗 Project ID: ${projectId}`);
  console.log(`📂 Backup File: ${backupFile}`);
  console.log('─────────────────────────────────────────────────────────────');

  let totalDocsToRestore = 0;
  console.log('\n📋 Contents of Backup File:');
  for (const [colName, docs] of Object.entries(backupData)) {
    const count = Array.isArray(docs) ? docs.length : 0;
    totalDocsToRestore += count;
    console.log(`  • ${colName.padEnd(20)}: ${String(count).padStart(4)} records`);
  }
  console.log('─────────────────────────────────────────────────────────────');
  console.log(`🎯 Total Documents to Restore: ${totalDocsToRestore}`);
  console.log('─────────────────────────────────────────────────────────────');

  if (totalDocsToRestore === 0) {
    console.log('⚠️ No documents found inside the backup file. Nothing to restore.');
    return;
  }

  if (!confirm) {
    const ans = await askQuestion('\n👉 Restore these documents back into Firestore? Type "yes" to confirm: ');
    if (ans !== 'yes' && ans !== 'y') {
      console.log('❌ Restore cancelled. No changes were made.');
      return;
    }
  }

  // Initialize Firebase
  const app = initializeApp({
    apiKey,
    authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || process.env.VITE_FIREBASE_AUTH_DOMAIN,
    projectId,
    storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || process.env.VITE_FIREBASE_STORAGE_BUCKET,
    messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || process.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
    appId: env.VITE_FIREBASE_APP_ID || process.env.VITE_FIREBASE_APP_ID,
  });
  const db = getFirestore(app);

  console.log('\n⏳ Restoring documents in batches...');
  const BATCH_SIZE = 450;
  let batch = writeBatch(db);
  let batchOpsCount = 0;
  let restoredCount = 0;
  let batchIndex = 1;

  for (const [colName, docs] of Object.entries(backupData)) {
    for (const item of docs) {
      const docRef = doc(db, colName, item.id);
      const restoredData = reviveFirestoreTypes(item.data);
      batch.set(docRef, restoredData, { merge: true });
      batchOpsCount++;
      restoredCount++;

      if (batchOpsCount >= BATCH_SIZE) {
        console.log(`   Committing restore batch #${batchIndex} (${batchOpsCount} documents)...`);
        await batch.commit();
        batchIndex++;
        batch = writeBatch(db);
        batchOpsCount = 0;
      }
    }
  }

  if (batchOpsCount > 0) {
    console.log(`   Committing final restore batch #${batchIndex} (${batchOpsCount} documents)...`);
    await batch.commit();
  }

  console.log('\n─────────────────────────────────────────────────────────────');
  console.log(`🎉 SUCCESS: Successfully restored ${restoredCount} document(s) back into Firestore!`);
  console.log('─────────────────────────────────────────────────────────────\n');
}

main().catch((err) => {
  console.error('\n❌ Fatal error during restore:', err);
  process.exit(1);
});
