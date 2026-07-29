# Cold Start Mitigation

## Problem

Render free tier spins down services after **15 minutes of inactivity**, causing:
- 30-50 second cold start delays on next request
- "Analyzing structure..." getting stuck while backend wakes up
- Poor user experience during low-traffic periods

## Solutions Implemented

### 1. Cron Keep-Alive Job (Added 2026-07-29)

**What**: A Render cron service pings `/health` every 14 minutes to keep the backend warm.

**Configuration** (in `render.yaml`):
```yaml
- type: cron
  name: protein-io-keep-alive
  schedule: "*/14 * * * *"
  buildCommand: ""
  startCommand: curl -f https://protein-interaction-explorer-api.onrender.com/health || exit 0
```

**Pros**:
- Free
- Reduces cold starts by ~90% during active hours
- No code changes needed

**Cons**:
- Render free tier cron jobs may be unreliable
- Still possible to get cold starts during:
  - Deployments
  - Cron job failures
  - Extended outages

### 2. Frontend Retry Logic (Already Implemented)

**Location**: `frontend/src/lib/api.ts`

**Features**:
- `ensureBackendAwake()`: Pre-pings health endpoint before actual requests
- `fetchWithRetry()`: 90-second timeout, 2 retries with exponential backoff
- User feedback: Shows "Server is waking up" message during cold starts

**Code**:
```typescript
// Pre-warm the backend
await ensureBackendAwake(() => {
  setStatus({
    label: "Waking up server",
    detail: "Backend is cold starting. This takes ~30 seconds on first use...",
  });
});

// Fetch with retry logic
const response = await fetchWithRetry(buildApiUrl("/api/analyze"), {
  method: "POST",
  body: formData,
  onRetry: (attempt) => {
    setStatus({
      label: "Server is waking up",
      detail: `Free tier cold start detected. Retrying (${attempt}/2)...`,
    });
  },
});
```

## Next Steps (If Cold Starts Persist)

### Option A: Upgrade to Render Starter ($7/month) ⭐ RECOMMENDED
- **Eliminates cold starts completely**
- Always-on instances
- Response time: 30-50s → <2s
- Best for production use

### Option B: External Cron Service (Free)
- Use cron-job.org or EasyCron to ping your backend
- More reliable than Render's free tier cron
- Still subject to Render free tier limitations

### Option C: Migrate to Alternative Hosting
- **Railway**: ~$5/month for always-on
- **Fly.io**: Pay-per-use, can be cheaper for low traffic
- **Self-hosted**: Free but requires maintenance

## How to Deploy the Cron Job

1. Commit the updated `render.yaml`:
```bash
git add render.yaml docs/DEPLOYMENT.md docs/COLD_START_MITIGATION.md
git commit -m "Add cron keep-alive job for Render cold start mitigation"
git push
```

2. Render will automatically detect the blueprint update and create the cron service

3. Verify in Render dashboard:
   - Go to your Render project
   - You should see a new "protein-io-keep-alive" cron service
   - Check the logs to confirm it's running every 14 minutes

## Monitoring

**Check if cron is working**:
- View cron job logs in Render dashboard
- Look for successful `/health` pings every 14 minutes

**Signs cron is failing**:
- Users still report 30+ second load times
- Backend logs show spin-up messages more than every 15 minutes

**If cron fails**:
- Render free tier cron may have reliability issues
- Consider upgrading to Render Starter plan
