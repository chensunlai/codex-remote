package dev.codexremote.app.ui

import android.graphics.BitmapFactory
import android.net.Uri
import android.webkit.MimeTypeMap
import android.webkit.WebResourceResponse

/** Resolve host resources separately from the official extension's versioned assets. */
internal fun officialWebViewResource(
    url: Uri,
    originHost: String?,
    load: (version: String, path: String) -> ByteArray,
    onFailure: (Throwable) -> Unit,
    loadImage: ((List<String>) -> ByteArray)? = null,
): WebResourceResponse? {
    if (url.host != originHost) return null
    if (url.path == "/favicon.ico") {
        return WebResourceResponse("image/x-icon", null, 204, "No Content", emptyMap(), ByteArray(0).inputStream())
    }
    val segments = url.pathSegments
    val suffix = url.lastPathSegment?.substringAfterLast('.', "")?.lowercase().orEmpty()
    val image = MimeTypeMap.getSingleton().getMimeTypeFromExtension(suffix)?.startsWith("image/") == true
    return runCatching {
        require(segments.size >= 3 && segments.first() == "extension") { "资源路径无效" }
        val version = segments[1]
        val path = segments.drop(2).joinToString("/")
        val mime = when {
            path.endsWith(".mjs") || path.endsWith(".js") -> "text/javascript"
            path.endsWith(".wasm") -> "application/wasm"
            else -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(path.substringAfterLast('.')) ?: "application/octet-stream"
        }
        WebResourceResponse(mime, "UTF-8", 200, "OK",
            mapOf("Cache-Control" to "private, max-age=31536000, immutable"), load(version, path).inputStream())
    }.getOrElse { failure ->
        if (image) {
            // Relative Markdown images resolve against the extension's webview base URL.
            // Only fall back on a missing asset, never on auth or integrity errors.
            if (loadImage != null && segments.size >= 4 && segments[0] == "extension" && segments[2] == "webview" &&
                failure.message?.contains("ENOENT") == true && suffix in setOf("jpg", "jpeg", "png", "gif", "webp", "bmp", "avif")) {
                runCatching {
                    val bytes = loadImage(segments.drop(3))
                    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                    require(bounds.outWidth > 0 && bounds.outHeight > 0)
                    // The same URL can refer to different files in different windows.
                    return WebResourceResponse(bounds.outMimeType, null, 200, "OK",
                        mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff"), bytes.inputStream())
                }
            }
            return WebResourceResponse("text/plain", null, 404, "Not Found",
                mapOf("Cache-Control" to "no-store"), ByteArray(0).inputStream())
        }
        onFailure(failure)
        WebResourceResponse("text/plain", "UTF-8", 502, "Resource unavailable", emptyMap(), ByteArray(0).inputStream())
    }
}
