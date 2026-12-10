/**
 * Proxy Handler — protocol-translating reverse proxy for OpenAI-compatible APIs.
 *
 * Receives Anthropic Messages API requests from the CLI, transforms them to
 * OpenAI Chat Completions or Responses API format, forwards to the upstream
 * provider, and transforms the response back to Anthropic format.
 *
 * Derived from cc-switch (https://github.com/farion1231/cc-switch)
 * Original work by Jason Young, MIT License
 */

import { ProviderService } from '../services/providerService.js'
import { providerRuntimeSnapshots } from './runtimeSnapshots.js'
import { resolveModelTransport, resolveProtocolEndpoint } from './modelTransport.js'
import type { ProviderModelTransport } from '../types/provider.js'
import { resolvePromptCacheKey } from './promptCacheKey.js'
import { anthropicToOpenaiChat } from './transform/anthropicToOpenaiChat.js'
import { anthropicToOpenaiResponses } from './transform/anthropicToOpenaiResponses.js'
import { openaiChatToAnthropic } from './transform/openaiChatToAnthropic.js'
import { InvalidProviderToolArgumentsError } from './transform/toolArguments.js'
import { openaiResponsesToAnthropic } from './transform/openaiResponsesToAnthropic.js'
import { openaiChatStreamToAnthropic } from './streaming/openaiChatStreamToAnthropic.js'
import { openaiResponsesStreamToAnthropic } from './streaming/openaiResponsesStreamToAnthropic.js'
import type { AnthropicRequest } from './transform/types.js'
import { getProxyFetchOptions } from '../../utils/proxy.js'
import {
  getNetworkProxyFetchOptions,
  loadNetworkSettings,
  type NetworkSettings,
} from '../services/networkSettings.js'
import { normalizeModelStringForAPI } from '../../utils/model/model.js'
import {
  createTraceCallId,
  createTraceBodySnapshot,
  TRACE_STREAM_CAPTURE_BYTES,
  traceCaptureService,
  type TraceBodySnapshot,
  type TraceProviderInfo,
} from '../services/traceCaptureService.js'

const providerService = new ProviderService()

type ProxyFetchOptions = ReturnType<typeof getProxyFetchOptions>
type UpstreamRequestInit = RequestInit & ProxyFetchOptions
type ProxyTraceContext = {
  sessionId: string
  provider: TraceProviderInfo
  anthropicRequest: AnthropicRequest
}

const TRACE_RECORDED_ERROR_MARKER = Symbol('cc-haha-trace-recorded-error')

function markTraceErrorRecorded(error: unknown): void {
  if (error && typeof error === 'object') {
    try {
      Object.defineProperty(error, TRACE_RECORDED_ERROR_MARKER, {
        value: true,
        enumerable: false,
      })
    } catch {
      // Best effort only; proxy error handling must not depend on trace metadata.
    }
  }
}

function wasTraceErrorRecorded(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as Record<symbol, unknown>)[TRACE_RECORDED_ERROR_MARKER])
}

function createTimeoutController(timeoutMs: number): {
  signal: AbortSignal
  clear: () => void
  abort: (reason?: unknown) => void
} {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation timed out.', 'TimeoutError'))
  }, timeoutMs)

  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
    abort: reason => controller.abort(reason),
  }
}

async function fetchUpstreamWithTimeout(
  url: string,
  init: Omit<UpstreamRequestInit, 'signal'>,
  timeoutMs: number,
  isStream: boolean,
  callerSignal?: AbortSignal,
): Promise<Response> {
  // Streaming budgets stop at headers; non-streaming budgets cover the body.
  // Caller cancellation must remain connected until the body is consumed.
  const timeout = isStream ? createTimeoutController(timeoutMs) : null
  const timeoutSignal = timeout?.signal ?? AbortSignal.timeout(timeoutMs)
  const controller = new AbortController()
  const abortTimeout = () => controller.abort(timeoutSignal.reason)
  const abortCaller = () => controller.abort(callerSignal?.reason)
  const cleanup = () => {
    timeout?.clear()
    timeoutSignal.removeEventListener('abort', abortTimeout)
    callerSignal?.removeEventListener('abort', abortCaller)
  }
  timeoutSignal.addEventListener('abort', abortTimeout, { once: true })
  callerSignal?.addEventListener('abort', abortCaller, { once: true })
  if (timeoutSignal.aborted) abortTimeout()
  if (callerSignal?.aborted) abortCaller()
  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
    })
    timeout?.clear()
    if (!response.body) { cleanup(); return response }
    // reader.cancel() alone does not reliably tear down Bun's HTTP fetch body.
    // Keep the request controller until the consumer finishes or cancels the body.
    const reader = response.body.getReader()
    let cancelled = false
    let reading = false
    let released = false
    const release = () => {
      if (released) return
      released = true
      cleanup()
      reader.releaseLock()
    }
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        reading = true
        try {
          const { done, value } = await reader.read()
          if (cancelled) return
          if (done) { release(); controller.close() }
          else controller.enqueue(value)
        } catch (error) {
          if (!cancelled) { release(); controller.error(error) }
        } finally {
          reading = false
          if (cancelled) release()
        }
      },
      cancel(reason) {
        cancelled = true
        // Abort owns network teardown. A second reader.cancel races Bun's native
        // HTTP teardown and can segfault; release only after an outstanding read settles.
        controller.abort(reason)
        cleanup()
        if (!reading) release()
      },
    })
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  } catch (error) {
    cleanup()
    throw error
  } finally {
    timeout?.clear()
  }
}

export function withStreamIdleTimeout(
  upstream: ReadableStream<Uint8Array>,
  timeoutMs: number,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const clearIdleTimer = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  return new ReadableStream({
    async start(controller) {
      reader = upstream.getReader()
      let timedOut = false

      const armIdleTimer = () => {
        clearIdleTimer()
        timer = setTimeout(() => {
          timedOut = true
          void reader?.cancel('stream idle timeout').catch(() => undefined)
          controller.error(new Error(`Upstream stream idle timeout after ${timeoutMs}ms`))
        }, timeoutMs)
      }

      try {
        armIdleTimer()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (timedOut) break

          controller.enqueue(value)
          armIdleTimer()
        }
        clearIdleTimer()
        if (!timedOut) controller.close()
      } catch (err) {
        clearIdleTimer()
        if (!timedOut) controller.error(err)
      }
    },
    cancel(reason) {
      clearIdleTimer()
      return reader?.cancel(reason)
    },
  })
}

/** Forward only retry directives needed by the caller, never arbitrary upstream headers. */
function proxyResponseHeaders(upstream: Response, contentType: string): Headers {
  const headers = new Headers({ 'content-type': contentType })
  for (const name of ['retry-after', 'x-should-retry']) {
    const value = upstream.headers.get(name)
    if (value !== null) headers.set(name, value)
  }
  return headers
}

export async function handleProxyRequest(req: Request, url: URL, options?: { networkSettings?: NetworkSettings; traceCapture?: boolean }): Promise<Response> {
  const providerMatch = url.pathname.match(/^\/proxy\/providers\/([^/]+)\/v1\/messages$/)
  const scopeMatch = url.pathname.match(/^\/proxy\/scopes\/([^/]+)\/v1\/messages$/)
  const providerId = providerMatch ? decodeURIComponent(providerMatch[1]!) : undefined
  const isActiveProxyPath = url.pathname === '/proxy/v1/messages'

  // Only handle POST /proxy/v1/messages or POST /proxy/providers/:providerId/v1/messages
  if (req.method !== 'POST' || (!isActiveProxyPath && !providerMatch && !scopeMatch)) {
    return Response.json(
      {
        error: 'Not Found',
        message: 'Proxy only handles POST /proxy/v1/messages and POST /proxy/providers/:providerId/v1/messages',
      },
      { status: 404 },
    )
  }

  // Read active/default provider config or an explicitly-scoped provider config.
  const config = scopeMatch ? providerRuntimeSnapshots.read(scopeMatch[1]!) : await providerService.getProviderForProxy(providerId)
  if (!config) {
    return Response.json(
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: providerId
            ? `Provider "${providerId}" is not configured for proxy`
            : 'No active provider configured for proxy',
        },
      },
      { status: 400 },
    )
  }

  if (config.apiFormat === 'anthropic' && !config.modelCatalog?.some(entry => entry.transport)) {
    return Response.json(
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: providerId
            ? `Provider "${providerId}" uses anthropic format — proxy not needed`
            : 'Active provider uses anthropic format — proxy not needed',
        },
      },
      { status: 400 },
    )
  }

  // Parse request body
  let body: AnthropicRequest
  try {
    body = (await req.json()) as AnthropicRequest
  } catch {
    return Response.json(
      { type: 'error', error: { type: 'invalid_request_error', message: 'Invalid JSON in request body' } },
      { status: 400 },
    )
  }

  body = {
    ...body,
    model: normalizeModelStringForAPI(body.model),
  }

  const isStream = body.stream === true
  const baseUrl = config.baseUrl.replace(/\/+$/, '')
  const networkSettings = options?.networkSettings ?? await loadNetworkSettings()
  const traceContext = options?.traceCapture === false ? null : buildProxyTraceContext(req, config, body)
  const promptCacheKey = resolvePromptCacheKey(body, req.headers.get('x-claude-code-session-id'))

  try {
    const transport = resolveModelTransport(config, body.model)
    const format = transport?.apiFormat ?? config.apiFormat
    if (format === 'anthropic' && transport) {
      const requestHeaders = {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        Authorization: `Bearer ${config.apiKey}`,
        ...(config.modelTransportToolSearchEnabled === true && config.toolSearchEnabled !== false && config.disableExperimentalBetas !== true && req.headers.get('anthropic-beta')?.split(',').map(value => value.trim()).includes('advanced-tool-use-2025-11-20') ? { 'anthropic-beta': 'advanced-tool-use-2025-11-20' } : {}),
      }
      let upstream: Response
      let traceCall: ProxyTraceCall | undefined
      try {
        const result = await fetchProxyUpstream({
          context: traceContext,
          model: body.model,
          url: transport.endpoint,
          upstreamRequest: body,
          requestHeaders,
          init: {
            method: 'POST',
            redirect: 'error',
            headers: requestHeaders,
            body: JSON.stringify(body),
            ...getNetworkProxyFetchOptions(networkSettings, transport.endpoint),
          },
          networkSettings,
          isStream,
          callerSignal: req.signal,
          traceFetchError: () => new Error('Provider protocol request failed'),
        })
        upstream = result.upstream
        traceCall = result.trace
      } catch {
        console.error('[Proxy] Upstream request failed: Provider protocol request failed')
        return Response.json(
          { type: 'error', error: { type: 'api_error', message: 'Provider protocol request failed' } },
          { status: 502 },
        )
      }

      const responseHeaders = proxyResponseHeaders(upstream, upstream.headers.get('content-type') ?? 'application/json')
      if (traceContext && isStream && upstream.body) {
        const upstreamBody = withStreamIdleTimeout(upstream.body, networkSettings.aiRequestTimeoutMs)
        const tracedBody = traceCall!.captureStream(upstreamBody, upstream.status, upstream.headers)
        return new Response(tracedBody, { status: upstream.status, headers: responseHeaders })
      }

      if (traceContext) {
        const recordResponse = (responseBody: unknown) => traceCall!.recordInBackground({
          responseStatus: upstream.status,
          upstreamResponseBody: responseBody,
          responseHeaders: upstream.headers,
        })
        if (!upstream.body) {
          recordResponse(null)
        } else {
          void upstream.clone().text().then((text) => {
            let responseBody: unknown = text
            try {
              responseBody = JSON.parse(text)
            } catch {
              // Preserve non-JSON upstream bodies as text in the trace.
            }
            recordResponse(responseBody)
          }).catch(() => {})
        }
      }
      return new Response(isStream && upstream.body ? withStreamIdleTimeout(upstream.body, networkSettings.aiRequestTimeoutMs) : upstream.body, { status: upstream.status, headers: responseHeaders })
    }
    if (format === 'openai_chat') {
      return await handleOpenaiChat(body, baseUrl, config.apiKey, isStream, networkSettings, traceContext, transport, req.signal)
    } else {
      return await handleOpenaiResponses(body, baseUrl, config.apiKey, isStream, networkSettings, traceContext, promptCacheKey, transport, req.signal)
    }
  } catch (err) {
    if (err instanceof InvalidProviderToolArgumentsError) {
      return Response.json(
        { type: 'error', error: { type: 'invalid_request_error', message: 'Invalid tool arguments from provider' } },
        { status: 400, headers: { 'x-should-retry': 'false' } },
      )
    }
    if (config.modelCatalog?.some(entry => entry.transport)) err = new Error('Provider protocol request failed')
    if (traceContext && !wasTraceErrorRecorded(err)) {
      void recordProxyTrace({
        context: traceContext,
        model: body.model,
        upstreamUrl: baseUrl,
        upstreamRequest: null,
        startedAt: new Date().toISOString(),
        startedAtMs: Date.now(),
        error: err,
      }).catch(() => {})
    }
    console.error('[Proxy] Upstream request failed:', err)
    return Response.json(
      {
        type: 'error',
        error: {
          type: 'api_error',
          message: err instanceof Error ? err.message : String(err),
        },
      },
      { status: 502 },
    )
  }
}

async function handleOpenaiChat(
  body: AnthropicRequest,
  baseUrl: string,
  apiKey: string,
  isStream: boolean,
  networkSettings: NetworkSettings,
  traceContext: ProxyTraceContext | null,
  transport?: ProviderModelTransport,
  callerSignal?: AbortSignal,
): Promise<Response> {
  const deepSeekCompatible = shouldUseDeepSeekReasoningCompat(baseUrl)
  const transformed = anthropicToOpenaiChat(body, {
    roundTripReasoningContent: transport?.features?.preserveReasoning ?? deepSeekCompatible,
    passThinkingToggle: deepSeekCompatible,
    imageContentMode: shouldUseTextOnlyOpenAIChatContent(baseUrl) ? 'text_only' : 'vision',
  })
  const url = transport?.endpoint ?? resolveProtocolEndpoint(baseUrl, 'openai_chat')
  const upstreamRequestHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  }
  const proxyOptions = getNetworkProxyFetchOptions(networkSettings, url)
  const { upstream, trace } = await fetchProxyUpstream({
    context: traceContext,
    model: body.model,
    url,
    upstreamRequest: transformed,
    requestHeaders: upstreamRequestHeaders,
    init: {
      method: 'POST',
      ...(transport ? { redirect: 'error' as const } : {}),
      headers: upstreamRequestHeaders,
      body: JSON.stringify(transformed),
      ...proxyOptions,
    },
    networkSettings,
    isStream,
    callerSignal,
  })

  if (!upstream.ok) {
    const rawError = await upstream.text().catch(() => '')
    const errText = transport ? rawError.replaceAll(apiKey, '[redacted]').replaceAll(encodeURIComponent(apiKey), '[redacted]') : rawError
    const errorBody = {
      type: 'error',
      error: {
        type: 'api_error',
        message: `Upstream returned HTTP ${upstream.status}: ${errText.slice(0, 500)}`,
      },
    }
    if (traceContext) {
      trace.recordInBackground({
        responseStatus: upstream.status,
        upstreamResponseBody: errText,
        anthropicResponseBody: errorBody,
        responseHeaders: upstream.headers,
      })
    }
    return Response.json(
      errorBody,
      { status: upstream.status, headers: proxyResponseHeaders(upstream, 'application/json') },
    )
  }

  if (isStream) {
    if (!upstream.body) {
      if (traceContext) {
        trace.recordInBackground({
          error: new Error('Upstream returned no body for stream'),
        })
      }
      return Response.json(
        { type: 'error', error: { type: 'api_error', message: 'Upstream returned no body for stream' } },
        { status: 502 },
      )
    }
    const upstreamBody = withStreamIdleTimeout(upstream.body, networkSettings.aiRequestTimeoutMs)
    const anthropicStream = openaiChatStreamToAnthropic(upstreamBody, body.model, { strictStream: transport?.features?.strictStream })
    const tracedStream = trace.captureStream(anthropicStream, 200, upstream.headers)
    return new Response(tracedStream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    })
  }

  // Non-streaming
  const responseBody = await upstream.json()
  let anthropicResponse
  try {
    anthropicResponse = openaiChatToAnthropic(responseBody, body.model)
  } catch (error) {
    if (error instanceof InvalidProviderToolArgumentsError && traceContext) {
      trace.recordInBackground({ error: new InvalidProviderToolArgumentsError() })
      markTraceErrorRecorded(error)
    }
    throw error
  }
  if (traceContext) {
    trace.recordInBackground({
      responseStatus: 200,
      upstreamResponseBody: responseBody,
      anthropicResponseBody: anthropicResponse,
      responseHeaders: upstream.headers,
    })
  }
  return Response.json(anthropicResponse)
}

function shouldUseDeepSeekReasoningCompat(baseUrl: string): boolean {
  return (
    /(^|[./-])deepseek([./-]|$)/i.test(baseUrl) ||
    /(^|[./-])opencode\.ai([:/]|$)/i.test(baseUrl)
  )
}

function shouldUseTextOnlyOpenAIChatContent(baseUrl: string): boolean {
  return shouldUseDeepSeekReasoningCompat(baseUrl)
}

async function handleOpenaiResponses(
  body: AnthropicRequest,
  baseUrl: string,
  apiKey: string,
  isStream: boolean,
  networkSettings: NetworkSettings,
  traceContext: ProxyTraceContext | null,
  promptCacheKey?: string,
  transport?: ProviderModelTransport,
  callerSignal?: AbortSignal,
): Promise<Response> {
  const transformed = anthropicToOpenaiResponses(body, { cacheKey: promptCacheKey, preserveOpenAIReasoning: transport?.features?.preserveReasoning })
  if (transport?.features?.preserveReasoning) transformed.include = ['reasoning.encrypted_content']
  const url = transport?.endpoint ?? resolveProtocolEndpoint(baseUrl, 'openai_responses')
  const upstreamRequestHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  }
  const proxyOptions = getNetworkProxyFetchOptions(networkSettings, url)
  const { upstream, trace } = await fetchProxyUpstream({
    context: traceContext,
    model: body.model,
    url,
    upstreamRequest: transformed,
    requestHeaders: upstreamRequestHeaders,
    init: {
      method: 'POST',
      ...(transport ? { redirect: 'error' as const } : {}),
      headers: upstreamRequestHeaders,
      body: JSON.stringify(transformed),
      ...proxyOptions,
    },
    networkSettings,
    isStream,
    callerSignal,
  })

  if (!upstream.ok) {
    const rawError = await upstream.text().catch(() => '')
    const errText = transport ? rawError.replaceAll(apiKey, '[redacted]').replaceAll(encodeURIComponent(apiKey), '[redacted]') : rawError
    const errorBody = {
      type: 'error',
      error: {
        type: 'api_error',
        message: `Upstream returned HTTP ${upstream.status}: ${errText.slice(0, 500)}`,
      },
    }
    if (traceContext) {
      trace.recordInBackground({
        responseStatus: upstream.status,
        upstreamResponseBody: errText,
        anthropicResponseBody: errorBody,
        responseHeaders: upstream.headers,
      })
    }
    return Response.json(
      errorBody,
      { status: upstream.status, headers: proxyResponseHeaders(upstream, 'application/json') },
    )
  }

  if (isStream) {
    if (!upstream.body) {
      if (traceContext) {
        trace.recordInBackground({
          error: new Error('Upstream returned no body for stream'),
        })
      }
      return Response.json(
        { type: 'error', error: { type: 'api_error', message: 'Upstream returned no body for stream' } },
        { status: 502 },
      )
    }
    const upstreamBody = withStreamIdleTimeout(upstream.body, networkSettings.aiRequestTimeoutMs)
    const anthropicStream = openaiResponsesStreamToAnthropic(upstreamBody, body.model, { strictStream: transport?.features?.strictStream, preserveReasoning: transport?.features?.preserveReasoning })
    const tracedStream = trace.captureStream(anthropicStream, 200, upstream.headers)
    return new Response(tracedStream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    })
  }

  // Non-streaming
  const responseBody = await upstream.json()
  if (transport?.features?.strictStream && responseBody.status !== 'completed') throw new Error('Upstream response did not complete')
  let anthropicResponse
  try {
    anthropicResponse = openaiResponsesToAnthropic(responseBody, body.model, { preserveOpenAIReasoning: transport?.features?.preserveReasoning })
  } catch (error) {
    if (error instanceof InvalidProviderToolArgumentsError && traceContext) {
      trace.recordInBackground({ error: new InvalidProviderToolArgumentsError() })
      markTraceErrorRecorded(error)
    }
    throw error
  }
  if (traceContext) {
    trace.recordInBackground({
      responseStatus: 200,
      upstreamResponseBody: responseBody,
      anthropicResponseBody: anthropicResponse,
      responseHeaders: upstream.headers,
    })
  }
  return Response.json(anthropicResponse)
}

function buildProxyTraceContext(
  req: Request,
  config: { id: string; name: string; apiFormat: string },
  anthropicRequest: AnthropicRequest,
): ProxyTraceContext | null {
  const sessionId = req.headers.get('x-claude-code-session-id')?.trim()
  if (!sessionId) return null
  return {
    sessionId,
    provider: {
      id: config.id,
      name: config.name,
      format: config.apiFormat,
    },
    anthropicRequest,
  }
}

function createProxyTraceRequestBody(context: ProxyTraceContext, upstreamRequest: unknown): Record<string, unknown> {
  return upstreamRequest
    ? {
        anthropic: context.anthropicRequest,
        upstream: upstreamRequest,
      }
    : {
        anthropic: context.anthropicRequest,
      }
}

function startProxyTraceCall({
  context,
  model,
  upstreamUrl,
  upstreamRequest,
  requestHeaders,
  startedAt,
}: {
  context: ProxyTraceContext
  model: string
  upstreamUrl: string
  upstreamRequest: unknown
  requestHeaders: Record<string, string>
  startedAt: string
}): string {
  const callId = createTraceCallId()
  void traceCaptureService.recordCall({
    id: callId,
    sessionId: context.sessionId,
    source: 'proxy',
    provider: context.provider,
    model,
    status: 'pending',
    startedAt,
    request: {
      method: 'POST',
      url: upstreamUrl,
      headers: requestHeaders,
      bodySnapshot: createTraceBodySnapshot({
        pending: true,
        note: 'proxy request body captured on call completion',
      }),
    },
    metadata: {
      phase: 'upstream_fetch_started',
    },
  })
  void traceCaptureService.recordEvent({
    sessionId: context.sessionId,
    callId,
    source: 'proxy',
    provider: context.provider,
    model,
    timestamp: startedAt,
    phase: 'upstream_fetch_started',
    severity: 'info',
    title: 'Upstream fetch started',
    metadata: {
      url: upstreamUrl,
    },
  })
  return callId
}

type RecordProxyTraceInput = {
  callId?: string
  context: ProxyTraceContext
  model: string
  upstreamUrl: string
  upstreamRequest: unknown
  requestHeaders?: Record<string, string>
  startedAt: string
  startedAtMs: number
  responseStatus?: number
  upstreamResponseBody?: unknown
  anthropicResponseBody?: unknown
  responseBodySnapshot?: TraceBodySnapshot
  responseHeaders?: Headers
  error?: unknown
}

type ProxyTraceResultInput = Pick<RecordProxyTraceInput,
  'responseStatus' | 'upstreamResponseBody' | 'anthropicResponseBody' | 'responseBodySnapshot' | 'responseHeaders' | 'error'
>

type ProxyTraceCall = {
  recordInBackground: (input: ProxyTraceResultInput) => void
  captureStream: (stream: ReadableStream<Uint8Array>, responseStatus: number, responseHeaders: Headers) => ReadableStream<Uint8Array>
}

async function fetchProxyUpstream({
  context,
  model,
  url,
  upstreamRequest,
  requestHeaders,
  init,
  networkSettings,
  isStream,
  callerSignal,
  traceFetchError,
}: {
  context: ProxyTraceContext | null
  model: string
  url: string
  upstreamRequest: unknown
  requestHeaders: Record<string, string>
  init: Omit<UpstreamRequestInit, 'signal'>
  networkSettings: NetworkSettings
  isStream: boolean
  callerSignal?: AbortSignal
  traceFetchError?: (error: unknown) => unknown
}): Promise<{ upstream: Response; trace: ProxyTraceCall }> {
  const startedAtMs = Date.now()
  const startedAt = new Date(startedAtMs).toISOString()
  const callId = context
    ? startProxyTraceCall({ context, model, upstreamUrl: url, upstreamRequest, requestHeaders, startedAt })
    : undefined
  const record = (input: ProxyTraceResultInput) => {
    if (!context) return Promise.resolve()
    return recordProxyTrace({
      ...input,
      callId,
      context,
      model,
      upstreamUrl: url,
      upstreamRequest,
      requestHeaders,
      startedAt,
      startedAtMs,
    })
  }
  const trace: ProxyTraceCall = {
    recordInBackground: input => { void record(input).catch(() => {}) },
    captureStream: (stream, responseStatus, responseHeaders) => context
      ? captureTraceStream(stream, (responseBodySnapshot, error) => record({
          responseStatus,
          responseBodySnapshot,
          responseHeaders,
          ...(error ? { error } : {}),
        }))
      : stream,
  }

  try {
    const upstream = await fetchUpstreamWithTimeout(url, init, networkSettings.aiRequestTimeoutMs, isStream, callerSignal)
    return { upstream, trace }
  } catch (error) {
    if (context) {
      trace.recordInBackground({ error: traceFetchError ? traceFetchError(error) : error })
      markTraceErrorRecorded(error)
    }
    throw error
  }
}

async function recordProxyTrace({
  callId,
  context,
  model,
  upstreamUrl,
  upstreamRequest,
  requestHeaders,
  startedAt,
  startedAtMs,
  responseStatus,
  upstreamResponseBody,
  anthropicResponseBody,
  responseBodySnapshot,
  responseHeaders,
  error,
}: RecordProxyTraceInput): Promise<void> {
  const completedAt = new Date().toISOString()
  const requestBody = createProxyTraceRequestBody(context, upstreamRequest)
  const responseBody = anthropicResponseBody === undefined && upstreamResponseBody === undefined
    ? undefined
    : {
        ...(upstreamResponseBody !== undefined ? { upstream: upstreamResponseBody } : {}),
        ...(anthropicResponseBody !== undefined ? { anthropic: anthropicResponseBody } : {}),
      }

  await traceCaptureService.recordCall({
    ...(callId ? { id: callId } : {}),
    sessionId: context.sessionId,
    source: 'proxy',
    provider: context.provider,
    model,
    startedAt,
    completedAt,
    durationMs: Date.now() - startedAtMs,
    request: {
      method: 'POST',
      url: upstreamUrl,
      headers: requestHeaders,
      body: requestBody,
    },
    ...(responseStatus !== undefined
      ? {
          response: {
            status: responseStatus,
            headers: responseHeaders,
            ...(responseBodySnapshot ? { bodySnapshot: responseBodySnapshot } : { body: responseBody }),
          },
        }
      : {}),
    ...(error ? { error } : {}),
    metadata: {
      phase: error ? 'upstream_fetch_failed' : 'upstream_fetch_completed',
    },
  })
  await traceCaptureService.recordEvent({
    sessionId: context.sessionId,
    ...(callId ? { callId } : {}),
    source: 'proxy',
    provider: context.provider,
    model,
    timestamp: completedAt,
    phase: error ? 'upstream_fetch_failed' : 'upstream_fetch_completed',
    severity: error ? 'error' : responseStatus !== undefined && responseStatus >= 400 ? 'warning' : 'info',
    title: error ? 'Upstream fetch failed' : 'Upstream fetch completed',
    message: error instanceof Error ? error.message : error ? String(error) : undefined,
    metadata: {
      status: responseStatus,
      url: upstreamUrl,
    },
  })
}

function captureTraceStream(
  stream: ReadableStream<Uint8Array>,
  onComplete: (snapshot: TraceBodySnapshot, error?: unknown) => Promise<void>,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder()
  let captured = ''
  let bytes = 0
  let truncated = false
  let finalized = false
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null

  const captureChunk = (chunk: Uint8Array) => {
    bytes += chunk.byteLength
    if (bytes <= TRACE_STREAM_CAPTURE_BYTES) {
      captured += decoder.decode(chunk, { stream: true })
    } else {
      truncated = true
    }
  }

  const finalize = async (error?: unknown) => {
    if (finalized) return
    finalized = true
    captured += decoder.decode()
    const snapshot = createTraceBodySnapshot(captured, { alreadyTruncated: truncated })
    await onComplete(snapshot, error).catch(() => {})
  }

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      reader = stream.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          captureChunk(value)
          controller.enqueue(value)
        }
        controller.close()
        void finalize()
      } catch (err) {
        controller.error(err)
        void finalize(err)
      } finally {
        reader?.releaseLock()
        reader = null
      }
    },
    async cancel(reason) {
      const error = reason instanceof Error
        ? reason
        : new Error(reason ? `Stream cancelled: ${String(reason)}` : 'Stream cancelled')
      void finalize(error)
      await reader?.cancel(reason).catch(() => undefined)
    },
  })
}
