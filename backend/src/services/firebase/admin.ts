/**
 * Firebase Admin SDK — backend/src/services/firebase/admin.ts
 *
 * Initialises the Admin SDK exactly once (singleton pattern).
 * Supports two credential modes:
 *   1. FIREBASE_SERVICE_ACCOUNT_PATH — path to JSON key file
 *   2. FIREBASE_SERVICE_ACCOUNT_JSON — inline JSON (for containerised envs)
 *   3. Application Default Credentials — for GCP/Cloud Run with Workload Identity
 */

import * as admin from 'firebase-admin';
import path from 'path';
import { logger } from '@/utils/logger';

// ─────────────────────────────────────────────────────────────────────────────
// CREDENTIAL RESOLUTION
// ─────────────────────────────────────────────────────────────────────────────

function resolveCredential(): admin.credential.Credential {
  const jsonStr  = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const jsonPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;

  if (jsonStr) {
    try {
      const serviceAccount = JSON.parse(jsonStr) as admin.ServiceAccount;
      logger.info('[Firebase Admin] Using inline service account JSON');
      return admin.credential.cert(serviceAccount);
    } catch {
      throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.');
    }
  }

  if (jsonPath) {
    const resolved = path.resolve(jsonPath);
    logger.info(`[Firebase Admin] Using service account file: ${resolved}`);
    return admin.credential.cert(resolved);
  }

  // Application Default Credentials (GCP environment)
  logger.info('[Firebase Admin] Using Application Default Credentials');
  return admin.credential.applicationDefault();
}

// ─────────────────────────────────────────────────────────────────────────────
// SINGLETON INITIALISATION
// ─────────────────────────────────────────────────────────────────────────────

let _app: admin.app.App | null = null;

export function getFirebaseAdmin(): admin.app.App {
  if (_app) return _app;

  if (admin.apps.length > 0) {
    _app = admin.apps[0]!;
    return _app;
  }

  const projectId     = process.env.FIREBASE_PROJECT_ID;
  const storageBucket = process.env.FIREBASE_STORAGE_BUCKET;

  if (!projectId) {
    throw new Error('FIREBASE_PROJECT_ID environment variable is required.');
  }

  _app = admin.initializeApp({
    credential:     resolveCredential(),
    projectId,
    storageBucket:  storageBucket ?? `${projectId}.appspot.com`,
  });

  logger.info(`[Firebase Admin] Initialised. Project: ${projectId}`);
  return _app;
}

// Ensure initialised on module load
getFirebaseAdmin();

// ─────────────────────────────────────────────────────────────────────────────
// TYPED SERVICE EXPORTS
// ─────────────────────────────────────────────────────────────────────────────

export const adminApp = (): admin.app.App => getFirebaseAdmin();

/** Firestore Admin instance */
export const db: admin.firestore.Firestore = admin.firestore();

/** Firebase Auth Admin instance */
export const adminAuth: admin.auth.Auth = admin.auth();

/** Firebase Storage Admin */
export const adminStorage: admin.storage.Storage = admin.storage();

/** Server timestamp sentinel */
export const serverTimestamp = (): admin.firestore.FieldValue =>
  admin.firestore.FieldValue.serverTimestamp();

/** Firestore field increment */
export const increment = (n: number): admin.firestore.FieldValue =>
  admin.firestore.FieldValue.increment(n);

/** Firestore array union */
export const arrayUnion = (...items: unknown[]): admin.firestore.FieldValue =>
  admin.firestore.FieldValue.arrayUnion(...items);

/** Firestore array remove */
export const arrayRemove = (...items: unknown[]): admin.firestore.FieldValue =>
  admin.firestore.FieldValue.arrayRemove(...items);

// ─────────────────────────────────────────────────────────────────────────────
// TOKEN VERIFICATION
// ─────────────────────────────────────────────────────────────────────────────

export async function verifyIdToken(
  idToken: string,
): Promise<admin.auth.DecodedIdToken> {
  return adminAuth.verifyIdToken(idToken, /* checkRevoked */ true);
}

export async function getUserRecord(uid: string): Promise<admin.auth.UserRecord> {
  return adminAuth.getUser(uid);
}

// ─────────────────────────────────────────────────────────────────────────────
// CUSTOM CLAIMS (for admin role)
// ─────────────────────────────────────────────────────────────────────────────

export async function setAdminClaim(uid: string): Promise<void> {
  await adminAuth.setCustomUserClaims(uid, { admin: true });
}

export async function revokeRefreshTokens(uid: string): Promise<void> {
  await adminAuth.revokeRefreshTokens(uid);
}
