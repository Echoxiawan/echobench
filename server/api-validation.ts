import { z } from 'zod';
import type { AttachSessionRequest, BatchStartRequest, SessionConfig } from '../src/types.js';

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'HttpError';
  }
}

const optionalText = z.string().max(4096).optional();
const localPort = z.number().int().min(1).max(65535).optional();

const sessionConfigSchema = z.object({
  platform: z.enum(['android', 'ios']),
  deviceId: z.string().trim().min(1).max(1024),
  platformVersion: optionalText,
  app: optionalText,
  packageName: optionalText,
  activity: optionalText,
  bundleId: optionalText,
  xcodeOrgId: optionalText,
  xcodeSigningId: optionalText,
  wdaBundleId: optionalText,
  allowProvisioning: z.boolean().optional(),
  usePreinstalledWDA: z.boolean().optional(),
  multiDevice: z.boolean().optional(),
  skipSourceCache: z.boolean().optional(),
  systemPort: localPort,
  mjpegServerPort: localPort,
  wdaLocalPort: localPort,
  derivedDataPath: optionalText,
  wdaDirectUrl: z.string().url().max(4096).refine((value) => {
    try {
      const protocol = new URL(value).protocol;
      return protocol === 'http:' || protocol === 'https:';
    } catch {
      return false;
    }
  }, 'wdaDirectUrl 只支持有效的 http/https 地址').optional(),
}).strict();

const attachSessionRequestSchema = z.object({
  appiumUrl: z.string().trim().min(1).max(4096).superRefine((value, context) => {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        context.addIssue({ code: 'custom', message: 'Appium Server URL 只支持 http/https' });
      }
    } catch {
      context.addIssue({ code: 'custom', message: 'Appium Server URL 不是合法地址' });
    }
  }),
  sessionId: z.string().trim().min(1).max(1024),
  platform: z.enum(['android', 'ios']),
  deviceId: z.string().trim().max(1024).optional(),
  mjpegPort: localPort,
}).strict();

const batchStartBasicsSchema = z.object({
  platform: z.enum(['android', 'ios']),
  dispatchMode: z.enum(['matrix', 'shard']),
  devices: z.array(z.object({
    deviceId: z.string().trim().min(1).max(1024),
    name: z.string().max(1024),
    platform: z.enum(['android', 'ios']),
  }).passthrough()).min(1).max(12),
  cases: z.array(z.object({
    id: z.string().min(1).max(1024),
    fileName: z.string().min(1).max(4096),
    enabled: z.boolean(),
    script: z.unknown(),
  }).passthrough()).min(1).refine((cases) => cases.some((item) => item.enabled), '请至少导入并启用 1 份 YAML 用例'),
  liveStream: z.boolean(),
}).passthrough();

export function validateBatchStartRequest(value: unknown): BatchStartRequest {
  parseRequest(batchStartBasicsSchema, value);
  return value as BatchStartRequest;
}

export function validateSessionConfig(value: unknown): SessionConfig {
  return parseRequest(sessionConfigSchema, value);
}

export function validateAttachSessionRequest(value: unknown): AttachSessionRequest {
  return parseRequest(attachSessionRequestSchema, value);
}

function parseRequest<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const field = issue?.path.length ? `${issue.path.join('.')}: ` : '';
  throw new HttpError(400, `${field}${issue?.message ?? '请求参数无效'}`);
}

export async function readJsonBody<T = unknown>(source: AsyncIterable<Uint8Array | string>, declaredLength?: string): Promise<T> {
  const maxBytes = 10 * 1024 * 1024;
  const contentLength = Number(declaredLength);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new HttpError(413, '请求内容超过 10MB');
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let tooLarge = false;
  for await (const chunk of source) {
    if (tooLarge) continue;
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > maxBytes) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(buffer);
  }
  if (tooLarge) throw new HttpError(413, '请求内容超过 10MB');
  const content = Buffer.concat(chunks, totalBytes).toString('utf8');
  try {
    return JSON.parse(content || '{}') as T;
  } catch (cause) {
    if (cause instanceof SyntaxError) throw new HttpError(400, '请求 JSON 格式无效');
    throw cause;
  }
}

export function mapApiError(cause: unknown): { status: number; message: string } {
  if (cause instanceof HttpError) return { status: cause.status, message: cause.message };
  if (cause instanceof z.ZodError) {
    const issue = cause.issues[0];
    const field = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    return { status: 400, message: `${field}${issue?.message ?? '请求参数无效'}` };
  }
  if (cause instanceof SyntaxError) return { status: 400, message: '请求 JSON 格式无效' };
  return { status: 500, message: cause instanceof Error ? cause.message : String(cause) };
}
