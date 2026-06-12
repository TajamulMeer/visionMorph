# VisionMorph AI

AI-powered photo and video transformation platform for mobile (iOS + Android).

## Tech Stack

| Layer | Technology |
|---|---|
| Mobile | React Native (Expo 51) · TypeScript · Zustand · MMKV |
| Backend | Node.js 20 · Express · Firebase Admin · BullMQ |
| AI | Replicate · Stability AI · RunwayML · Kling AI |
| Payments | Stripe · Razorpay · Apple IAP · Google Play Billing |
| Database | Firebase Firestore |
| Storage | Firebase Storage + Cloudflare CDN |
| Queue | Redis (BullMQ) |
| Admin | Next.js 14 · Recharts · Tailwind CSS |
| CI/CD | GitHub Actions · Railway · EAS (Expo) |

## Repository Structure

```
visionmorph-ai/
├── apps/mobile/          # Expo React Native app
│   ├── app/              # Expo Router screens
│   └── src/              # components, hooks, services, store
├── backend/              # Express API server
│   └── src/
│       ├── api/          # routes + middleware
│       ├── services/     # firebase, ai, payment, queue, notifications
│       ├── jobs/         # scheduled cron jobs
│       └── utils/        # logger, errorHandler, analytics
├── admin/                # Next.js admin dashboard
│   ├── app/              # Next.js pages + API routes
│   ├── components/       # UI + chart components
│   └── lib/              # Firebase Admin queries
├── packages/shared/      # Shared TypeScript types
├── firestore.rules       # Firestore security rules
├── firestore.indexes.json # Composite indexes
├── storage.rules         # Storage security rules
├── firebase.json         # Firebase project config
└── docker-compose.yml    # Local dev services
```

---

## Prerequisites

| Tool | Minimum Version |
|---|---|
| Node.js | 20.x |
| Yarn | 1.22.x (classic) |
| Docker + Docker Compose | latest |
| Firebase CLI | `npm i -g firebase-tools` |
| EAS CLI | `npm i -g eas-cli` |
| Expo CLI | `npm i -g expo-cli` |

---

## Quick Start — Local Development

### 1. Clone and install dependencies

```bash
git clone https://github.com/your-org/visionmorph-ai.git
cd visionmorph-ai
yarn install
```

### 2. Firebase project setup

```bash
# Login to Firebase
firebase login

# Create a new Firebase project (or use existing)
firebase projects:create visionmorph-ai-dev

# Select project
firebase use visionmorph-ai-dev

# Enable Firestore and Storage in Firebase Console:
# Console → Firestore Database → Create database (production mode)
# Console → Storage → Get started

# Deploy security rules and indexes
firebase deploy --only firestore:rules,firestore:indexes,storage
```

### 3. Configure environment variables

```bash
# Backend
cp backend/.env.example backend/.env

# Edit backend/.env with your values:
# FIREBASE_PROJECT_ID=visionmorph-ai-dev
# FIREBASE_SERVICE_ACCOUNT_PATH=./serviceAccountKey.json
# STRIPE_SECRET_KEY=sk_test_...
# REPLICATE_API_TOKEN=r8_...
# (see backend/.env.example for all required variables)
```

Download your Firebase service account key:
```
Firebase Console → Project Settings → Service Accounts → Generate new private key
Save as: backend/serviceAccountKey.json  (this file is .gitignored)
```

### 4. Start local services (Redis + API + Worker)

```bash
# Start Redis, API, and Worker
docker compose up

# Or start just Redis if you prefer running the API directly
docker compose up redis

# Run API outside Docker (hot-reload)
yarn backend

# Run workers in a separate terminal
yarn workspace @visionmorph/backend worker
```

### 5. Mobile app setup

```bash
# Create Expo project if not already linked
cd apps/mobile
eas init --id your-eas-project-id

# Configure mobile environment
cp .env.example .env.local
# Edit .env.local:
# EXPO_PUBLIC_API_URL=http://localhost:3000/api/v1
# EXPO_PUBLIC_FIREBASE_API_KEY=...
# (see apps/mobile/.env.example)

# Start Expo (use development client, not Expo Go)
cd ../..
yarn mobile
```

### 6. Admin dashboard

```bash
cd admin
cp .env.example .env.local
# FIREBASE_PROJECT_ID=visionmorph-ai-dev
# FIREBASE_SERVICE_ACCOUNT_PATH=../backend/serviceAccountKey.json
# NEXTAUTH_SECRET=any-random-string
# NEXTAUTH_URL=http://localhost:3001
# ADMIN_EMAILS=your@email.com

yarn dev   # http://localhost:3001
```

---

## Firebase Setup

### Required Firebase services

Enable these in the Firebase Console:

1. **Authentication** — Google Sign-In provider
2. **Firestore Database** — In production mode
3. **Storage** — Default bucket
4. **Cloud Messaging** — For push notifications

### Firestore composite indexes

Firestore needs composite indexes for the app's multi-field queries. Deploy them:

```bash
firebase deploy --only firestore:indexes
```

This creates ~25 composite indexes. It takes 5–10 minutes for all to build.

### Security rules deployment

```bash
# Deploy both Firestore and Storage rules
firebase deploy --only firestore:rules,storage

# Verify rules in Firebase Console → Rules Playground
```

---

## Stripe Setup

### Test mode (development)

```bash
# Install Stripe CLI
brew install stripe/stripe-cli/stripe

# Login
stripe login

# Forward webhooks to local API
stripe listen --forward-to localhost:3000/webhooks/stripe

# Copy webhook signing secret from CLI output → STRIPE_WEBHOOK_SECRET
```

### Create products and prices

```bash
# Create products in Stripe Dashboard → Products, or via CLI:
stripe products create --name "VisionMorph Monthly Premium"
stripe prices create \
  --unit-amount=49900 \
  --currency=inr \
  --recurring[interval]=month \
  --product=prod_xxx
```

Copy the price IDs to `backend/.env`:
```
STRIPE_MONTHLY_PRICE_ID=price_xxx
STRIPE_WEEKLY_PRICE_ID=price_xxx
STRIPE_YEARLY_PRICE_ID=price_xxx
```

---

## Razorpay Setup

```bash
# Create subscription plans in Razorpay Dashboard → Subscriptions → Plans
# Or via API:
curl -X POST https://api.razorpay.com/v1/plans \
  -u $RAZORPAY_KEY_ID:$RAZORPAY_KEY_SECRET \
  -d '{"period":"monthly","interval":1,"item":{"name":"VisionMorph Monthly","amount":49900,"currency":"INR"}}'

# Copy plan IDs to .env:
# RAZORPAY_MONTHLY_PLAN_ID=plan_xxx
```

---

## Replicate Setup

1. Sign up at [replicate.com](https://replicate.com)
2. Copy API token → `REPLICATE_API_TOKEN`
3. For webhook support (async generation), set `REPLICATE_WEBHOOK_URL=https://your-api.railway.app`

---

## Building the Mobile App

### Development build (required for native modules)

```bash
# iOS simulator
eas build --platform ios --profile development:simulator

# Android device
eas build --platform android --profile development:device

# Install on device using QR code in Expo Go is NOT supported
# (native modules require a custom dev client)
```

### Production build

```bash
# Configure credentials first (Apple + Google)
eas credentials

# Build
eas build --platform all --profile production
```

---

## Running Tests

```bash
# Type checking (all packages)
yarn type-check

# Linting
yarn lint

# Backend unit tests (when added)
yarn workspace @visionmorph/backend test
```

---

## Environment Variables Reference

### Backend (backend/.env)

| Variable | Required | Description |
|---|---|---|
| `FIREBASE_PROJECT_ID` | ✅ | Firebase project ID |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | ✅* | Inline JSON key (*or use PATH) |
| `FIREBASE_SERVICE_ACCOUNT_PATH` | ✅* | Path to key file |
| `FIREBASE_STORAGE_BUCKET` | ✅ | Storage bucket name |
| `REDIS_URL` | ✅ | Redis connection URL |
| `REPLICATE_API_TOKEN` | ✅ | Replicate API token |
| `STRIPE_SECRET_KEY` | ✅ | Stripe secret key (sk_) |
| `STRIPE_WEBHOOK_SECRET` | ✅ | Stripe webhook signing secret |
| `STRIPE_MONTHLY_PRICE_ID` | ✅ | Stripe monthly price ID |
| `RAZORPAY_KEY_ID` | ✅ | Razorpay key ID |
| `RAZORPAY_KEY_SECRET` | ✅ | Razorpay key secret |
| `APPLE_SHARED_SECRET` | ⚡ | App Store shared secret (iOS) |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` | ⚡ | Play service account (Android) |
| `STABILITY_AI_API_KEY` | ⚡ | Stability AI (fallback provider) |
| `RUNWAYML_API_KEY` | ⚡ | RunwayML (video generation) |
| `KLING_ACCESS_KEY` | ⚡ | Kling AI key |
| `KLING_SECRET_KEY` | ⚡ | Kling AI secret |
| `POSTHOG_API_KEY` | ⚡ | PostHog analytics |
| `CDN_BASE_URL` | ⚡ | Cloudflare CDN base URL |

✅ = Required · ⚡ = Optional (feature degrades gracefully)

### Mobile (apps/mobile/.env.local)

| Variable | Description |
|---|---|
| `EXPO_PUBLIC_API_URL` | Backend API base URL |
| `EXPO_PUBLIC_FIREBASE_API_KEY` | Firebase Web API key |
| `EXPO_PUBLIC_FIREBASE_APP_ID` | Firebase App ID |
| `EXPO_PUBLIC_FIREBASE_PROJECT_ID` | Firebase project |
| `EXPO_PUBLIC_POSTHOG_API_KEY` | Analytics key |
| `EXPO_PUBLIC_EAS_PROJECT_ID` | EAS project ID |
| `EXPO_PUBLIC_APP_ENV` | `development` or `production` |

---

## Common Issues

**`FIREBASE_SERVICE_ACCOUNT_PATH` not found**
```bash
# Download from Firebase Console → Project Settings → Service Accounts
# Save as: backend/serviceAccountKey.json
```

**Redis connection refused on macOS**
```bash
brew install redis && brew services start redis
# Or: docker compose up redis
```

**Expo app can't connect to local API**
```bash
# Use your machine's LAN IP, not localhost:
EXPO_PUBLIC_API_URL=http://192.168.x.x:3000/api/v1
```

**TypeScript path aliases not resolving**
```bash
# Ensure tsconfig has baseUrl + paths
# backend uses tsconfig-paths via tsx for dev
# See backend/tsconfig.json for @/ alias config
```

**Firestore index building**
```bash
# Indexes take 5-10 minutes to build after deploy
# Check status: Firebase Console → Firestore → Indexes
```

---

## Contributing

1. Create a feature branch from `develop`: `git checkout -b feature/my-feature`
2. Make changes with type-safe TypeScript (strict mode)
3. Run `yarn type-check && yarn lint` before pushing
4. Open a PR against `develop` — CI runs lint + type-check automatically
5. PRs require one review before merge

---

## License

Proprietary — VisionMorph AI · All rights reserved
