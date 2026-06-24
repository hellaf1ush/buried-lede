# ISP Proxy Transcript Smoke Notes

## Context

This note records what we learned while testing subtitle extraction for:

```text
https://www.youtube.com/watch?v=b_9D7T0n4RA
```

The project had an ISP proxy configured in `.dev.vars`:

```text
WEBSHARE_PROXY_HOST=<ISP_PROXY_IP·见.secrets未入库>
WEBSHARE_PROXY_PORT=41147
WEBSHARE_USERNAME=<redacted>
WEBSHARE_PASSWORD=<redacted>
```

Do not commit raw proxy credentials. It is fine to record host/port and the observed behavior.

## What Worked

The ISP proxy itself is valid.

Using normal command-line proxy clients, the exit IP was confirmed:

```text
https://api.ipify.org?format=json -> {"ip":"<ISP_PROXY_IP·见.secrets未入库>"}
```

The target YouTube watch page is reachable through the ISP proxy:

```text
watch_http=200
remote_ip=<ISP_PROXY_IP·见.secrets未入库>
```

`yt-dlp` using the same ISP proxy successfully downloaded the Chinese subtitle:

```text
file=/tmp/ytdlp_audit_b_9D7T0n4RA.zh.vtt
bytes=46710
cueCount=790
language=zh
```

Important detail: `yt-dlp` did not rely only on the normal web watch `captionTracks` URL. It used the YouTube Android VR player API path:

```text
Downloading android vr player API JSON
Downloading subtitles: zh
```

That is why the project added `innertube_player` as a subtitle discovery method. In our source audit vocabulary, this is still:

```text
kind=transcript
method=innertube_player
transport=webshare_proxy
isOriginalTranscript=true
```

It is not Gemini video understanding.

## What Did Not Work

The web watch page exposed a `zh` manual caption track, but fetching that track's `baseUrl` directly returned:

```text
http=200
bytes=0
content-length=0
```

This happened for:

```text
original baseUrl
fmt=json3
fmt=srv3
fmt=vtt
```

So this video is a good test case for why `watch_caption_tracks` is not enough. The track can be discoverable while the web timedtext payload is empty.

## Wrangler Local Caveat

The Worker proxy implementation uses Cloudflare TCP sockets:

```ts
connect(proxyHost, { secureTransport: "starttls" })
CONNECT www.youtube.com:443
socket.startTls()
GET /watch or POST /youtubei/v1/player
```

This follows the Cloudflare `cloudflare:sockets` API shape: `startTls()` requires the initial socket to be created with `secureTransport: "starttls"`.

Two local-only issues appeared during testing:

1. Shell-level proxy variables can contaminate `wrangler dev`.

   If the shell has these variables:

   ```text
   HTTP_PROXY
   HTTPS_PROXY
   ALL_PROXY
   http_proxy
   https_proxy
   all_proxy
   ```

   wrangler prints:

   ```text
   Proxy environment variables detected. We'll use your proxy for fetch requests.
   ```

   For ISP proxy smoke tests, start local dev with those variables removed:

   ```bash
   env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY \
     -u http_proxy -u https_proxy -u all_proxy \
     npm run dev
   ```

2. Even after clearing shell proxy variables, local workerd failed after CONNECT, during HTTPS write:

   ```text
   proxy_failed
   stage=https_write
   message=internal error
   ```

   Evidence from the staged proxy errors:

   ```text
   tcp_open      ok
   connect_write ok
   connect_read  ok
   start_tls     ok
   tls_open      ok
   https_write   internal error
   ```

   This means the proxy credentials and CONNECT tunnel are not the failing part. The failure is in local workerd's TLS socket/write path after the tunnel is established.

The code now waits for both:

```ts
await socket.opened;
const secureSocket = socket.startTls();
await secureSocket.opened;
```

That is the correct thing to do, but it did not eliminate the local workerd `https_write` internal error.

## Source Audit Behavior

The project should treat these as separate outcomes:

### Subtitle Success

When the Worker subtitle path succeeds:

```text
kind=transcript
provider=youtube
method=innertube_player
transport=webshare_proxy
language=zh
isOriginalTranscript=true
```

### Subtitle Failure With Gemini Fallback

When Worker proxy fetch fails but Gemini fallback is allowed:

```text
kind=video_understanding
provider=gemini
method=youtube_url_video_understanding
transport=gemini_api
language=unknown
isOriginalTranscript=false
fallbackFrom.errorCode=proxy_failed
```

This distinction matters. Gemini video understanding is a valid content source, but it must never be presented as original subtitle extraction.

## Recommended Future Checks

Use this checklist when testing ISP subtitle behavior:

1. Confirm proxy exit IP with `api.ipify.org`.
2. Confirm YouTube watch page returns HTTP 200 through the ISP proxy.
3. Inspect whether web `captionTracks` exists.
4. Fetch web timedtext payload and record byte length.
5. If web timedtext is empty, try Innertube/player.
6. Compare with `yt-dlp --proxy ... --write-subs --skip-download`.
7. In Worker local, check whether failures are:
   - `proxy_unavailable`: configuration missing.
   - `connect_*`: proxy tunnel problem.
   - `https_write`: local workerd TLS socket/write problem.
   - `no_caption`: video has no public caption payload.
   - `video_understanding`: expected fallback after recoverable subtitle failure.

## Practical Conclusion

For this video, the ISP proxy works and can retrieve subtitles when the client uses the YouTube player API path. The project's design should therefore keep all three subtitle methods:

```text
timedtext_list
watch_caption_tracks
innertube_player
```

and keep source audit explicit enough to distinguish:

```text
original subtitle extraction
vs.
Gemini video understanding fallback
```

For local development, do not use `wrangler dev` proxy failure alone as proof that the ISP proxy is bad. Verify with curl or `yt-dlp` first, because local workerd may fail inside the post-CONNECT TLS socket path.
