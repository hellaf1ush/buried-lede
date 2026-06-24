export type AppErrorCode =
  | "invalid_url"
  | "no_caption"
  | "captcha_or_blocked"
  | "login_required"
  | "region_limited"
  | "parse_failed"
  | "proxy_unavailable"
  | "proxy_failed"
  | "browser_unavailable"
  | "browser_session_missing"
  | "browser_session_expired"
  | "browser_login_challenge"
  | "browser_timeout"
  | "transcript_too_large"
  | "rate_limited"
  | "gemini_rate_limited"
  | "stream_interrupted"
  | "context_save_failed"
  | "queue_unavailable"
  | "section_not_found"
  | "invalid_request";

export class AppError extends Error {
  constructor(
    readonly code: AppErrorCode,
    message: string,
    readonly status = 400
  ) {
    super(message);
  }

  toResponse() {
    return {
      error: {
        code: this.code,
        message: this.message
      }
    };
  }
}

export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  return new AppError("stream_interrupted", "生成流中断，请恢复 partial 或重新生成。", 500);
}
