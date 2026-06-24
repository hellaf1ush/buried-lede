export function parseVideoId(input: string): string | null {
  const trimmed = input.trim();
  // 直接是 11 位视频 ID
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;

  try {
    const url = new URL(trimmed);
    const host = url.hostname.replace(/^www\./, "");

    if (host === "youtu.be") return normalizeVideoId(url.pathname.slice(1));
    if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
      if (url.pathname === "/watch") return normalizeVideoId(url.searchParams.get("v") ?? "");
      if (url.pathname.startsWith("/shorts/")) return normalizeVideoId(url.pathname.split("/")[2] ?? "");
      if (url.pathname.startsWith("/embed/")) return normalizeVideoId(url.pathname.split("/")[2] ?? "");
    }
  } catch {
    return null;
  }

  return null;
}

function normalizeVideoId(value: string): string | null {
  const id = value.trim();
  return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
}
