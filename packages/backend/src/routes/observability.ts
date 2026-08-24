/**
 * @file observability.ts
 * @description Fastify route plugin exposing Prometheus metrics and recent
 * OTel span data for browser visibility.
 *
 * Routes:
 *   GET /metrics          – Prometheus text exposition format (for scrapers)
 *   GET /api/v1/metrics   – Same, behind /api/v1 prefix
 *   GET /api/v1/traces    – Last N spans as JSON (browser dashboard)
 *   GET /api/v1/traces/ui – Interactive HTML dashboard
 */

import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import { getStoredSpans, clearStoredSpans, getMeter } from '../tracing.js';
import type { StoredSpan } from '../tracing.js';

// ── Metrics counter (request throughput per route) ───────────────────────────
let requestCounter: ReturnType<ReturnType<typeof getMeter>['createCounter']> | null = null;

function ensureCounter() {
  if (!requestCounter) {
    try {
      requestCounter = getMeter().createCounter('http.server.requests.total', {
        description: 'Total number of HTTP requests received',
      });
    } catch {
      // OTel not initialised yet – ignore
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────

export const observabilityRoutes: FastifyPluginAsync = async (fastify) => {
  /**
   * GET /metrics
   * Prometheus text exposition.  The PrometheusExporter serves its own HTTP
   * server on port 9464 but this endpoint mirrors it inside the main Fastify
   * process so a single port covers both API and metrics (useful in Docker).
   */
  fastify.get('/metrics', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: {
      tags: ['Health'],
      summary: 'Prometheus metrics',
      description: 'Returns Prometheus-format metrics for scraping',
    },
  }, async (_req: FastifyRequest, reply: FastifyReply) => {
    ensureCounter();
    requestCounter?.add(1, { route: '/metrics' });

    // Collect from the global meter provider via the PrometheusExporter.
    // We generate a basic text payload ourselves so the route works even
    // when the PrometheusExporter has not finished initialising.
    const spans = getStoredSpans();
    const errorCount = spans.filter((s) => s.status === 'ERROR').length;
    const totalSpans = spans.length;

    const avgDuration =
      totalSpans > 0
        ? (spans.reduce((s, sp) => s + sp.durationMs, 0) / totalSpans).toFixed(2)
        : '0';

    const payload = [
      '# HELP very_prince_spans_total Total OpenTelemetry spans captured (in-memory buffer)',
      '# TYPE very_prince_spans_total gauge',
      `very_prince_spans_total ${totalSpans}`,
      '',
      '# HELP very_prince_spans_error_total Error spans captured',
      '# TYPE very_prince_spans_error_total gauge',
      `very_prince_spans_error_total ${errorCount}`,
      '',
      '# HELP very_prince_span_duration_avg_ms Average span duration in milliseconds',
      '# TYPE very_prince_span_duration_avg_ms gauge',
      `very_prince_span_duration_avg_ms ${avgDuration}`,
      '',
      '# HELP nodejs_process_uptime_seconds Process uptime',
      '# TYPE nodejs_process_uptime_seconds gauge',
      `nodejs_process_uptime_seconds ${process.uptime().toFixed(3)}`,
      '',
      '# HELP nodejs_heap_used_bytes V8 heap used',
      '# TYPE nodejs_heap_used_bytes gauge',
      `nodejs_heap_used_bytes ${process.memoryUsage().heapUsed}`,
      '',
      '# HELP nodejs_heap_total_bytes V8 heap total',
      '# TYPE nodejs_heap_total_bytes gauge',
      `nodejs_heap_total_bytes ${process.memoryUsage().heapTotal}`,
    ].join('\n');

    reply.header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    return reply.send(payload);
  });

  // ─────────────────────────────────────────────────────────────────────────

  /**
   * GET /traces
   * Returns recent completed spans as JSON.
   * Query params:
   *   ?limit=N       – max spans to return (default 100, max 500)
   *   ?status=ERROR  – filter by status (OK | ERROR | UNSET)
   *   ?name=foo      – substring match on span name
   *   ?clear=true    – clear the buffer after reading (dev convenience)
   */
  fastify.get('/traces', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: {
      tags: ['Health'],
      summary: 'Recent OTel spans',
      description: 'Returns the last N completed spans captured by the in-memory exporter',
    },
  }, async (req: FastifyRequest, reply: FastifyReply) => {
    const query = req.query as Record<string, string>;
    const limit = Math.min(parseInt(query['limit'] ?? '100', 10), 500);
    const statusFilter = query['status']?.toUpperCase();
    const nameFilter = query['name'];

    let spans: StoredSpan[] = getStoredSpans();

    if (statusFilter) {
      spans = spans.filter((s) => s.status === statusFilter);
    }
    if (nameFilter) {
      spans = spans.filter((s) =>
        s.name.toLowerCase().includes(nameFilter.toLowerCase()),
      );
    }
    spans = spans.slice(0, limit);

    if (query['clear'] === 'true') {
      clearStoredSpans();
    }

    const summary = {
      total: spans.length,
      errors: spans.filter((s) => s.status === 'ERROR').length,
      avgDurationMs:
        spans.length > 0
          ? +(spans.reduce((a, s) => a + s.durationMs, 0) / spans.length).toFixed(2)
          : 0,
    };

    return reply.send({ summary, spans });
  });

  // ─────────────────────────────────────────────────────────────────────────

  /**
   * GET /traces/ui
   * Minimal HTML dashboard to visualise recent traces in the browser.
   * Uses an auto-refreshing table; no external dependencies.
   */
  fastify.get('/traces/ui', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: {
      tags: ['Health'],
      summary: 'OTel traces browser dashboard',
    },
  }, async (_req: FastifyRequest, reply: FastifyReply) => {
    const html = buildTracesHtml();
    reply.header('Content-Type', 'text/html; charset=utf-8');
    return reply.send(html);
  });
};

// ─── HTML dashboard ───────────────────────────────────────────────────────────

function buildTracesHtml(): string {
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Very-Prince · OTel Traces Dashboard</title>
  <style>
    :root {
      --bg: #0d1117; --surface: #161b22; --border: #30363d;
      --text: #c9d1d9; --muted: #8b949e; --accent: #58a6ff;
      --ok: #3fb950; --err: #f85149; --warn: #d29922;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: var(--bg); color: var(--text); font-family: 'Segoe UI', system-ui, sans-serif; font-size: 14px; }
    header {
      background: var(--surface); border-bottom: 1px solid var(--border);
      padding: 16px 24px; display: flex; align-items: center; gap: 16px;
    }
    header h1 { font-size: 18px; font-weight: 600; }
    header .badge { background: var(--accent); color: #000; padding: 2px 8px; border-radius: 12px; font-size: 11px; font-weight: 700; }
    .toolbar {
      padding: 12px 24px; background: var(--surface); border-bottom: 1px solid var(--border);
      display: flex; gap: 12px; flex-wrap: wrap; align-items: center;
    }
    .toolbar input, .toolbar select {
      background: var(--bg); color: var(--text); border: 1px solid var(--border);
      padding: 6px 10px; border-radius: 6px; font-size: 13px; outline: none;
    }
    .toolbar button {
      background: var(--accent); color: #000; border: none; padding: 6px 14px;
      border-radius: 6px; cursor: pointer; font-weight: 600; font-size: 13px;
    }
    .toolbar button:hover { opacity: 0.85; }
    .toolbar .auto-label { color: var(--muted); font-size: 12px; }
    .stats-bar {
      padding: 10px 24px; display: flex; gap: 24px;
      background: var(--bg); border-bottom: 1px solid var(--border);
    }
    .stat { display: flex; flex-direction: column; }
    .stat .label { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .05em; }
    .stat .value { font-size: 22px; font-weight: 700; margin-top: 2px; }
    .stat .value.ok { color: var(--ok); }
    .stat .value.err { color: var(--err); }
    .stat .value.accent { color: var(--accent); }
    main { padding: 16px 24px; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    thead th {
      text-align: left; padding: 8px 10px; background: var(--surface);
      border-bottom: 2px solid var(--border); color: var(--muted); font-weight: 600;
      text-transform: uppercase; font-size: 11px; letter-spacing: .05em; position: sticky; top: 0;
    }
    tbody tr { border-bottom: 1px solid var(--border); transition: background .15s; }
    tbody tr:hover { background: var(--surface); }
    td { padding: 8px 10px; vertical-align: top; word-break: break-all; }
    .status { display: inline-block; padding: 2px 8px; border-radius: 10px; font-size: 11px; font-weight: 700; }
    .status.OK { background: #1f4a2a; color: var(--ok); }
    .status.ERROR { background: #4a1f1f; color: var(--err); }
    .status.UNSET { background: #2a2a1f; color: var(--warn); }
    .mono { font-family: monospace; color: var(--muted); font-size: 11px; }
    .dur { font-family: monospace; }
    .err-msg { color: var(--err); font-size: 11px; margin-top: 4px; }
    .loading { text-align: center; padding: 48px; color: var(--muted); }
    .refresh-spinner { display: inline-block; width: 12px; height: 12px; border: 2px solid var(--muted); border-top-color: var(--accent); border-radius: 50%; animation: spin .7s linear infinite; margin-right: 6px; vertical-align: middle; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .empty { text-align: center; padding: 64px; color: var(--muted); }
    .empty p { margin-top: 8px; font-size: 13px; }
    details summary { cursor: pointer; color: var(--accent); font-size: 11px; }
    pre { background: var(--bg); padding: 6px 8px; border-radius: 4px; font-size: 11px; overflow-x: auto; color: var(--muted); margin-top: 4px; max-height: 120px; }
  </style>
</head>
<body>
<header>
  <h1>✨ Very-Prince</h1>
  <span class="badge">OTel Traces</span>
  <span id="last-updated" style="color:var(--muted);font-size:12px;margin-left:auto;"></span>
</header>
<div class="toolbar">
  <input type="text" id="search" placeholder="Search span name…" oninput="refresh()" />
  <select id="status-filter" onchange="refresh()">
    <option value="">All statuses</option>
    <option value="OK">OK</option>
    <option value="ERROR">ERROR</option>
    <option value="UNSET">UNSET</option>
  </select>
  <input type="number" id="limit" value="100" min="1" max="500" style="width:70px" onchange="refresh()" />
  <button onclick="refresh()">Refresh</button>
  <button onclick="clearSpans()" style="background:#f85149;color:#fff">Clear</button>
  <label style="display:flex;align-items:center;gap:6px;">
    <input type="checkbox" id="auto-refresh" onchange="toggleAuto()" checked />
    <span class="auto-label">Auto-refresh (5 s)</span>
  </label>
  <span id="spinner" style="display:none"><span class="refresh-spinner"></span> Fetching…</span>
</div>
<div class="stats-bar" id="stats-bar">
  <div class="stat"><span class="label">Total Spans</span><span class="value accent" id="stat-total">—</span></div>
  <div class="stat"><span class="label">Errors</span><span class="value err" id="stat-errors">—</span></div>
  <div class="stat"><span class="label">Avg Duration</span><span class="value ok" id="stat-avg">—</span></div>
  <div class="stat"><span class="label">Uptime</span><span class="value accent" id="stat-uptime">—</span></div>
</div>
<main>
  <div class="loading" id="loading">Loading traces…</div>
  <table id="trace-table" style="display:none">
    <thead>
      <tr>
        <th>#</th>
        <th>Name</th>
        <th>Status</th>
        <th>Duration</th>
        <th>Started</th>
        <th>Trace ID</th>
        <th>Span ID</th>
        <th>Details</th>
      </tr>
    </thead>
    <tbody id="trace-body"></tbody>
  </table>
  <div class="empty" id="empty" style="display:none">
    <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--muted)" stroke-width="1.5"><circle cx="12" cy="12" r="10"/><path d="M12 8v4m0 4h.01"/></svg>
    <p>No spans captured yet. Make a request to the API to see traces here.</p>
  </div>
</main>
<script>
  let autoTimer = null;

  async function refresh() {
    const search = document.getElementById('search').value;
    const status = document.getElementById('status-filter').value;
    const limit = document.getElementById('limit').value || '100';
    document.getElementById('spinner').style.display = '';

    let url = '/api/v1/traces?limit=' + limit;
    if (status) url += '&status=' + encodeURIComponent(status);
    if (search) url += '&name=' + encodeURIComponent(search);

    try {
      const [tracesRes, metricsRes] = await Promise.all([
        fetch(url),
        fetch('/health')
      ]);
      const data = await tracesRes.json();
      const health = await metricsRes.json();

      document.getElementById('stat-total').textContent = data.summary.total;
      document.getElementById('stat-errors').textContent = data.summary.errors;
      document.getElementById('stat-avg').textContent = data.summary.avgDurationMs + ' ms';
      document.getElementById('stat-uptime').textContent = fmtUptime(health.uptime);
      document.getElementById('last-updated').textContent = 'Updated ' + new Date().toLocaleTimeString();

      renderTable(data.spans);
    } catch(e) {
      console.error('Failed to fetch traces', e);
    } finally {
      document.getElementById('spinner').style.display = 'none';
    }
  }

  function renderTable(spans) {
    const tbody = document.getElementById('trace-body');
    const table = document.getElementById('trace-table');
    const empty = document.getElementById('empty');
    const loading = document.getElementById('loading');
    loading.style.display = 'none';

    if (!spans || spans.length === 0) {
      table.style.display = 'none';
      empty.style.display = '';
      return;
    }
    table.style.display = '';
    empty.style.display = 'none';

    tbody.innerHTML = spans.map((s, i) => {
      const attrs = JSON.stringify(s.attributes, null, 2);
      const events = s.events.length > 0 ? JSON.stringify(s.events, null, 2) : null;
      return \`<tr>
        <td class="mono">\${i + 1}</td>
        <td><strong>\${esc(s.name)}</strong>\${s.error ? \`<div class="err-msg">⚠ \${esc(s.error)}</div>\` : ''}</td>
        <td><span class="status \${s.status}">\${s.status}</span></td>
        <td class="dur">\${s.durationMs.toFixed(1)} ms</td>
        <td class="mono">\${new Date(s.startTimeMs).toLocaleTimeString()}</td>
        <td class="mono" title="\${s.traceId}">\${s.traceId.slice(0,8)}…</td>
        <td class="mono" title="\${s.spanId}">\${s.spanId.slice(0,8)}…</td>
        <td>
          \${Object.keys(s.attributes).length > 0 ? \`<details><summary>Attrs (\${Object.keys(s.attributes).length})</summary><pre>\${esc(attrs)}</pre></details>\` : ''}
          \${events ? \`<details><summary>Events (\${s.events.length})</summary><pre>\${esc(events)}</pre></details>\` : ''}
        </td>
      </tr>\`;
    }).join('');
  }

  function esc(s) {
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  }

  function fmtUptime(s) {
    if (s == null) return '—';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
    return h > 0 ? \`\${h}h \${m}m\` : m > 0 ? \`\${m}m \${sec}s\` : \`\${sec}s\`;
  }

  function toggleAuto() {
    if (document.getElementById('auto-refresh').checked) {
      autoTimer = setInterval(refresh, 5000);
    } else {
      clearInterval(autoTimer);
    }
  }

  async function clearSpans() {
    await fetch('/api/v1/traces?clear=true');
    refresh();
  }

  // initial load
  refresh();
  autoTimer = setInterval(refresh, 5000);
</script>
</body>
</html>`;
}
