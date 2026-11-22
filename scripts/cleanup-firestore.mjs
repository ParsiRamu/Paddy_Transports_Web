#!/usr/bin/env node
/**
 * scripts/cleanup-firestore.mjs
 *
 * Safe Firestore Cleanup & Purge Script for Harikrishna Transports.
 *
 * Supports:
 *   --precheck / --dry-run : Inspect what documents would be deleted without deleting anything
 *   --toDate <YYYY-MM-DD>  : Filter records up to this date (or 'today')
 *   --fromDate <YYYY-MM-DD>: Filter records starting from this date
 *   --collections <list>   : Comma-separated list of collections to target
 *   --include-masters      : Also include master data (farmers, workers, drivers, etc.)
 *   --include-undated      : Include documents that have no recognizable date field
 *   --backup               : Export matching documents to a JSON file before deleting
 *   --confirm / -y         : Skip interactive confirmation prompt
 *   --include-config       : Allow deleting 'config' (STRICTLY guarded and skipped by default)
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { initializeApp } from 'firebase/app';
import {
  getFirestore,
  collection,
  getDocs,
  doc,
  writeBatch,
} from 'firebase/firestore';

// ---------------------------------------------------------------------------
// 1. Configuration & Default Collections
// ---------------------------------------------------------------------------

// Operational transactional collections (default targets for cleanup)
const OPERATIONAL_COLLECTIONS = [
  'paddy_journeys',
  'truck_sheets',
  'driver_data',
  'farmer_aadhaar',
];

// Master lookup collections (kept safe unless --include-masters is passed)
const MASTER_COLLECTIONS = [
  'farmers',
  'workers',
  'drivers',
  'vehicles',
  'rice_mills',
  'kayidhas',
];

// Critical system collections (NEVER deleted unless explicitly requested with --include-config)
const PROTECTED_COLLECTIONS = ['config'];

// ---------------------------------------------------------------------------
// 2. Parse CLI Arguments
// ---------------------------------------------------------------------------

function parseArgs() {
  const args = process.argv.slice(2);
  const options = {
    precheck: false,
    toDate: null,
    fromDate: null,
    collections: null,
    includeMasters: false,
    includeUndated: false,
    backup: false,
    confirm: false,
    includeConfig: false,
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--precheck' || arg === '--dry-run') {
      options.precheck = true;
    } else if (arg === '--toDate' || arg === '--to') {
      options.toDate = args[++i];
    } else if (arg === '--fromDate' || arg === '--from') {
      options.fromDate = args[++i];
    } else if (arg === '--collections' || arg === '-c') {
      options.collections = args[++i]?.split(',').map((c) => c.trim()).filter(Boolean);
    } else if (arg === '--include-masters') {
      options.includeMasters = true;
    } else if (arg === '--include-undated') {
      options.includeUndated = true;
    } else if (arg === '--backup') {
      options.backup = true;
    } else if (arg === '--confirm' || arg === '-y') {
      options.confirm = true;
    } else if (arg === '--include-config') {
      options.includeConfig = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    }
  }

  // Resolve 'today' keyword
  const getTodayStr = () => {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  };

  if (options.toDate && options.toDate.toLowerCase() === 'today') {
    options.toDate = getTodayStr();
  }
  if (options.fromDate && options.fromDate.toLowerCase() === 'today') {
    options.fromDate = getTodayStr();
  }

  return options;
}

// ---------------------------------------------------------------------------
// 3. Environment Loader
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 4. Date Normalization Helper
// ---------------------------------------------------------------------------

function extractDocDate(data) {
  // Check 'date' field: "YYYY-MM-DD"
  if (typeof data.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(data.date)) {
    return data.date.slice(0, 10);
  }
  // Check 'date' field: "DD-MM-YYYY"
  if (typeof data.date === 'string' && /^\d{2}-\d{2}-\d{4}/.test(data.date)) {
    const [dd, mm, yyyy] = data.date.split('-');
    return `${yyyy}-${mm}-${dd}`;
  }

  // Check createdAt or updatedAt Timestamp/Date
  const ts = data.createdAt || data.date || data.updatedAt;
  if (ts) {
    let dateObj = null;
    if (typeof ts.toDate === 'function') {
      dateObj = ts.toDate();
    } else if (ts.seconds != null) {
      dateObj = new Date(ts.seconds * 1000);
    } else if (ts instanceof Date) {
      dateObj = ts;
    } else if (typeof ts === 'string') {
      const parsed = new Date(ts);
      if (!Number.isNaN(parsed.getTime())) dateObj = parsed;
    }
    if (dateObj && !Number.isNaN(dateObj.getTime())) {
      const y = dateObj.getFullYear();
      const m = String(dateObj.getMonth() + 1).padStart(2, '0');
      const d = String(dateObj.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// 5. User Confirmation Prompt
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 6. Help Banner
// ---------------------------------------------------------------------------

function printHelp() {
  console.log(`
========================================================================
  FIRESTORE CLEANUP & PURGE UTILITY — HARIKRISHNA TRANSPORTS
========================================================================

USAGE:
  node scripts/cleanup-firestore.mjs [options]

OPTIONS:
  --precheck / --dry-run    Safe simulation mode. Scans Firestore, lists document
                            counts and date ranges, but DOES NOT delete anything.

  --toDate <YYYY-MM-DD>     Delete documents up to this date (inclusive).
                            Accepts 'today' or a specific date like '2026-11-21'.

  --fromDate <YYYY-MM-DD>   Delete documents on or after this date (inclusive).

  --collections <col1,col2> Target only specific collections (e.g. paddy_journeys,truck_sheets).

  --include-masters         Also include master lookup collections:
                            (farmers, workers, drivers, vehicles, rice_mills, kayidhas).
                            Default: false (masters are protected).

  --include-undated         Include documents that do not have a recognizable date.
                            Default: false (undated records are preserved during date filtering).

  --backup                  Saves a local JSON backup of all matching documents
                            before deleting them (e.g. backup_firestore_2026-11-21.json).

  --confirm / -y            Skip interactive confirmation prompt.

  --include-config          Allows targeting the 'config' collection (auth & rates).
                            Default: false (STRICTLY PROTECTED).

EXAMPLES:
  # 1. Inspect what records exist up to today (safe dry run, deletes nothing):
  node scripts/cleanup-firestore.mjs --precheck --toDate today

  # 2. Delete all operational records up to today with backup:
  node scripts/cleanup-firestore.mjs --toDate today --backup

  # 3. Delete records between two specific dates:
  node scripts/cleanup-firestore.mjs --fromDate 2026-04-01 --toDate 2026-11-21

  # 4. Delete only truck_sheets up to today:
  node scripts/cleanup-firestore.mjs --collections truck_sheets --toDate today
========================================================================
`);
}

// ---------------------------------------------------------------------------
// 7. Main Execution Flow
// ---------------------------------------------------------------------------

async function main() {
  const options = parseArgs();

  if (options.help) {
    printHelp();
    return;
  }

  console.log(`
┌─────────────────────────────────────────────────────────────┐
│          FIRESTORE CLEANUP & PURGE SCRIPT                   │
└─────────────────────────────────────────────────────────────┘`);

  // Load environment variables
  const env = loadEnv();
  const apiKey = env.VITE_FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY;
  const projectId = env.VITE_FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID;

  if (!apiKey || !projectId) {
    console.error('❌ Error: Firebase environment variables not found in .env.');
    console.error('Please ensure VITE_FIREBASE_API_KEY and VITE_FIREBASE_PROJECT_ID are set.');
    process.exit(1);
  }

  console.log(`🔗 Project ID: ${projectId}`);
  console.log(`🛡️ Mode: ${options.precheck ? '🔍 PRECHECK (DRY-RUN - NO CHANGES)' : '⚠️ LIVE DELETION'}`);
  if (options.fromDate) console.log(`📅 From Date (inclusive): ${options.fromDate}`);
  if (options.toDate) console.log(`📅 To Date (inclusive):   ${options.toDate}`);

  // Determine target collections
  let targets = [];
  if (options.collections && options.collections.length > 0) {
    targets = options.collections;
  } else {
    targets = [...OPERATIONAL_COLLECTIONS];
    if (options.includeMasters) {
      targets.push(...MASTER_COLLECTIONS);
    }
  }

  // Filter out protected collections unless explicitly authorized
  targets = targets.filter((col) => {
    if (PROTECTED_COLLECTIONS.includes(col)) {
      if (!options.includeConfig) {
        console.log(`🔒 Note: Collection '${col}' is protected (auth/rates) and skipped.`);
        return false;
      }
    }
    return true;
  });

  console.log(`📂 Collections to scan: ${targets.join(', ')}`);
  console.log('─────────────────────────────────────────────────────────────');

  // Initialize Firebase Client
  const app = initializeApp({
    apiKey,
    authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || process.env.VITE_FIREBASE_AUTH_DOMAIN,
    projectId,
    storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || process.env.VITE_FIREBASE_STORAGE_BUCKET,
    messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || process.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
    appId: env.VITE_FIREBASE_APP_ID || process.env.VITE_FIREBASE_APP_ID,
  });

  const db = getFirestore(app);

  const matchedDocsByCollection = new Map();
  let totalMatched = 0;
  let totalScanned = 0;

  console.log('\n⏳ Scanning collections in Firestore...');

  for (const colName of targets) {
    try {
      const colRef = collection(db, colName);
      const snapshot = await getDocs(colRef);
      totalScanned += snapshot.size;

      const matched = [];
      let undatedCount = 0;

      for (const docSnap of snapshot.docs) {
        const data = docSnap.data();
        const docDate = extractDocDate(data);

        let matches = true;

        if (options.fromDate || options.toDate) {
          if (!docDate) {
            undatedCount++;
            matches = options.includeUndated;
          } else {
            if (options.fromDate && docDate < options.fromDate) {
              matches = false;
            }
            if (options.toDate && docDate > options.toDate) {
              matches = false;
            }
          }
        }

        if (matches) {
          matched.push({
            id: docSnap.id,
            path: `${colName}/${docSnap.id}`,
            date: docDate || 'N/A',
            data,
          });
        }
      }

      matchedDocsByCollection.set(colName, {
        totalInCol: snapshot.size,
        matched,
        undatedCount,
      });
      totalMatched += matched.length;

      console.log(
        `  • ${colName.padEnd(18)} Total: ${String(snapshot.size).padStart(4)} | Matched for deletion: ${String(matched.length).padStart(4)}${
          undatedCount > 0 && !options.includeUndated ? ` (Skipped ${undatedCount} undated)` : ''
        }`
      );
    } catch (err) {
      console.error(`  ❌ Failed to scan collection '${colName}':`, err.message);
    }
  }

  console.log('\n─────────────────────────────────────────────────────────────');
  console.log(`📊 Total Documents Scanned: ${totalScanned}`);
  console.log(`🎯 Total Documents Matched: ${totalMatched}`);
  console.log('─────────────────────────────────────────────────────────────');

  if (totalMatched === 0) {
    console.log('\n✅ No documents matched the specified criteria. Nothing to delete.');
    return;
  }

  // Precheck / Dry-run Mode
  if (options.precheck) {
    console.log('\n🔍 [PRECHECK SUMMARY] All matching documents have been identified above.');
    console.log('   No changes were made to your Firestore database.');
    console.log('   To proceed with deletion, re-run the command without --precheck.');
    return;
  }

  // Optional Backup
  if (options.backup) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupFileName = `backup_firestore_${timestamp}.json`;
    const backupData = {};
    for (const [colName, info] of matchedDocsByCollection.entries()) {
      backupData[colName] = info.matched.map((m) => ({
        id: m.id,
        date: m.date,
        data: m.data,
      }));
    }
    fs.writeFileSync(backupFileName, JSON.stringify(backupData, null, 2), 'utf8');
    console.log(`\n💾 Backup saved successfully: ${backupFileName}`);
  }

  // Confirmation prompt if not skipped with -y / --confirm
  if (!options.confirm) {
    console.log(`\n⚠️  WARNING: You are about to PERMANENTLY DELETE ${totalMatched} document(s).`);
    console.log('   This action CANNOT be undone.');
    const answer = await askQuestion('\n👉 Are you sure you want to proceed? Type "yes" to confirm: ');
    if (answer !== 'yes' && answer !== 'y') {
      console.log('❌ Deletion cancelled by user. No documents were changed.');
      return;
    }
  }

  // Batch Deletion (Firestore limit: max 500 writes per batch)
  console.log('\n🗑️  Executing deletion in batches...');
  const BATCH_SIZE = 450;
  let batch = writeBatch(db);
  let batchOpsCount = 0;
  let deletedCount = 0;
  let batchIndex = 1;

  for (const [colName, info] of matchedDocsByCollection.entries()) {
    for (const docItem of info.matched) {
      const docRef = doc(db, colName, docItem.id);
      batch.delete(docRef);
      batchOpsCount++;
      deletedCount++;

      if (batchOpsCount >= BATCH_SIZE) {
        console.log(`   Committing batch #${batchIndex} (${batchOpsCount} documents)...`);
        await batch.commit();
        batchIndex++;
        batch = writeBatch(db);
        batchOpsCount = 0;
      }
    }
  }

  if (batchOpsCount > 0) {
    console.log(`   Committing final batch #${batchIndex} (${batchOpsCount} documents)...`);
    await batch.commit();
  }

  console.log('\n─────────────────────────────────────────────────────────────');
  console.log(`🎉 SUCCESS: Successfully deleted ${deletedCount} document(s) from Firestore!`);
  console.log('─────────────────────────────────────────────────────────────\n');
}

main().catch((err) => {
  console.error('\n❌ Fatal execution error:', err);
  process.exit(1);
});
