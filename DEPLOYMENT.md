# Deployment Guide

Step-by-step guide for deploying VisionMorph AI to production — backend, admin dashboard, App Store, and Google Play.

---

## Table of Contents

1. [Backend → Railway](#1-backend--railway)
2. [Firebase Production Setup](#2-firebase-production-setup)
3. [Admin Dashboard → Railway](#3-admin-dashboard--railway)
4. [iOS → App Store](#4-ios--app-store)
5. [Android → Google Play](#5-android--google-play)
6. [Post-Launch Checklist](#6-post-launch-checklist)

---

## 1. Backend → Railway

### Create Railway project

```bash
# Install Railway CLI
npm i -g @railway/cli

# Login
railway login

# Create project
railway init

# Link to GitHub repository
railway link
```

### Configure Railway services

Create three services in Railway Dashboard:

| Service | Start Command | Memory |
|---|---|---|
| `api` | `node dist/index.js` | 1 GB |
| `worker` | `node dist/services/queue/startWorkers.js` | 2 GB |
| `redis` | Use Railway's Redis plugin | 512 MB |

### Set environment variables in Railway

In Railway Dashboard → Project → Variables, add all variables from `backend/.env.example`:

```bash
# Essential — set these first
FIREBASE_PROJECT_ID=visionmorph-ai-prod
FIREBASE_SERVICE_ACCOUNT_JSON=<paste entire JSON string>
FIREBASE_STORAGE_BUCKET=visionmorph-ai-prod.appspot.com
REDIS_URL=${{Redis.REDIS_URL}}   # Railway provides this automatically
NODE_ENV=production

# API service only
ENABLE_WORKERS=false
ENABLE_JOBS=true

# Worker service only
ENABLE_WORKERS=true
ENABLE_JOBS=false
PHOTO_WORKER_CONCURRENCY=3
VIDEO_WORKER_CONCURRENCY=2
```

### Deploy

```bash
# Deploy via GitHub Actions (recommended — triggered on push to main)
git push origin main

# Or manual deploy
railway up --service api
railway up --service worker
```

### Verify deployment

```bash
curl https://api.visionmorph.ai/health
# Expected: {"status":"ok","timestamp":"..."}
```

### Custom domain

Railway Dashboard → Service → Settings → Custom Domain:
```
api.visionmorph.ai → api service
```

---

## 2. Firebase Production Setup

### Create production project

```bash
firebase projects:create visionmorph-ai-prod --display-name "VisionMorph AI (Production)"
firebase use visionmorph-ai-prod
```

### Enable services

In Firebase Console for the production project:

1. **Authentication** → Enable Google Sign-In, Apple Sign-In (iOS), Phone
2. **Firestore** → Create database → Start in production mode → Region: `asia-south1` (Mumbai)
3. **Storage** → Get started → Region: `asia-south1`
4. **Cloud Messaging** → No action needed (automatically enabled)

### Deploy rules and indexes

```bash
firebase deploy --only firestore:rules,firestore:indexes,storage
```

Index building takes 5–15 minutes. Monitor in Console → Firestore → Indexes.

### Configure FCM for push notifications

```bash
# Add Firebase to iOS app
# Console → Project Settings → iOS app → Add app
# Download GoogleService-Info.plist → apps/mobile/GoogleService-Info.plist

# Add Firebase to Android app
# Console → Project Settings → Android app → Add app
# Download google-services.json → apps/mobile/google-services.json
```

### Set up App Store Server Notifications (Apple)

1. App Store Connect → Your App → App Information → App Store Server Notifications
2. Set URL: `https://api.visionmorph.ai/webhooks/apple`
3. Select: **Production server** + **Version 2**
4. Copy App-Specific Shared Secret → `APPLE_SHARED_SECRET` env var

### Set up Google Play RTDN (Google)

1. Google Cloud Console → Pub/Sub → Create topic: `visionmorph-play-rtdn`
2. Create subscription → Push → URL: `https://api.visionmorph.ai/webhooks/google`
3. Google Play Console → Monetize → Subscriptions → Real-time developer notifications
4. Enable → Set topic: `projects/your-project/topics/visionmorph-play-rtdn`

### Set up Razorpay webhooks

1. Razorpay Dashboard → Webhooks → Add Webhook
2. URL: `https://api.visionmorph.ai/webhooks/razorpay`
3. Events: `subscription.activated`, `subscription.charged`, `subscription.halted`, `subscription.cancelled`, `payment.failed`
4. Copy webhook secret → `RAZORPAY_WEBHOOK_SECRET`

---

## 3. Admin Dashboard → Railway

```bash
# Create admin service in Railway
railway init --name admin

# Set variables
# FIREBASE_PROJECT_ID=visionmorph-ai-prod
# FIREBASE_SERVICE_ACCOUNT_JSON=<JSON string>
# NEXTAUTH_SECRET=<generate with: openssl rand -base64 32>
# NEXTAUTH_URL=https://admin.visionmorph.ai
# ADMIN_EMAILS=admin@visionmorph.ai,cto@visionmorph.ai
# GOOGLE_CLIENT_ID=<from Google OAuth credentials>
# GOOGLE_CLIENT_SECRET=<from Google OAuth credentials>

# Start command
# cd admin && node .next/standalone/server.js

# Custom domain
# admin.visionmorph.ai
```

### Google OAuth setup for admin

1. Google Cloud Console → APIs & Services → Credentials → Create OAuth 2.0 Client
2. Authorized redirect URIs: `https://admin.visionmorph.ai/api/auth/callback/google`
3. Copy Client ID + Secret → `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`

---

## 4. iOS → App Store

### Prerequisites

- Apple Developer Program membership ($99/year)
- Mac with Xcode 15+ installed
- Apple Developer account with appropriate role (Admin or App Manager)

### Step 1: Configure EAS credentials

```bash
cd apps/mobile

# Configure iOS credentials
eas credentials --platform ios

# Select: Build credentials → Production
# EAS will automatically create:
#   - Distribution Certificate
#   - App Store Provisioning Profile
# Or upload existing credentials
```

### Step 2: Configure app.json for production

Verify `apps/mobile/app.json`:
```json
{
  "expo": {
    "name": "VisionMorph AI",
    "slug": "visionmorph-ai",
    "version": "1.0.0",
    "ios": {
      "bundleIdentifier": "com.visionmorph.ai",
      "buildNumber": "1",
      "infoPlist": {
        "NSCameraUsageDescription": "Take photos for AI transformation",
        "NSPhotoLibraryUsageDescription": "Choose photos for AI transformation",
        "NSPhotoLibraryAddUsageDescription": "Save your AI creations to Photos"
      }
    }
  }
}
```

### Step 3: Configure App Store Connect

1. App Store Connect → Apps → New App
2. Platform: iOS · Name: VisionMorph AI
3. Bundle ID: `com.visionmorph.ai`
4. SKU: `visionmorph-ai-ios`
5. User access: Full access

### Step 4: Required App Store assets

Prepare in the required dimensions:

| Asset | Dimensions | Required |
|---|---|---|
| App Icon | 1024×1024 px (no alpha) | ✅ |
| iPhone 6.7" screenshots | 1290×2796 px (×3 min) | ✅ |
| iPhone 6.5" screenshots | 1242×2688 px (×3 min) | ✅ |
| iPad 12.9" screenshots | 2048×2732 px (×3 min) | If iPad supported |
| Preview video | 15–30 seconds, 1080p | Optional |

Use Figma or Simulator to capture screenshots. Required screens:
1. Onboarding / AI transformation showcase
2. Style selection grid
3. Before / After comparison
4. Generation in progress
5. Paywall / Premium features

### Step 5: App Store metadata

Prepare in English (and Hindi for Indian market):

```
App Name: VisionMorph AI
Subtitle: AI Photo & Video Transformation

Keywords (100 chars max):
ai photo editor,face swap,ai art,photo transform,ai filter,beauty,portrait,anime,digital art

Description (4000 chars max):
Transform yourself with VisionMorph AI — the most advanced AI photo and video transformation app.

✦ 200+ AI Styles — Fantasy warrior, anime, mughal emperor, Hollywood actor, and more
✨ Instant AI Magic — Professional results in under 60 seconds
🎬 AI Video Creation — Bring your AI portraits to life with cinematic videos
👑 Premium Quality — 4K resolution with zero watermarks

HOW IT WORKS:
1. Upload your photo
2. Choose from 200+ AI styles
3. Watch AI transform you in seconds
4. Share with one tap

SUBSCRIPTION:
• 3-day free trial (₹10)
• Monthly Premium: ₹499/month
• Yearly Ultra: ₹2,999/year
• Auto-renews until cancelled

Privacy Policy: https://visionmorph.ai/privacy
Terms of Service: https://visionmorph.ai/terms

Support URL: https://visionmorph.ai/support
Marketing URL: https://visionmorph.ai
```

### Step 6: Configure In-App Purchases

App Store Connect → Your App → In-App Purchases:

| Product | Type | Reference Name | Product ID |
|---|---|---|---|
| Weekly Premium | Auto-Renewable | Weekly Premium | `com.visionmorph.ai.weekly` |
| Monthly Premium | Auto-Renewable | Monthly Premium | `com.visionmorph.ai.monthly` |
| Yearly Ultra | Auto-Renewable | Yearly Ultra | `com.visionmorph.ai.yearly` |
| 100 Credits | Consumable | 100 Credits | `com.visionmorph.ai.credits.100` |
| 300 Credits | Consumable | 300 Credits | `com.visionmorph.ai.credits.300` |
| 800 Credits | Consumable | 800 Credits | `com.visionmorph.ai.credits.800` |
| 2000 Credits | Consumable | 2000 Credits | `com.visionmorph.ai.credits.2000` |

For each subscription, create:
- Subscription Group: "VisionMorph Premium"
- Localizations in English + Hindi
- Review screenshot (use an actual screenshot from the app)
- Enable: "Offer a free trial" → 3 days (requires payment method)

Get Shared Secret: App Store Connect → App → Subscriptions → App-Specific Shared Secret
→ Copy to `APPLE_SHARED_SECRET`

### Step 7: Build for production

```bash
# Production build
eas build --platform ios --profile production

# Wait for build (10-25 minutes)
# EAS will notify via email when complete
```

### Step 8: Submit to TestFlight

```bash
# Submit latest build to TestFlight
eas submit --platform ios --latest

# Or manually upload in App Store Connect → TestFlight
```

Add external testers in TestFlight → External Testing → Add Group → Add testers.
Note: External TestFlight requires App Store review (~24 hours for first submission).

### Step 9: Submit for App Store Review

1. App Store Connect → Your App → App Store → Prepare for Submission
2. Fill all required fields (screenshots, description, categories)
3. App Review Information:
   - Demo account: `demo@visionmorph.ai` / `Demo123!`
   - Notes: "AI photo transformation app. Subscription required for premium styles. Free trial available."
4. Click Submit for Review

**Review timeline:** 24–48 hours for initial review. Common rejections:
- Missing privacy policy URL → add to app.json + App Store Connect
- Screenshot guidelines not followed → must show actual app UI
- IAP not configured before submission → configure all products first

---

## 5. Android → Google Play

### Prerequisites

- Google Play Developer account ($25 one-time)
- Google Play app created in Play Console

### Step 1: Create Play Console app

1. Google Play Console → Create app
2. App name: VisionMorph AI
3. Default language: English (United States)
4. App / Game: App
5. Free / Paid: Free

### Step 2: Configure EAS for Android

```bash
cd apps/mobile

# Configure Android credentials
eas credentials --platform android

# EAS will create a keystore automatically
# Or: eas credentials --platform android --create-keystore

# IMPORTANT: Download and securely backup your keystore
# Losing it means you can never update the app
eas credentials --platform android
# Select: Build credentials → Download
```

### Step 3: Required Play Store assets

| Asset | Dimensions | Required |
|---|---|---|
| App Icon | 512×512 px | ✅ |
| Feature Graphic | 1024×500 px | ✅ |
| Phone screenshots | 1080×1920 px (×2 min, ×8 max) | ✅ |
| Tablet screenshots | 1200×1920 px | Recommended |
| Promo video | YouTube URL, 30s–2min | Optional |

### Step 4: Play Store metadata

```
App name: VisionMorph AI (50 chars)
Short description (80 chars): Transform photos & videos with 200+ AI styles instantly
Full description (4000 chars): [same structure as iOS, adapted for Play Store tone]

Category: Photography
Content rating: Everyone (run content rating questionnaire)
Target audience: 18+
```

### Step 5: Configure Play Billing

1. Play Console → Your app → Monetize → Products → Subscriptions
2. Create subscription products matching IAP IDs above
3. Link to subscription group: "VisionMorph Premium"
4. Set base plan pricing per country (INR pricing for India)

Configure Real-Time Developer Notifications (RTDN) per Section 2 above.

Get service account credentials:
1. Google Play Console → Setup → API access → Link to Google Cloud project
2. Google Cloud Console → IAM → Service Accounts → Create service account
3. Role: `roles/androidpublisher.developer`
4. Download JSON key → `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`

### Step 6: Build for production

```bash
# Production build
eas build --platform android --profile production

# Wait for build (15-30 minutes)
```

### Step 7: Submit to Internal Testing

```bash
# Submit to internal test track first
eas submit --platform android --latest --track internal
```

Internal testing has no review process — share with up to 100 testers immediately.
Add testers: Play Console → Testing → Internal Testing → Testers → Add email list.

### Step 8: Promote to Production

Path: Internal → Closed Testing (Alpha) → Open Testing (Beta) → Production

For initial launch:
1. Play Console → Testing → Internal Testing → Create new release
2. Upload the AAB from EAS
3. Test thoroughly on internal track (at least 3 days)
4. Promote: Actions → Promote release → Production
5. Set rollout percentage: start at 10%, increase over 48h

**Review timeline:** 3–7 days for new apps. Common rejections:
- Privacy policy missing → must be a public URL
- Permissions justification → explain each permission in metadata
- Financial regulations → payment flow must match declared policies

---

## 6. Post-Launch Checklist

### Day 1

- [ ] Verify Stripe webhooks are receiving events
- [ ] Verify Razorpay webhooks are receiving events
- [ ] Test a trial subscription end-to-end on production
- [ ] Verify push notifications are delivered (iOS + Android)
- [ ] Check PostHog is receiving events from production
- [ ] Monitor Railway logs for errors
- [ ] Verify admin dashboard is accessible
- [ ] Test AI generation on production (photo + video)

### Week 1

- [ ] Check Firestore index build status (all indexes built)
- [ ] Monitor BullMQ queue depths in admin dashboard
- [ ] Review App Store / Play Store review comments
- [ ] Set up Railway autoscaling if needed
- [ ] Configure Cloudflare CDN caching rules
- [ ] Set up PagerDuty / OpsGenie alerts for:
  - Railway service downtime
  - Redis memory > 80%
  - BullMQ failed jobs > 10/hour
  - Stripe webhook failures
- [ ] Export PostHog dashboard for weekly KPIs

### Ongoing

| Task | Frequency |
|---|---|
| Review moderation queue | Daily |
| Check trial conversion rate | Weekly |
| Review AI provider costs vs revenue | Weekly |
| Update security rules if schema changes | Per release |
| Rotate service account keys | Quarterly |
| Update Firebase Admin SDK | Monthly |
| Review App Store / Play Store ratings | Weekly |
| Update screenshots if UI changes significantly | Per major release |

---

## Rollback Procedures

### Backend rollback

```bash
# Railway: deploy previous Docker image
railway rollback --service api

# Or redeploy specific commit
git checkout <previous-commit>
railway up --service api
```

### Mobile app rollback

Neither App Store nor Play Store allows true rollbacks. Instead:
1. Fix the critical bug immediately
2. Build + submit emergency patch version
3. For Play Store: use Staged Rollout — stop rollout at 0% to prevent new installs
4. For App Store: contact App Store Review for expedited review (for critical bugs)

### Firestore rules rollback

```bash
# Revert to previous rules
git checkout <previous-commit> -- firestore.rules
firebase deploy --only firestore:rules
```

---

## Monitoring & Alerting

### Key metrics to monitor

| Metric | Tool | Alert threshold |
|---|---|---|
| API latency p99 | Railway metrics | > 5s |
| API error rate | PostHog / Railway | > 1% |
| BullMQ failed jobs | Bull Board | > 10/hour |
| Redis memory | Railway | > 80% |
| Generation success rate | PostHog | < 90% |
| Stripe webhook failures | Stripe Dashboard | Any failure |
| Firestore read cost | Firebase Console | > 100K reads/day |
| Storage egress | Firebase Console | > 10GB/day |

### Support escalation

1. **Level 1 (user-facing):** In-app chat → support@visionmorph.ai
2. **Level 2 (technical):** GitHub Issues (internal) → Slack #incidents
3. **Level 3 (critical):** PagerDuty → on-call engineer
4. **Level 4 (data breach):** Immediate → CTO + Legal

---

*Last updated: See git log for latest version*
