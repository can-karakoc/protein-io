# 🔍 Performance Monitoring (Private Debug Mode)

## How to Enable

**Option 1: URL Parameter** (temporary)
```
https://protein-io.vercel.app/?debug=true
```

**Option 2: Console Command** (persistent)
```javascript
localStorage.setItem("pio_debug_mode", "true");
// Then refresh the page
```

## How to Disable

**Remove URL parameter** or **run in console**:
```javascript
localStorage.removeItem("pio_debug_mode");
// Then refresh the page
```

Or click the **X** button on the Performance Monitor panel.

---

## What You'll See

A floating performance monitor panel in the bottom-right corner showing:

### Stats
- **Total**: Number of performance events tracked
- **Avg Time**: Average duration across all events
- **Last Min**: Events in the last 60 seconds

### Metrics List
Each metric shows:
- **Action**: What operation was performed (e.g., "analysis request", "structure load")
- **Duration**: How long it took (color-coded: green <100ms, yellow <1s, red ≥1s)
- **Timestamp**: When it happened
- **Details**: Expandable JSON with additional info (backend timing, atom counts, etc.)

### Actions
- **Filter**: Search/filter metrics by action name
- **Clear**: Reset all metrics
- **Export JSON**: Download metrics as JSON file for analysis
- **Minimize**: Collapse to small button
- **Close**: Hide panel and disable debug mode

---

## Tracked Metrics

Currently tracking:
- **sample load** - Loading bundled sample structure
- **analysis request** - Full backend analysis pipeline
  - `form_ms` - FormData preparation time
  - `request_ms` - Network request time
  - `response_json_ms` - JSON parsing time
  - `backend` - Backend timing header (parse_ms, contacts_ms, response_ms)
  - `atoms`, `residues`, `contacts` - Structure stats

More metrics can be added by calling:
```typescript
logPerformanceMetric(action, duration_ms, details)
```

---

## Privacy

✅ **This is completely private**
- Only visible when you explicitly enable it
- No data sent to analytics or servers
- Metrics stored only in browser memory (cleared on refresh)
- Export creates local file download only

❌ **Users cannot see this**
- Requires `?debug=true` URL parameter or localStorage flag
- Not discoverable through normal app usage
- No UI hints that it exists

---

## Use Cases

### Monitor Production Performance
```
1. Enable: Add ?debug=true to production URL
2. Use the app normally
3. Export metrics as JSON
4. Analyze offline
```

### Debug Slow Operations
```
1. Enable debug mode
2. Perform the slow operation
3. Check metrics to see timing breakdown
4. Identify bottleneck (network? backend? frontend?)
```

### Compare Optimizations
```
1. Export metrics BEFORE optimization
2. Deploy optimization
3. Export metrics AFTER optimization
4. Compare JSON files to measure improvement
```

---

## Example Exported Metric

```json
{
  "timestamp": "2026-07-29T15:30:45.123Z",
  "action": "analysis request",
  "duration_ms": 1234.56,
  "details": {
    "form_ms": 12.3,
    "request_ms": 1150.2,
    "response_json_ms": 45.1,
    "backend": "parse_ms=64.70, contacts_ms=121.09, response_ms=41.20, analysis_ms=226.99",
    "atoms": 4779,
    "residues": 574,
    "contacts": 3222
  }
}
```

---

## Tips

- **Leave it running** during normal usage to collect baseline metrics
- **Export regularly** to track performance over time
- **Compare metrics** between different structures (small vs large)
- **Check "Last Min"** stat to see recent activity rate
- **Filter by action** to focus on specific operations

---

## Troubleshooting

**Panel not showing?**
- Check URL has `?debug=true` or run console command
- Refresh page after enabling
- Check browser console for errors

**No metrics appearing?**
- Metrics only appear when you interact with the app
- Try loading a structure or running analysis

**Panel in the way?**
- Click minimize button (down chevron)
- Drag it to reposition (future enhancement)
- Close it and re-enable when needed
