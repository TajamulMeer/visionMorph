# Payment API Endpoints (Razorpay Only)

## Subscription Endpoints

### Create Razorpay Subscription
```
POST /api/v1/subscription/razorpay/create
Authorization: Bearer <token>

Request:
{
  "planId": "weekly" | "monthly" | "yearly"
}

Response:
{
  "success": true,
  "data": {
    "subscriptionId": "sub_...",
    "keyId": "rzp_...",
    "amount": 49900,  // in paise
    "currency": "INR",
    "planName": "VisionMorph AI Monthly Premium"
  }
}
```

### Verify Razorpay Payment
```
POST /api/v1/subscription/razorpay/verify
Authorization: Bearer <token>

Request:
{
  "razorpay_payment_id": "pay_...",
  "razorpay_subscription_id": "sub_...",
  "razorpay_signature": "...",
  "planId": "monthly"
}

Response:
{
  "success": true,
  "data": {
    "verified": true,
    "currentPeriodEnd": "2026-07-10T05:30:00.000Z"
  }
}
```

### Create Trial Subscription (₹10)
```
POST /api/v1/subscription/razorpay/trial-setup
Authorization: Bearer <token>

Response:
{
  "success": true,
  "data": {
    "subscriptionId": "sub_...",
    "keyId": "rzp_...",
    "trialEndAt": "2026-06-13T05:30:00.000Z"
  }
}
```

### Verify Trial Payment
```
POST /api/v1/subscription/razorpay/verify-trial
Authorization: Bearer <token>

Request:
{
  "razorpay_payment_id": "pay_...",
  "razorpay_subscription_id": "sub_...",
  "razorpay_signature": "..."
}

Response:
{
  "success": true,
  "data": {
    "verified": true,
    "trialEndAt": "2026-06-13T05:30:00.000Z"
  }
}
```

## Apple In-App Purchase Endpoints

### Verify Subscription Receipt
```
POST /api/v1/subscription/apple/verify
Authorization: Bearer <token>

Request:
{
  "receipt": "<base64-encoded-receipt>"
}

Response:
{
  "success": true,
  "data": {
    "valid": true,
    "planId": "monthly",
    "currentPeriodEnd": "2026-07-10T05:30:00.000Z"
  }
}
```

### Verify Credit Pack Purchase
```
POST /api/v1/subscription/apple/verify-iap
Authorization: Bearer <token>

Request:
{
  "productId": "com.visionmorph.ai.credits.100"
}

Response:
{
  "success": true,
  "data": {
    "valid": true,
    "creditsGranted": 100
  }
}
```

## Google Play Endpoints

### Verify Subscription
```
POST /api/v1/subscription/google/verify
Authorization: Bearer <token>

Request:
{
  "purchaseToken": "...",
  "productId": "com.visionmorph.ai.monthly"
}

Response:
{
  "success": true,
  "data": {
    "valid": true,
    "planId": "monthly",
    "currentPeriodEnd": "2026-07-10T05:30:00.000Z"
  }
}
```

### Verify Credit Pack Purchase
```
POST /api/v1/subscription/google/verify-iap
Authorization: Bearer <token>

Request:
{
  "productId": "com.visionmorph.ai.credits.100"
}

Response:
{
  "success": true,
  "data": {
    "valid": true,
    "creditsGranted": 100
  }
}
```

## Status Endpoint

### Get Subscription Status
```
GET /api/v1/subscription/status
Authorization: Bearer <token>

Response:
{
  "success": true,
  "data": {
    "plan": "monthly",
    "status": "active",
    "currentPeriodEnd": "2026-07-10T05:30:00.000Z",
    "trialEndAt": null,
    "credits": -1  // -1 means unlimited
  }
}
```

## Webhook Endpoints (No Authentication)

### Razorpay Webhook
```
POST /webhooks/razorpay
X-Razorpay-Signature: <signature>

Events:
- subscription.activated
- subscription.charged
- subscription.halted
- subscription.cancelled
- subscription.completed
- payment.failed
```

### Apple Webhook
```
POST /webhooks/apple

Receives App Store Server Notifications (JWS format)
```

### Google Webhook
```
POST /webhooks/google

Receives Google Play Real-time Developer Notifications (Pub/Sub)
```

## Supported Plans

| Plan ID  | Price (INR) | Interval | Credits    |
|----------|-------------|----------|------------|
| free     | ₹0          | -        | 30/month   |
| weekly   | ₹149        | 7 days   | Unlimited  |
| monthly  | ₹499        | 30 days  | Unlimited  |
| yearly   | ₹2,999      | 365 days | Unlimited  |

## Environment Variables Required

```bash
# Razorpay
RAZORPAY_KEY_ID=rzp_live_...
RAZORPAY_KEY_SECRET=...
RAZORPAY_WEBHOOK_SECRET=...
RAZORPAY_WEEKLY_PLAN_ID=plan_...
RAZORPAY_MONTHLY_PLAN_ID=plan_...
RAZORPAY_YEARLY_PLAN_ID=plan_...

# Apple (Optional)
APPLE_APP_BUNDLE_ID=com.visionmorph.ai
APPLE_SHARED_SECRET=...
APPLE_ISSUER_ID=...
APPLE_KEY_ID=...
APPLE_PRIVATE_KEY_PATH=./apple-auth-key.p8

# Google Play (Optional)
GOOGLE_PLAY_PACKAGE_NAME=com.visionmorph.ai
GOOGLE_PLAY_SERVICE_ACCOUNT_PATH=./google-play-service-account.json
```

## Payment Flow Example (Razorpay)

1. **User selects a plan** → Frontend shows plan details
2. **Create subscription** → `POST /subscription/razorpay/create`
3. **Initialize Razorpay** → Use returned `subscriptionId` and `keyId`
4. **User completes payment** → Razorpay Checkout opens
5. **Verify payment** → `POST /subscription/razorpay/verify`
6. **Backend activates subscription** → User gets unlimited credits
7. **Webhook notification** → Razorpay sends `subscription.activated`
8. **Auto-renewal** → Razorpay handles recurring billing

## Error Codes

| Code | Description |
|------|-------------|
| `INVALID_PLAN` | Plan ID not recognized |
| `INVALID_SIGNATURE` | Payment signature verification failed |
| `PAYMENT_FAILED` | Payment processing error |
| `SUBSCRIPTION_REQUIRED` | Feature requires active subscription |
| `CREDITS_INSUFFICIENT` | Not enough credits for operation |
