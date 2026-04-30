/**
 * Supportly JavaScript SDK
 *
 * Lightweight error tracking and issue reporting for web applications.
 * Auto-captures unhandled errors, promise rejections, and network failures.
 *
 * Usage:
 *   import { Supportly } from '@supportly/sdk';
 *   Supportly.init({ dsn: 'https://<key>@ingest.supportly.io/<project-id>' });
 */

export interface SupportlyConfig {
  /** Data Source Name — your project's ingestion URL */
  dsn: string;
  /** Environment name (e.g., 'production', 'staging') */
  environment?: string;
  /** App release/version (e.g., 'myapp@1.2.3') */
  release?: string;
  /** Sample rate for errors (0.0 to 1.0, default 1.0) */
  sampleRate?: number;
  /** Max breadcrumbs to store (default 100) */
  maxBreadcrumbs?: number;
  /** Enable auto-capture of unhandled errors (default true) */
  enableAutoCapture?: boolean;
  /** Enable network breadcrumbs via fetch/XHR wrapping (default true) */
  enableNetworkBreadcrumbs?: boolean;
  /** Enable console breadcrumbs (default false) */
  enableConsoleBreadcrumbs?: boolean;
  /** Enable performance monitoring — Web Vitals capture (default false) */
  enablePerformanceMonitoring?: boolean;
  /** Sample rate for performance events (0.0 to 1.0, default 0.1) */
  performanceSampleRate?: number;
  /** Enable session tracking (default true) */
  enableSessionTracking?: boolean;
  /** Enable automatic page view tracking for SPAs (default true) */
  enablePageViewTracking?: boolean;
  /** Session timeout in minutes (default 30) */
  sessionTimeoutMinutes?: number;
  /** Hook to modify/filter events before sending. Return null to drop. */
  beforeSend?: (event: EventEnvelope) => EventEnvelope | null;
  /** Session replay configuration */
  replay?: {
    /** Enable session replay recording (default false) */
    enabled?: boolean;
    /** Sample rate for recording (0.0 to 1.0, default 0.1) */
    sampleRate?: number;
    /** Mask all input values with *** (default true) */
    maskAllInputs?: boolean;
    /** CSS selectors for elements to mask (default ['.sensitive']) */
    maskSelectors?: string[];
    /** CSS selectors for elements to block entirely (default ['.pii']) */
    blockSelectors?: string[];
    /** Max recording duration in minutes (default 15) */
    maxDurationMinutes?: number;
    /** Flush interval in ms (default 10000) */
    flushIntervalMs?: number;
  };
}

export interface Breadcrumb {
  timestamp: string;
  category?: string;
  message?: string;
  level?: string;
  data?: Record<string, unknown>;
}

export interface UserContext {
  id?: string;
  email?: string;
  name?: string;
}

export interface DeviceInfo {
  browser: string;
  browser_version: string;
  os: string;
  os_version: string;
  device_type: 'desktop' | 'mobile' | 'tablet' | 'unknown';
  screen_resolution?: string;
}

export interface SessionInfo {
  id: string;
  started_at: string;
  page_views: number;
  errors: number;
}

export interface EventEnvelope {
  event_id: string;
  timestamp: string;
  platform: string;
  level: string;
  environment?: string;
  release?: string;
  exception?: {
    type: string;
    value: string;
    stacktrace?: {
      frames: Array<{
        filename?: string;
        function?: string;
        lineno?: number;
        colno?: number;
        in_app?: boolean;
      }>;
    };
  };
  message?: string;
  breadcrumbs?: Breadcrumb[];
  contexts?: Record<string, unknown>;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  user?: UserContext;
}

function generateId(): string {
  return 'xxxxxxxxxxxx4xxxyxxxxxxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function parseStack(error: Error): EventEnvelope['exception'] {
  const stack = error.stack || '';
  const frames = stack
    .split('\n')
    .slice(1)
    .map((line) => {
      const match = line.match(/at\s+(?:(.+?)\s+\()?(.+?):(\d+):(\d+)\)?/);
      if (match) {
        return {
          function: match[1] || '<anonymous>',
          filename: match[2],
          lineno: parseInt(match[3], 10),
          colno: parseInt(match[4], 10),
          in_app: !match[2]?.includes('node_modules'),
        };
      }
      return null;
    })
    .filter(Boolean) as EventEnvelope['exception'] extends { stacktrace?: { frames: infer F } } ? F extends Array<infer I> ? I[] : never : never;

  return {
    type: error.name || 'Error',
    value: error.message || 'Unknown error',
    stacktrace: { frames },
  };
}

// ---------------------------------------------------------------------------
// Session Replay Recorder
// ---------------------------------------------------------------------------

interface ReplayEvent {
  type: 'mutation' | 'mouse_move' | 'mouse_click' | 'scroll' | 'input' | 'resize' | 'navigation' | 'error_marker';
  timestamp: number;
  data: Record<string, unknown>;
}

class SupportlyRecorder {
  private events: ReplayEvent[] = [];
  private observer: MutationObserver | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private startTime = 0;
  private chunkIndex = 0;
  private totalSize = 0;
  private recording = false;
  private readonly maxBytes = 50 * 1024; // 50KB per chunk
  private readonly throttleMs = 50;
  private lastMouseMove = 0;
  private sessionId: string;
  private ingestBaseUrl: string;
  private apiKey: string;
  private maskAllInputs: boolean;
  private maskSelectors: string[];
  private blockSelectors: string[];
  private maxDurationMs: number;
  private flushIntervalMs: number;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    sessionId: string,
    ingestBaseUrl: string,
    apiKey: string,
    config: NonNullable<SupportlyConfig['replay']>,
  ) {
    this.sessionId = sessionId;
    this.ingestBaseUrl = ingestBaseUrl;
    this.apiKey = apiKey;
    this.maskAllInputs = config.maskAllInputs ?? true;
    this.maskSelectors = config.maskSelectors ?? ['.sensitive'];
    this.blockSelectors = config.blockSelectors ?? ['.pii'];
    this.maxDurationMs = (config.maxDurationMinutes ?? 15) * 60 * 1000;
    this.flushIntervalMs = config.flushIntervalMs ?? 10000;
  }

  start(): void {
    if (this.recording || typeof window === 'undefined' || typeof MutationObserver === 'undefined') return;
    this.recording = true;
    this.startTime = Date.now();
    this.chunkIndex = 0;
    this.totalSize = 0;

    // Capture initial DOM snapshot
    this.captureSnapshot();

    // Observe DOM mutations
    this.observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        this.pushEvent({
          type: 'mutation',
          timestamp: Date.now() - this.startTime,
          data: {
            mutation_type: m.type,
            target: this.describeNode(m.target),
            added: Array.from(m.addedNodes).map((n) => this.serializeNode(n)),
            removed: m.removedNodes.length,
            attribute: m.attributeName ?? undefined,
            old_value: m.oldValue ?? undefined,
          },
        });
      }
    });
    this.observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeOldValue: true,
    });

    // Mouse movement (throttled)
    document.addEventListener('mousemove', this.onMouseMove);
    document.addEventListener('click', this.onClick);
    document.addEventListener('scroll', this.onScroll, { capture: true });
    document.addEventListener('input', this.onInput, { capture: true });
    window.addEventListener('resize', this.onResize);
    window.addEventListener('popstate', this.onNavigation);

    // Periodic flush
    this.flushTimer = setInterval(() => this.flush(), this.flushIntervalMs);

    // Max duration auto-stop
    this.stopTimer = setTimeout(() => this.stop(), this.maxDurationMs);
  }

  stop(): void {
    if (!this.recording) return;
    this.recording = false;

    this.observer?.disconnect();
    this.observer = null;

    document.removeEventListener('mousemove', this.onMouseMove);
    document.removeEventListener('click', this.onClick);
    document.removeEventListener('scroll', this.onScroll, { capture: true } as EventListenerOptions);
    document.removeEventListener('input', this.onInput, { capture: true } as EventListenerOptions);
    window.removeEventListener('resize', this.onResize);
    window.removeEventListener('popstate', this.onNavigation);

    if (this.flushTimer) { clearInterval(this.flushTimer); this.flushTimer = null; }
    if (this.stopTimer) { clearTimeout(this.stopTimer); this.stopTimer = null; }

    // Final flush
    this.flush();
  }

  markError(errorTimestamp?: number): void {
    this.pushEvent({
      type: 'error_marker',
      timestamp: (errorTimestamp ?? Date.now()) - this.startTime,
      data: {},
    });
  }

  isRecording(): boolean { return this.recording; }

  // -- Event handlers (arrow fns for stable `this`) --------------------------

  private onMouseMove = (e: MouseEvent): void => {
    const now = Date.now();
    if (now - this.lastMouseMove < this.throttleMs) return;
    this.lastMouseMove = now;
    this.pushEvent({ type: 'mouse_move', timestamp: now - this.startTime, data: { x: e.clientX, y: e.clientY } });
  };

  private onClick = (e: MouseEvent): void => {
    const target = e.target as HTMLElement | null;
    this.pushEvent({
      type: 'mouse_click',
      timestamp: Date.now() - this.startTime,
      data: {
        x: e.clientX, y: e.clientY,
        target: target ? this.describeNode(target) : undefined,
        text: target?.textContent?.slice(0, 50) ?? undefined,
      },
    });
  };

  private onScroll = (): void => {
    this.pushEvent({
      type: 'scroll',
      timestamp: Date.now() - this.startTime,
      data: { scrollX: window.scrollX, scrollY: window.scrollY },
    });
  };

  private onInput = (e: Event): void => {
    const target = e.target as HTMLInputElement | HTMLTextAreaElement | null;
    if (!target) return;
    const masked = this.shouldMask(target);
    this.pushEvent({
      type: 'input',
      timestamp: Date.now() - this.startTime,
      data: {
        target: this.describeNode(target),
        value: masked ? '***' : (target.value?.slice(0, 200) ?? ''),
        masked,
      },
    });
  };

  private onResize = (): void => {
    this.pushEvent({
      type: 'resize',
      timestamp: Date.now() - this.startTime,
      data: { width: window.innerWidth, height: window.innerHeight },
    });
  };

  private onNavigation = (): void => {
    this.pushEvent({
      type: 'navigation',
      timestamp: Date.now() - this.startTime,
      data: { url: window.location.href },
    });
  };

  // -- Helpers ---------------------------------------------------------------

  private pushEvent(evt: ReplayEvent): void {
    if (!this.recording) return;
    this.events.push(evt);
    this.totalSize += JSON.stringify(evt).length;
    if (this.totalSize >= this.maxBytes) this.flush();
  }

  private captureSnapshot(): void {
    const html = document.documentElement.outerHTML;
    // Truncate very large DOMs
    const snapshot = html.length > 500_000 ? html.slice(0, 500_000) + '<!-- truncated -->' : html;
    this.pushEvent({
      type: 'mutation',
      timestamp: 0,
      data: { mutation_type: 'snapshot', html: snapshot },
    });
  }

  private shouldMask(el: Element): boolean {
    if (this.maskAllInputs && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return true;
    for (const sel of this.maskSelectors) {
      if (el.matches(sel) || el.closest(sel)) return true;
    }
    return false;
  }

  private shouldBlock(el: Element): boolean {
    for (const sel of this.blockSelectors) {
      if (el.matches(sel) || el.closest(sel)) return true;
    }
    return false;
  }

  private describeNode(node: Node): string {
    if (node.nodeType !== 1) return node.nodeName;
    const el = node as Element;
    let desc = el.tagName.toLowerCase();
    if (el.id) desc += `#${el.id}`;
    if (el.className && typeof el.className === 'string') {
      desc += '.' + el.className.trim().split(/\s+/).join('.');
    }
    return desc;
  }

  private serializeNode(node: Node): string {
    if (node.nodeType !== 1) return node.nodeName;
    const el = node as Element;
    if (this.shouldBlock(el)) return '<blocked />';
    return this.describeNode(el);
  }

  private async flush(): Promise<void> {
    if (this.events.length === 0) return;

    const chunk = this.events.splice(0);
    const startOffset = chunk[0]?.timestamp ?? 0;
    const endOffset = chunk[chunk.length - 1]?.timestamp ?? startOffset;
    const payload = JSON.stringify({
      session_id: this.sessionId,
      chunk_index: this.chunkIndex,
      events: chunk,
      event_count: chunk.length,
      start_offset_ms: startOffset,
      end_offset_ms: endOffset,
    });

    this.chunkIndex++;
    this.totalSize = 0;

    try {
      const url = this.ingestBaseUrl.replace('/ingest/events', '/recordings/chunks');
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': this.apiKey },
        body: payload,
        keepalive: true,
      });
    } catch {
      // Silently fail — never break host app
    }
  }
}

class SupportlySDK {
  private config: SupportlyConfig | null = null;
  private breadcrumbs: Breadcrumb[] = [];
  private user: UserContext | null = null;
  private tags: Record<string, string> = {};
  private ingestUrl = '';
  private apiKey = '';
  private initialized = false;
  private sessionId = '';
  private sessionStartedAt = '';
  private sessionPageViews = 0;
  private sessionErrors = 0;
  private lastActivityAt = 0;
  private deviceInfo: DeviceInfo | null = null;
  private recorder: SupportlyRecorder | null = null;

  /** Initialize the SDK */
  init(config: SupportlyConfig): void {
    this.config = {
      sampleRate: 1.0,
      maxBreadcrumbs: 100,
      enableAutoCapture: true,
      enableNetworkBreadcrumbs: true,
      enableConsoleBreadcrumbs: false,
      enablePerformanceMonitoring: false,
      performanceSampleRate: 0.1,
      enableSessionTracking: true,
      enablePageViewTracking: true,
      sessionTimeoutMinutes: 30,
      ...config,
    };

    // Parse DSN: http(s)://<key>@<host>/<project-id>
    const dsnMatch = config.dsn.match(/^(https?):\/\/(.+?)@(.+?)\/(.+)$/);
    if (!dsnMatch) {
      console.error('[Supportly] Invalid DSN format');
      return;
    }

    const protocol = dsnMatch[1];
    this.apiKey = dsnMatch[2];
    const host = dsnMatch[3];
    this.ingestUrl = `${protocol}://${host}/api/v1/ingest/events`;

    if (this.config.enableAutoCapture) {
      this.installGlobalHandlers();
    }
    if (this.config.enableNetworkBreadcrumbs) {
      this.wrapFetch();
      this.wrapXHR();
    }
    if (this.config.enableConsoleBreadcrumbs) {
      this.wrapConsole();
    }
    if (this.config.enablePerformanceMonitoring) {
      this.initPerformanceMonitoring();
    }

    // Device detection
    this.deviceInfo = this.detectDevice();

    // Session tracking
    if (this.config.enableSessionTracking) {
      this.initSession();
    }

    // Page view tracking for SPAs
    if (this.config.enablePageViewTracking) {
      this.trackPageViews();
    }

    // Session replay
    if (this.config.replay?.enabled && this.sessionId) {
      const replaySampleRate = this.config.replay.sampleRate ?? 0.1;
      if (Math.random() < replaySampleRate) {
        this.recorder = new SupportlyRecorder(
          this.sessionId,
          this.ingestUrl,
          this.apiKey,
          this.config.replay,
        );
        this.recorder.start();
      }
    }

    this.initialized = true;
    this.addBreadcrumb({ category: 'sdk', message: 'Supportly SDK initialized', level: 'info' });
  }

  /** Manually capture an exception */
  captureException(error: Error, context?: Record<string, unknown>): string {
    this.sessionErrors++;
    this.touchSession();
    if (this.recorder?.isRecording()) {
      this.recorder.markError();
    }
    const eventId = generateId();
    const envelope = this.buildEnvelope(eventId, 'error', error, undefined, context);
    this.sendEvent(envelope);
    return eventId;
  }

  /** Manually capture a message */
  captureMessage(message: string, level: string = 'info'): string {
    const eventId = generateId();
    const envelope = this.buildEnvelope(eventId, level, undefined, message);
    this.sendEvent(envelope);
    return eventId;
  }

  /** Set user context */
  setUser(user: UserContext | null): void {
    this.user = user;
  }

  /** Set a tag */
  setTag(key: string, value: string): void {
    this.tags[key] = value;
  }

  /** Add a breadcrumb */
  addBreadcrumb(breadcrumb: Omit<Breadcrumb, 'timestamp'>): void {
    const maxCrumbs = this.config?.maxBreadcrumbs || 100;
    this.breadcrumbs.push({
      ...breadcrumb,
      timestamp: new Date().toISOString(),
    });
    if (this.breadcrumbs.length > maxCrumbs) {
      this.breadcrumbs = this.breadcrumbs.slice(-maxCrumbs);
    }
  }

  /** Get current session info */
  getSession(): SessionInfo | null {
    if (!this.sessionId) return null;
    return {
      id: this.sessionId,
      started_at: this.sessionStartedAt,
      page_views: this.sessionPageViews,
      errors: this.sessionErrors,
    };
  }

  /** Manually track a page view */
  capturePageView(url?: string): void {
    if (!this.initialized) return;
    this.sessionPageViews++;
    this.touchSession();
    const pageUrl = url || (typeof window !== 'undefined' ? window.location.href : '');
    this.addBreadcrumb({
      category: 'navigation',
      message: pageUrl,
      level: 'info',
      data: { from: typeof document !== 'undefined' ? document.referrer : undefined },
    });
  }

  /** Send a performance event with Web Vitals data */
  capturePerformance(metrics: Record<string, number>): void {
    if (!this.initialized || !this.config) return;
    // Apply performance sample rate
    if (Math.random() > (this.config.performanceSampleRate ?? 0.1)) return;

    const envelope: EventEnvelope = {
      event_id: generateId(),
      timestamp: new Date().toISOString(),
      platform: 'javascript',
      level: 'performance',
      environment: this.config.environment,
      release: this.config.release,
      contexts: {
        browser: { name: navigator?.userAgent },
        page: { url: typeof window !== 'undefined' ? window.location.href : undefined },
        web_vitals: metrics,
      },
      tags: { ...this.tags, 'measurement.type': 'web_vitals' },
    };
    if (this.user) envelope.user = this.user;

    // Send directly, bypassing the normal sample rate
    this.sendPerformanceEvent(envelope);
  }

  private buildEnvelope(
    eventId: string,
    level: string,
    error?: Error,
    message?: string,
    extra?: Record<string, unknown>,
  ): EventEnvelope {
    const envelope: EventEnvelope = {
      event_id: eventId,
      timestamp: new Date().toISOString(),
      platform: 'javascript',
      level,
      environment: this.config?.environment,
      release: this.config?.release,
      breadcrumbs: [...this.breadcrumbs],
      contexts: {
        browser: {
          name: navigator?.userAgent,
        },
        page: {
          url: typeof window !== 'undefined' ? window.location.href : undefined,
        },
        device: this.deviceInfo ? {
          type: this.deviceInfo.device_type,
          browser: this.deviceInfo.browser,
          browser_version: this.deviceInfo.browser_version,
          os: this.deviceInfo.os,
          os_version: this.deviceInfo.os_version,
          screen_resolution: this.deviceInfo.screen_resolution,
        } : undefined,
      },
      tags: { ...this.tags },
      extra,
    };

    if (error) {
      envelope.exception = parseStack(error);
    }
    if (message) {
      envelope.message = message;
    }
    if (this.user) {
      envelope.user = this.user;
    }
    // Add session info to tags
    if (this.sessionId) {
      envelope.tags = { ...envelope.tags, 'session.id': this.sessionId };
    }

    return envelope;
  }

  private async sendEvent(envelope: EventEnvelope): Promise<void> {
    if (!this.initialized || !this.config) return;

    // Apply sample rate
    if (Math.random() > (this.config.sampleRate || 1.0)) return;

    // Apply beforeSend hook
    let finalEnvelope: EventEnvelope | null = envelope;
    if (this.config.beforeSend) {
      finalEnvelope = this.config.beforeSend(envelope);
      if (!finalEnvelope) return;
    }

    const body = JSON.stringify(finalEnvelope);

    // 3-attempt exponential backoff. Network failures or 5xx responses
    // are retried; 4xx (client error / unauthorized / bad payload) is
    // surfaced once and dropped (retrying won't help).
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await fetch(this.ingestUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-API-Key': this.apiKey,
          },
          body,
          keepalive: true,
        });
        if (response.ok) return;
        if (response.status < 500) {
          console.warn(`[Supportly] Dropping event: HTTP ${response.status}`);
          return;
        }
      } catch {
        // network failure — fall through to retry / beacon fallback
      }

      if (attempt === maxAttempts) {
        // Last-ditch attempt: keepalive fetch. ``sendBeacon`` is not
        // used because it can't set custom headers, and routing the
        // API key through a query param would leak it into access logs.
        // Modern browsers honour ``keepalive: true`` for ~64 KB during
        // unload — that's plenty for an event envelope.
        try {
          await fetch(this.ingestUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': this.apiKey },
            body,
            keepalive: true,
          });
        } catch {
          /* swallow — SDK never breaks the host app */
        }
        return;
      }

      // Backoff: 200ms, 600ms, then last attempt fires immediately
      await new Promise((resolve) => setTimeout(resolve, 200 * Math.pow(3, attempt - 1)));
    }
  }

  private async sendPerformanceEvent(envelope: EventEnvelope): Promise<void> {
    if (!this.initialized || !this.config) return;
    let finalEnvelope: EventEnvelope | null = envelope;
    if (this.config.beforeSend) {
      finalEnvelope = this.config.beforeSend(envelope);
      if (!finalEnvelope) return;
    }
    try {
      await fetch(this.ingestUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': this.apiKey,
        },
        body: JSON.stringify(finalEnvelope),
        keepalive: true,
      });
    } catch {
      // Silently fail
    }
  }

  private installGlobalHandlers(): void {
    if (typeof window === 'undefined') return;

    // Unhandled errors
    const originalOnError = window.onerror;
    window.onerror = (message, source, lineno, colno, error) => {
      if (error) {
        this.captureException(error);
      } else {
        this.captureMessage(String(message), 'error');
      }
      if (originalOnError) {
        return originalOnError.call(window, message, source, lineno, colno, error);
      }
      return false;
    };

    // Unhandled promise rejections
    window.addEventListener('unhandledrejection', (event) => {
      if (event.reason instanceof Error) {
        this.captureException(event.reason);
      } else {
        this.captureMessage(`Unhandled rejection: ${event.reason}`, 'error');
      }
    });
  }

  private wrapFetch(): void {
    if (typeof window === 'undefined' || !window.fetch) return;

    const originalFetch = window.fetch.bind(window);
    const sdk = this;

    window.fetch = async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      // Don't track our own requests
      if (url.includes('/api/v1/ingest')) {
        return originalFetch(input, init);
      }

      const startTime = Date.now();
      try {
        const response = await originalFetch(input, init);
        sdk.addBreadcrumb({
          category: 'fetch',
          message: `${init?.method || 'GET'} ${url}`,
          level: response.ok ? 'info' : 'warning',
          data: {
            url,
            method: init?.method || 'GET',
            status_code: response.status,
            duration_ms: Date.now() - startTime,
          },
        });
        return response;
      } catch (error) {
        sdk.addBreadcrumb({
          category: 'fetch',
          message: `${init?.method || 'GET'} ${url} (failed)`,
          level: 'error',
          data: {
            url,
            method: init?.method || 'GET',
            error: (error as Error).message,
            duration_ms: Date.now() - startTime,
          },
        });
        throw error;
      }
    };
  }

  private wrapXHR(): void {
    if (typeof window === 'undefined' || typeof XMLHttpRequest === 'undefined') return;

    const sdk = this;
    const OriginalXHR = XMLHttpRequest;
    const originalOpen = OriginalXHR.prototype.open;
    const originalSend = OriginalXHR.prototype.send;

    OriginalXHR.prototype.open = function (
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ) {
      const urlStr = typeof url === 'string' ? url : url.toString();

      // Store metadata on the XHR instance
      (this as any).__supportly_method = method;
      (this as any).__supportly_url = urlStr;

      return originalOpen.apply(this, [method, url, ...rest] as any);
    };

    OriginalXHR.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
      const method: string = (this as any).__supportly_method || 'GET';
      const url: string = (this as any).__supportly_url || '';

      // Don't track our own requests
      if (url.includes('/api/v1/ingest')) {
        return originalSend.call(this, body);
      }

      const startTime = Date.now();

      const onComplete = () => {
        const duration = Date.now() - startTime;
        const status = this.status;
        const isError = status === 0 || status >= 400;

        sdk.addBreadcrumb({
          category: 'xhr',
          message: `${method} ${url}`,
          level: isError ? (status === 0 ? 'error' : 'warning') : 'info',
          data: {
            url,
            method,
            status_code: status || undefined,
            duration_ms: duration,
          },
        });
      };

      this.addEventListener('load', onComplete);
      this.addEventListener('error', () => {
        sdk.addBreadcrumb({
          category: 'xhr',
          message: `${method} ${url} (network error)`,
          level: 'error',
          data: {
            url,
            method,
            error: 'Network error',
            duration_ms: Date.now() - startTime,
          },
        });
      });
      this.addEventListener('timeout', () => {
        sdk.addBreadcrumb({
          category: 'xhr',
          message: `${method} ${url} (timeout)`,
          level: 'error',
          data: {
            url,
            method,
            error: 'Request timed out',
            duration_ms: Date.now() - startTime,
          },
        });
      });

      return originalSend.call(this, body);
    };
  }

  private wrapConsole(): void {
    if (typeof console === 'undefined') return;

    const sdk = this;
    const levels = ['error', 'warn', 'info', 'log'] as const;

    for (const level of levels) {
      const original = console[level];
      console[level] = function (...args: unknown[]) {
        sdk.addBreadcrumb({
          category: 'console',
          message: args.map(String).join(' '),
          level: level === 'warn' ? 'warning' : level,
        });
        original.apply(console, args);
      };
    }
  }

  private detectDevice(): DeviceInfo {
    if (typeof navigator === 'undefined') {
      return { browser: 'unknown', browser_version: '', os: 'unknown', os_version: '', device_type: 'unknown' };
    }
    const ua = navigator.userAgent;

    // Browser detection
    let browser = 'Unknown';
    let browser_version = '';
    if (ua.includes('Firefox/')) {
      browser = 'Firefox';
      browser_version = ua.match(/Firefox\/([\d.]+)/)?.[1] || '';
    } else if (ua.includes('Edg/')) {
      browser = 'Edge';
      browser_version = ua.match(/Edg\/([\d.]+)/)?.[1] || '';
    } else if (ua.includes('Chrome/')) {
      browser = 'Chrome';
      browser_version = ua.match(/Chrome\/([\d.]+)/)?.[1] || '';
    } else if (ua.includes('Safari/') && !ua.includes('Chrome')) {
      browser = 'Safari';
      browser_version = ua.match(/Version\/([\d.]+)/)?.[1] || '';
    }

    // OS detection
    let os = 'Unknown';
    let os_version = '';
    if (ua.includes('Windows NT')) {
      os = 'Windows';
      const v = ua.match(/Windows NT ([\d.]+)/)?.[1];
      os_version = v === '10.0' ? '10/11' : v || '';
    } else if (ua.includes('Mac OS X')) {
      os = 'macOS';
      os_version = ua.match(/Mac OS X ([\d_.]+)/)?.[1]?.replace(/_/g, '.') || '';
    } else if (ua.includes('Linux')) {
      os = 'Linux';
    } else if (ua.includes('Android')) {
      os = 'Android';
      os_version = ua.match(/Android ([\d.]+)/)?.[1] || '';
    } else if (/iPhone|iPad|iPod/.test(ua)) {
      os = 'iOS';
      os_version = ua.match(/OS ([\d_]+)/)?.[1]?.replace(/_/g, '.') || '';
    }

    // Device type
    let device_type: DeviceInfo['device_type'] = 'desktop';
    if (/Mobi|Android.*Mobile|iPhone|iPod/.test(ua)) {
      device_type = 'mobile';
    } else if (/iPad|Android(?!.*Mobile)|Tablet/.test(ua)) {
      device_type = 'tablet';
    }

    // Screen resolution
    const screen_resolution = typeof screen !== 'undefined' ? `${screen.width}x${screen.height}` : undefined;

    return { browser, browser_version, os, os_version, device_type, screen_resolution };
  }

  private initSession(): void {
    // Try to resume session from sessionStorage
    if (typeof sessionStorage !== 'undefined') {
      const stored = sessionStorage.getItem('supportly_session');
      if (stored) {
        try {
          const data = JSON.parse(stored);
          const timeout = (this.config?.sessionTimeoutMinutes || 30) * 60 * 1000;
          if (Date.now() - data.lastActivity < timeout) {
            this.sessionId = data.id;
            this.sessionStartedAt = data.startedAt;
            this.sessionPageViews = data.pageViews || 0;
            this.sessionErrors = data.errors || 0;
            this.lastActivityAt = data.lastActivity;
            this.touchSession();
            return;
          }
        } catch { /* Start new session */ }
      }
    }
    // New session
    this.sessionId = generateId();
    this.sessionStartedAt = new Date().toISOString();
    this.sessionPageViews = 0;
    this.sessionErrors = 0;
    this.lastActivityAt = Date.now();
    this.persistSession();
  }

  private touchSession(): void {
    this.lastActivityAt = Date.now();
    this.persistSession();
  }

  private persistSession(): void {
    if (typeof sessionStorage === 'undefined') return;
    try {
      sessionStorage.setItem('supportly_session', JSON.stringify({
        id: this.sessionId,
        startedAt: this.sessionStartedAt,
        pageViews: this.sessionPageViews,
        errors: this.sessionErrors,
        lastActivity: this.lastActivityAt,
      }));
    } catch { /* Storage full or unavailable */ }
  }

  private trackPageViews(): void {
    if (typeof window === 'undefined') return;
    // Track initial page view
    this.capturePageView();

    // Listen for SPA navigation via History API
    const originalPushState = history.pushState.bind(history);
    const originalReplaceState = history.replaceState.bind(history);
    const sdk = this;

    history.pushState = function (...args: Parameters<typeof history.pushState>) {
      originalPushState(...args);
      setTimeout(() => sdk.capturePageView(), 0);
    };

    history.replaceState = function (...args: Parameters<typeof history.replaceState>) {
      originalReplaceState(...args);
      setTimeout(() => sdk.capturePageView(), 0);
    };

    window.addEventListener('popstate', () => {
      this.capturePageView();
    });
  }

  private initPerformanceMonitoring(): void {
    if (typeof window === 'undefined' || typeof PerformanceObserver === 'undefined') return;

    const vitals: Record<string, number> = {};

    // Observe LCP
    try {
      const lcpObserver = new PerformanceObserver((list) => {
        const entries = list.getEntries();
        const lastEntry = entries[entries.length - 1] as PerformanceEntry & { startTime: number };
        if (lastEntry) vitals.lcp = lastEntry.startTime;
      });
      lcpObserver.observe({ type: 'largest-contentful-paint', buffered: true });
    } catch { /* Not supported */ }

    // Observe CLS
    try {
      let clsValue = 0;
      const clsObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const layoutShift = entry as PerformanceEntry & { hadRecentInput: boolean; value: number };
          if (!layoutShift.hadRecentInput) {
            clsValue += layoutShift.value;
          }
        }
        vitals.cls = clsValue;
      });
      clsObserver.observe({ type: 'layout-shift', buffered: true });
    } catch { /* Not supported */ }

    // Observe FID / INP
    try {
      const fidObserver = new PerformanceObserver((list) => {
        const entry = list.getEntries()[0] as PerformanceEntry & { processingStart: number; startTime: number; duration: number };
        if (entry) {
          vitals.fid = entry.processingStart - entry.startTime;
          vitals.inp = entry.duration;
        }
      });
      fidObserver.observe({ type: 'first-input', buffered: true });
    } catch { /* Not supported */ }

    // Navigation Timing for TTFB
    try {
      const navEntries = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
      if (navEntries.length > 0) {
        const nav = navEntries[0];
        vitals.ttfb = nav.responseStart - nav.requestStart;
        vitals.dns = nav.domainLookupEnd - nav.domainLookupStart;
        vitals.tcp = nav.connectEnd - nav.connectStart;
        vitals.dom_interactive = nav.domInteractive;
        vitals.dom_complete = nav.domComplete;
      }
    } catch { /* Not supported */ }

    // Observe long tasks → add as breadcrumbs
    try {
      const longTaskObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          this.addBreadcrumb({
            category: 'performance',
            message: `Long task: ${Math.round(entry.duration)}ms`,
            level: entry.duration > 100 ? 'warning' : 'info',
            data: { duration: entry.duration, startTime: entry.startTime },
          });
        }
      });
      longTaskObserver.observe({ type: 'longtask', buffered: true });
    } catch { /* Not supported */ }

    // Send vitals after page load with 3s delay
    const sendVitals = () => {
      setTimeout(() => {
        if (Object.keys(vitals).length > 0) {
          this.capturePerformance(vitals);
        }
      }, 3000);
    };

    if (document.readyState === 'complete') {
      sendVitals();
    } else {
      window.addEventListener('load', sendVitals, { once: true });
    }
  }
}

/** Singleton SDK instance */
export const Supportly = new SupportlySDK();
export default Supportly;
