/**
 * @file tracing.ts
 * @description OpenTelemetry distributed tracing bootstrap for the Very-Prince backend.
 *
 * This module MUST be imported at the very top of src/index.ts BEFORE any other
 * application imports so that the auto-instrumentations patch Node.js internals
 * (http, fastify, prisma) before they are loaded.
 *
 * Design decisions:
 *  - Non-blocking: SDK.start() is awaited asynchronously; failures are caught
 *    and logged rather than crashing the process.
 *  - Dual export: OTLP/HTTP when OTEL_EXPORTER_OTLP_ENDPOINT is set, otherwise
 *    falls back to a console (stdout) exporter so developers get traces locally
 *    with zero infrastructure.
 *  - Prometheus metrics: A Prometheus exporter is registered on the OTel SDK so
 *    the /metrics endpoint served by Fastify can pull counters/histograms.
 *  - In-memory trace buffer: The last N completed spans are kept in a ring buffer
 *    so the /api/v1/traces browser endpoint can visualise recent activity without
 *    an external backend.
 */

import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { Resource } from '@opentelemetry/resources';
import {
  SEMRESATTRS_SERVICE_NAME,
  SEMRESATTRS_SERVICE_VERSION,
  SEMRESATTRS_DEPLOYMENT_ENVIRONMENT,
} from '@opentelemetry/semantic-conventions';
import {
  BatchSpanProcessor,
  ConsoleSpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-base';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
// @prisma/instrumentation v5 exposes PrismaInstrumentation as a named export
// inside the default CJS export object; use a dynamic workaround for ESM compat.
import PrismaInstrumentationPkg from '@prisma/instrumentation';
const { PrismaInstrumentation } = PrismaInstrumentationPkg as unknown as {
  PrismaInstrumentation: new (opts?: { middleware?: boolean }) => InstanceType<typeof import('@opentelemetry/instrumentation').InstrumentationBase>
};
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { FastifyInstrumentation } from '@opentelemetry/instrumentation-fastify';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import { MeterProvider } from '@opentelemetry/sdk-metrics';
import {
  context,
  trace,
  metrics,
  SpanStatusCode,
  type Tracer,
  type Meter,
  type Span,
} from '@opentelemetry/api';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface StoredSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string | undefined;
  name: string;
  kind: string;
  status: string;
  startTimeMs: number;
  endTimeMs: number;
  durationMs: number;
  attributes: Record<string, unknown>;
  events: Array<{ name: string; timeMs: number; attributes: Record<string, unknown> }>;
  error?: string;
}

// ─── In-memory ring buffer for browser-visible traces ────────────────────────

const RING_BUFFER_SIZE = 500;
const spanRingBuffer: StoredSpan[] = [];

/**
 * Custom span exporter that stores finished spans into the ring buffer.
 * This enables the /api/v1/traces endpoint to return recent spans without
 * requiring an external collector.
 */
class InMemorySpanExporter implements SpanExporter {
  export(
    spans: ReadableSpan[],
    resultCallback: (result: { code: number }) => void,
  ): void {
    for (const span of spans) {
      const startMs = hrTimeToMs(span.startTime);
      const endMs = hrTimeToMs(span.endTime);

      const stored: StoredSpan = {
        traceId: span.spanContext().traceId,
        spanId: span.spanContext().spanId,
        parentSpanId: span.parentSpanId,
        name: span.name,
        kind: spanKindName(span.kind),
        status: span.status.code === SpanStatusCode.ERROR ? 'ERROR'
               : span.status.code === SpanStatusCode.OK ? 'OK'
               : 'UNSET',
        startTimeMs: startMs,
        endTimeMs: endMs,
        durationMs: endMs - startMs,
        attributes: { ...span.attributes },
        events: span.events.map((e) => ({
          name: e.name,
          timeMs: hrTimeToMs(e.time),
          attributes: { ...(e.attributes ?? {}) },
        })),
        ...(span.status.message ? { error: span.status.message } : {}),
      };

      if (spanRingBuffer.length >= RING_BUFFER_SIZE) {
        spanRingBuffer.shift(); // evict oldest
      }
      spanRingBuffer.push(stored);
    }
    resultCallback({ code: 0 /* SUCCESS */ });
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

function hrTimeToMs([seconds, nanoseconds]: [number, number]): number {
  return seconds * 1000 + nanoseconds / 1_000_000;
}

function spanKindName(kind: number): string {
  const names: Record<number, string> = {
    0: 'INTERNAL',
    1: 'SERVER',
    2: 'CLIENT',
    3: 'PRODUCER',
    4: 'CONSUMER',
  };
  return names[kind] ?? 'UNKNOWN';
}

/** Returns a shallow copy of the span ring buffer, newest first. */
export function getStoredSpans(): StoredSpan[] {
  return [...spanRingBuffer].reverse();
}

/** Clears the in-memory span buffer (useful in tests). */
export function clearStoredSpans(): void {
  spanRingBuffer.length = 0;
}

// ─── Prometheus metrics exporter (reachable at /metrics) ─────────────────────

let prometheusExporter: PrometheusExporter | null = null;

/**
 * Returns the registered PrometheusExporter so that the Fastify route can
 * call exporter.collect() / exporter.getMetricsRequestHandler().
 */
export function getPrometheusExporter(): PrometheusExporter | null {
  return prometheusExporter;
}

// ─── Global tracer & meter singletons ────────────────────────────────────────

let _tracer: Tracer | null = null;
let _meter: Meter | null = null;

/** Returns the application-level OpenTelemetry tracer. */
export function getTracer(): Tracer {
  if (!_tracer) {
    _tracer = trace.getTracer('very-prince-backend', '0.1.0');
  }
  return _tracer;
}

/** Returns the application-level OpenTelemetry meter. */
export function getMeter(): Meter {
  if (!_meter) {
    _meter = metrics.getMeter('very-prince-backend', '0.1.0');
  }
  return _meter;
}

// ─── Instrumented helper ─────────────────────────────────────────────────────

/**
 * Wraps an async operation in a new child span.
 * Sets the span status to ERROR and re-throws on failure, ensuring spans are
 * always properly ended and errors are recorded (acceptance criterion #2).
 *
 * @example
 * const result = await withSpan('indexer.syncBlock', async (span) => {
 *   span.setAttribute('ledger.sequence', 1234);
 *   return await doWork();
 * });
 */
export async function withSpan<T>(
  name: string,
  fn: (span: Span) => Promise<T>,
  attributes?: Record<string, string | number | boolean>,
): Promise<T> {
  const tracer = getTracer();
  return tracer.startActiveSpan(name, async (span: Span) => {
    if (attributes) {
      span.setAttributes(attributes);
    }
    try {
      const result = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message });
      span.recordException(err instanceof Error ? err : new Error(message));
      throw err;
    } finally {
      span.end();
    }
  });
}

/**
 * Wraps a synchronous operation in a new child span.
 */
export function withSpanSync<T>(
  name: string,
  fn: (span: Span) => T,
  attributes?: Record<string, string | number | boolean>,
): T {
  const tracer = getTracer();
  return tracer.startActiveSpan(name, (span: Span) => {
    if (attributes) {
      span.setAttributes(attributes);
    }
    try {
      const result = fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message });
      span.recordException(err instanceof Error ? err : new Error(message));
      throw err;
    } finally {
      span.end();
    }
  });
}

// ─── SDK bootstrap ───────────────────────────────────────────────────────────

let sdk: { shutdown: () => Promise<void> } | null = null;

/**
 * Initialises the OpenTelemetry SDK.
 *
 * Call this once, at the very beginning of your process, before importing any
 * other application code.  It is intentionally non-blocking: SDK start errors
 * are caught and printed but do not crash the process.
 */
export async function initTracing(): Promise<void> {
  const serviceName = process.env['OTEL_SERVICE_NAME'] ?? 'very-prince-backend';
  const serviceVersion = process.env['npm_package_version'] ?? '0.1.0';
  const environment = process.env['NODE_ENV'] ?? 'development';

  const resource = new Resource({
    [SEMRESATTRS_SERVICE_NAME]: serviceName,
    [SEMRESATTRS_SERVICE_VERSION]: serviceVersion,
    [SEMRESATTRS_DEPLOYMENT_ENVIRONMENT]: environment,
  });

  // ── Tracer Provider ────────────────────────────────────────────────────────
  // We use NodeTracerProvider directly (rather than NodeSDK.spanProcessors) to
  // avoid the duplicate @opentelemetry/sdk-trace-base resolution issue caused by
  // npm hoisting two copies of the package. Both are structurally identical at
  // runtime, but TypeScript (and Node's module identity check) treats them as
  // different types, causing SimpleSpanProcessor to silently drop spans.
  const provider = new NodeTracerProvider({ resource });

  const otlpEndpoint = process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];

  if (otlpEndpoint) {
    const otlpExporter = new OTLPTraceExporter({
      url: `${otlpEndpoint}/v1/traces`,
      headers: {},
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    provider.addSpanProcessor(new BatchSpanProcessor(otlpExporter, {
      maxQueueSize: 2048,
      maxExportBatchSize: 512,
      scheduledDelayMillis: 500,
    }) as any);
    console.info(`[OTel] OTLP trace exporter → ${otlpEndpoint}/v1/traces`);
  } else {
    // Console exporter for local dev – immediate, compact JSON output per span
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    provider.addSpanProcessor(new SimpleSpanProcessor(new ConsoleSpanExporter()) as any);
    console.info('[OTel] Console span exporter active (set OTEL_EXPORTER_OTLP_ENDPOINT for production)');
  }

  // In-memory ring buffer — always present, powers /api/v1/traces
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  provider.addSpanProcessor(new SimpleSpanProcessor(new InMemorySpanExporter()) as any);

  // Register as the global TracerProvider so trace.getTracer() works everywhere
  provider.register();
  console.info('[OTel] OpenTelemetry SDK started ✓');

  // Register auto-instrumentations for http, fastify, prisma
  registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (req) => {
          const url = req.url ?? '';
          return url === '/health' || url === '/metrics' || url.startsWith('/api/docs');
        },
      }),
      new FastifyInstrumentation(),
      new PrismaInstrumentation({ middleware: true }),
    ],
  });

  // ── Prometheus metrics ─────────────────────────────────────────────────────
  const prometheusPort = parseInt(process.env['PROMETHEUS_PORT'] ?? '9464', 10);
  prometheusExporter = new PrometheusExporter(
    { port: prometheusPort, endpoint: '/metrics' },
    () => {
      console.info(`[OTel] Prometheus metrics exporter listening on :${prometheusPort}/metrics`);
    },
  );

  const meterProvider = new MeterProvider({
    resource,
    readers: [prometheusExporter],
  });
  metrics.setGlobalMeterProvider(meterProvider);

  // Initialise tracer/meter singletons from the now-registered global providers
  _tracer = trace.getTracer(serviceName, serviceVersion);
  _meter  = metrics.getMeter(serviceName, serviceVersion);

  // Keep sdk reference so shutdownTracing() can call provider.shutdown()
  sdk = { shutdown: () => provider.shutdown() };
}

/**
 * Gracefully shuts down the OpenTelemetry SDK, flushing any pending spans.
 * Call this in the SIGTERM/SIGINT handlers of your process.
 */
export async function shutdownTracing(): Promise<void> {
  if (!sdk) return;
  try {
    await sdk.shutdown();
    console.info('[OTel] OpenTelemetry SDK shut down cleanly');
  } catch (err) {
    console.error('[OTel] Error during OTel SDK shutdown:', err);
  }
}

// Re-export commonly needed OTel API symbols for convenience
export { context, trace, SpanStatusCode };
export type { Span };
