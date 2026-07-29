"use client";

import { Activity, X, ChevronDown, ChevronUp } from "lucide-react";
import { useState, useEffect } from "react";

interface PerformanceMetric {
  timestamp: string;
  action: string;
  duration_ms: number;
  details: Record<string, any>;
}

interface PerformanceMonitorProps {
  onClose: () => void;
}

export function PerformanceMonitor({ onClose }: PerformanceMonitorProps) {
  const [metrics, setMetrics] = useState<PerformanceMetric[]>([]);
  const [isMinimized, setIsMinimized] = useState(false);
  const [filter, setFilter] = useState<string>("all");

  useEffect(() => {
    // Listen for performance events from window
    const handlePerformanceLog = (event: CustomEvent<PerformanceMetric>) => {
      setMetrics((prev) => [event.detail, ...prev].slice(0, 50)); // Keep last 50
    };

    window.addEventListener("perf:log" as any, handlePerformanceLog);
    return () => window.removeEventListener("perf:log" as any, handlePerformanceLog);
  }, []);

  // Calculate stats
  const stats = {
    total: metrics.length,
    avgDuration: metrics.length > 0
      ? Math.round(metrics.reduce((sum, m) => sum + m.duration_ms, 0) / metrics.length)
      : 0,
    lastMinute: metrics.filter(m => {
      const age = Date.now() - new Date(m.timestamp).getTime();
      return age < 60000;
    }).length,
  };

  const filteredMetrics = filter === "all"
    ? metrics
    : metrics.filter(m => m.action.toLowerCase().includes(filter.toLowerCase()));

  if (isMinimized) {
    return (
      <div className="fixed bottom-4 right-4 z-50">
        <button
          onClick={() => setIsMinimized(false)}
          className="flex items-center gap-2 px-3 py-2 bg-[var(--pio-ink)] text-white rounded-lg shadow-lg hover:bg-[var(--pio-ink)]/90 transition-colors"
        >
          <Activity className="h-4 w-4" />
          <span className="text-xs font-medium">Perf Monitor</span>
          <span className="text-xs opacity-75">({stats.total})</span>
        </button>
      </div>
    );
  }

  return (
    <div className="fixed bottom-4 right-4 z-50 w-96 bg-white dark:bg-gray-900 rounded-lg shadow-2xl border border-gray-200 dark:border-gray-700 overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3 bg-[var(--pio-ink)] text-white">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4" />
          <span className="text-sm font-semibold">Performance Monitor</span>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setIsMinimized(true)}
            className="p-1 hover:bg-white/10 rounded transition-colors"
          >
            <ChevronDown className="h-4 w-4" />
          </button>
          <button
            onClick={onClose}
            className="p-1 hover:bg-white/10 rounded transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-3 gap-2 p-3 bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700">
        <div className="text-center">
          <div className="text-xs text-gray-500 dark:text-gray-400">Total</div>
          <div className="text-lg font-semibold text-gray-900 dark:text-white">{stats.total}</div>
        </div>
        <div className="text-center">
          <div className="text-xs text-gray-500 dark:text-gray-400">Avg Time</div>
          <div className="text-lg font-semibold text-gray-900 dark:text-white">{stats.avgDuration}ms</div>
        </div>
        <div className="text-center">
          <div className="text-xs text-gray-500 dark:text-gray-400">Last Min</div>
          <div className="text-lg font-semibold text-gray-900 dark:text-white">{stats.lastMinute}</div>
        </div>
      </div>

      {/* Filter */}
      <div className="p-3 border-b border-gray-200 dark:border-gray-700">
        <input
          type="text"
          placeholder="Filter by action..."
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          className="w-full px-3 py-1.5 text-xs border border-gray-300 dark:border-gray-600 rounded bg-white dark:bg-gray-800 text-gray-900 dark:text-white placeholder-gray-500"
        />
      </div>

      {/* Metrics List */}
      <div className="max-h-96 overflow-y-auto">
        {filteredMetrics.length === 0 ? (
          <div className="p-6 text-center text-sm text-gray-500 dark:text-gray-400">
            No metrics yet. Interact with the app to see performance data.
          </div>
        ) : (
          filteredMetrics.map((metric, idx) => (
            <div
              key={idx}
              className="p-3 border-b border-gray-100 dark:border-gray-800 hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors"
            >
              <div className="flex items-start justify-between mb-1">
                <span className="text-xs font-medium text-gray-900 dark:text-white">
                  {metric.action}
                </span>
                <span className={`text-xs font-semibold ${
                  metric.duration_ms < 100 ? 'text-green-600 dark:text-green-400' :
                  metric.duration_ms < 1000 ? 'text-yellow-600 dark:text-yellow-400' :
                  'text-red-600 dark:text-red-400'
                }`}>
                  {metric.duration_ms.toFixed(0)}ms
                </span>
              </div>
              <div className="text-xs text-gray-500 dark:text-gray-400 mb-1">
                {new Date(metric.timestamp).toLocaleTimeString()}
              </div>
              {Object.keys(metric.details).length > 0 && (
                <details className="mt-2">
                  <summary className="text-xs text-gray-600 dark:text-gray-400 cursor-pointer hover:text-gray-900 dark:hover:text-white">
                    Details
                  </summary>
                  <div className="mt-1 p-2 bg-gray-100 dark:bg-gray-900 rounded text-xs font-mono text-gray-700 dark:text-gray-300 overflow-x-auto">
                    {JSON.stringify(metric.details, null, 2)}
                  </div>
                </details>
              )}
            </div>
          ))
        )}
      </div>

      {/* Footer Actions */}
      <div className="p-3 bg-gray-50 dark:bg-gray-800 border-t border-gray-200 dark:border-gray-700 flex gap-2">
        <button
          onClick={() => setMetrics([])}
          className="flex-1 px-3 py-1.5 text-xs font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded hover:bg-gray-50 dark:hover:bg-gray-600 transition-colors"
        >
          Clear
        </button>
        <button
          onClick={() => {
            const data = JSON.stringify(metrics, null, 2);
            const blob = new Blob([data], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `perf-metrics-${Date.now()}.json`;
            a.click();
            URL.revokeObjectURL(url);
          }}
          className="flex-1 px-3 py-1.5 text-xs font-medium text-white bg-[var(--pio-ink)] rounded hover:bg-[var(--pio-ink)]/90 transition-colors"
        >
          Export JSON
        </button>
      </div>
    </div>
  );
}

// Helper function to log performance metrics
export function logPerformanceMetric(action: string, duration_ms: number, details: Record<string, any> = {}) {
  const metric: PerformanceMetric = {
    timestamp: new Date().toISOString(),
    action,
    duration_ms,
    details,
  };

  // Dispatch custom event
  window.dispatchEvent(new CustomEvent("perf:log", { detail: metric }));

  // Also log to console in development
  if (process.env.NODE_ENV === 'development') {
    console.log(`[PERF] ${action}: ${duration_ms.toFixed(2)}ms`, details);
  }
}
