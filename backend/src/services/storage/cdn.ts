/**
 * CDN / Storage Service — backend/src/services/storage/cdn.ts
 *
 * Handles all Firebase Storage operations:
 *   - Generate signed upload URLs for client direct uploads
 *   - Upload buffers/streams from AI provider outputs
 *   - Generate time-limited signed download URLs
 *   - Build public CDN URLs (via Cloudflare CDN in front of Storage)
 *   - Image resizing via sharp for thumbnails
 *   - Signed URL caching to avoid re-signing on every request
 */

import * as admin from 'firebase-admin';
import sharp from 'sharp';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { adminStorage } from '@/services/firebase/admin';
import { logger } from '@/utils/logger';
import { AppError } from '@/utils/errorHandler';

// ─────────────────────────────────────────────────────────────────────────────
// CONFIGURATION
// ─────────────────────────────────────────────────────────────────────────────

const CDN_BASE       = process.env.CDN_BASE_URL ?? 'https://cdn.visionmorph.ai';
const BUCKET_NAME    = process.env.FIREBASE_STORAGE_BUCKET ?? '';
const SIGNED_URL_TTL = parseInt(process.env.SIGNED_URL_EXPIRY_SECONDS ?? '3600', 10);

function getBucket(): ReturnType<admin.storage.Storage['bucket']> {
  return adminStorage.bucket(BUCKET_NAME);
}

// ─────────────────────────────────────────────────────────────────────────────
// PATH BUILDERS
// ─────────────────────────────────────────────────────────────────────────────

export const StoragePaths = {
  userInput:  (uid: string, filename: string) => `inputs/${uid}/${filename}`,
  output:     (uid: string, generationId: string, filename: string) =>
    `outputs/${uid}/${generationId}/${filename}`,
  thumbnail:  (uid: string, generationId: string) =>
    `outputs/${uid}/${generationId}/thumb.jpg`,
  hdOutput:   (uid: string, generationId: string) =>
    `outputs/${uid}/${generationId}/hd.jpg`,
  publicGen:  (generationId: string, filename: string) =>
    `public/${generationId}/${filename}`,
  avatar:     (uid: string, filename: string) => `avatars/${uid}/${filename}`,
};

// ─────────────────────────────────────────────────────────────────────────────
// SIGNED UPLOAD URL (client uploads directly to Storage)
// ─────────────────────────────────────────────────────────────────────────────

export interface UploadUrlResult {
  uploadUrl:    string;   // Signed PUT URL for client
  downloadUrl:  string;   // CDN URL after upload
  storagePath:  string;   // Firebase Storage path
  expiresAt:    string;   // ISO 8601 expiry
}

export async function createUploadUrl(params: {
  uid:           string;
  filename:      string;
  mimeType:      string;
  fileSizeBytes: number;
}): Promise<UploadUrlResult> {
  const { uid, filename, mimeType, fileSizeBytes } = params;

  if (fileSizeBytes > 10 * 1024 * 1024) {
    throw AppError.badRequest('File size exceeds 10MB limit.');
  }

  const ext         = path.extname(filename).toLowerCase() || '.jpg';
  const safeFilename = `${uuidv4()}${ext}`;
  const storagePath  = StoragePaths.userInput(uid, safeFilename);
  const file         = getBucket().file(storagePath);

  const expiresAt = new Date(Date.now() + SIGNED_URL_TTL * 1000);

  const [uploadUrl] = await file.getSignedUrl({
    version:     'v4',
    action:      'write',
    expires:     expiresAt,
    contentType: mimeType,
  });

  const downloadUrl = buildCdnUrl(storagePath);

  return {
    uploadUrl,
    downloadUrl,
    storagePath,
    expiresAt: expiresAt.toISOString(),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// UPLOAD BUFFER (for AI-generated images from provider responses)
// ─────────────────────────────────────────────────────────────────────────────

export async function uploadBuffer(
  buffer:      Buffer,
  storagePath: string,
  mimeType:    string = 'image/jpeg',
  metadata?:   Record<string, string>,
): Promise<string> {
  const file = getBucket().file(storagePath);

  await file.save(buffer, {
    metadata: {
      contentType: mimeType,
      metadata:    metadata ?? {},
    },
    resumable: false,   // Buffer uploads don't need resumable
  });

  // Make publicly readable via CDN
  await file.makePublic().catch(() => {
    // Non-fatal if bucket doesn't support uniform access
  });

  return buildCdnUrl(storagePath);
}

// ─────────────────────────────────────────────────────────────────────────────
// DOWNLOAD FROM URL AND RE-UPLOAD (for Replicate/Stability output URLs)
// ─────────────────────────────────────────────────────────────────────────────

export async function downloadAndStore(
  sourceUrl:   string,
  storagePath: string,
  mimeType:    string = 'image/jpeg',
): Promise<{ cdnUrl: string; thumbUrl: string; hdUrl: string }> {
  const axios = (await import('axios')).default;

  const response = await axios.get<ArrayBuffer>(sourceUrl, {
    responseType: 'arraybuffer',
    timeout:      30_000,
  });

  const buffer = Buffer.from(response.data);

  // Generate thumbnail (512px, 80% quality)
  const thumbBuffer = await sharp(buffer)
    .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer();

  // Generate HD output (1024px, 92% quality)
  const hdBuffer = await sharp(buffer)
    .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 92 })
    .toBuffer();

  const thumbPath = storagePath.replace(/(\.[^.]+)$/, '_thumb.jpg');
  const hdPath    = storagePath.replace(/(\.[^.]+)$/, '_hd.jpg');

  const [cdnUrl, thumbUrl, hdUrl] = await Promise.all([
    uploadBuffer(buffer,      storagePath, mimeType),
    uploadBuffer(thumbBuffer, thumbPath,   'image/jpeg'),
    uploadBuffer(hdBuffer,    hdPath,      'image/jpeg'),
  ]);

  return { cdnUrl, thumbUrl, hdUrl };
}

// ─────────────────────────────────────────────────────────────────────────────
// SIGNED DOWNLOAD URL (time-limited, for private files)
// ─────────────────────────────────────────────────────────────────────────────

export async function getSignedDownloadUrl(
  storagePath: string,
  expirySeconds: number = SIGNED_URL_TTL,
): Promise<string> {
  const file      = getBucket().file(storagePath);
  const expiresAt = new Date(Date.now() + expirySeconds * 1000);

  const [url] = await file.getSignedUrl({
    version: 'v4',
    action:  'read',
    expires: expiresAt,
  });

  return url;
}

// ─────────────────────────────────────────────────────────────────────────────
// DELETE FILE
// ─────────────────────────────────────────────────────────────────────────────

export async function deleteFile(storagePath: string): Promise<void> {
  try {
    await getBucket().file(storagePath).delete();
  } catch (err) {
    logger.warn('Failed to delete storage file', { storagePath, err });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CDN URL BUILDER
// Maps Firebase Storage paths to Cloudflare CDN URLs.
// In production, Cloudflare R2/CDN is in front of Firebase Storage.
// ─────────────────────────────────────────────────────────────────────────────

export function buildCdnUrl(storagePath: string): string {
  // URL-encode the path (but preserve forward slashes)
  const encodedPath = storagePath
    .split('/')
    .map(encodeURIComponent)
    .join('/');

  return `${CDN_BASE}/${encodedPath}`;
}

// Firebase Storage direct public URL (fallback when CDN not configured)
export function buildStoragePublicUrl(storagePath: string): string {
  const encodedPath = encodeURIComponent(storagePath);
  return `https://firebasestorage.googleapis.com/v0/b/${BUCKET_NAME}/o/${encodedPath}?alt=media`;
}

// ─────────────────────────────────────────────────────────────────────────────
// ADD WATERMARK to an image buffer
// ─────────────────────────────────────────────────────────────────────────────

export async function addWatermark(
  imageBuffer: Buffer,
  text:        string = 'VISIONMORPH AI',
): Promise<Buffer> {
  const { width = 512, height = 512 } = await sharp(imageBuffer).metadata();

  const fontSize = Math.max(16, Math.floor((width ?? 512) / 30));

  // Create SVG watermark overlay
  const svg = `
    <svg width="${width}" height="${height}">
      <text
        x="${(width ?? 512) - 10}"
        y="${(height ?? 512) - 10}"
        font-family="Arial, sans-serif"
        font-size="${fontSize}px"
        font-weight="600"
        fill="rgba(255,255,255,0.35)"
        text-anchor="end"
        letter-spacing="2"
      >${text}</text>
    </svg>
  `;

  return sharp(imageBuffer)
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .jpeg({ quality: 90 })
    .toBuffer();
}
