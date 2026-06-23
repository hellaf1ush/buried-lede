import { AppError } from "../../utils/errors";

export function assertFetchOk(response: Response, message: string): void {
  if (response.ok) return;
  throw new AppError(response.status === 403 || response.status === 429 ? "captcha_or_blocked" : "stream_interrupted", message);
}

export function noCaption(message = "该视频没有可用公开字幕。"): AppError {
  return new AppError("no_caption", message);
}
