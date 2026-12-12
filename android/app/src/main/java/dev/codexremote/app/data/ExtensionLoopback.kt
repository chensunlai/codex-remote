package dev.codexremote.app.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import okio.ByteString.Companion.decodeBase64
import okio.ByteString.Companion.toByteString
import okio.buffer
import okio.source
import java.io.Closeable
import java.io.IOException
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Semaphore

/** agy permits a loopback parent. Keep its iframe on a separate, unguessable origin. */
internal class ExtensionLoopback(
    val authority: String,
    private val send: (String, String, String?) -> Boolean,
) : Closeable {
    private val port = authority.substringAfterLast(':').toInt()
    val origin = "http://127.0.0.1:$port"
    private val server = ServerSocket()
    private val jobs = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private val slots = Semaphore(32)
    private val pages = ConcurrentHashMap<String, String>()
    private val sockets = ConcurrentHashMap.newKeySet<Socket>()
    private class Stream(val socket: Socket) {
        val output = Channel<String>(64)
    }
    private val streams = ConcurrentHashMap<String, Stream>()

    init {
        require(authority.matches(Regex("[a-f0-9-]{36}\\.localhost:[0-9]{5}")) && port in 18000..31999)
        server.reuseAddress = true
        server.bind(InetSocketAddress("127.0.0.1", port))
        jobs.launch {
            while (!server.isClosed) {
                val client = try { server.accept() } catch (_: IOException) { break }
                if (!slots.tryAcquire()) { client.close(); continue }
                sockets.add(client)
                if (server.isClosed) { client.close(); break }
                launch {
                    try { client.use { serve(it) } }
                    catch (_: IOException) { /* A WebView may cancel a request at any point. */ }
                    finally { sockets.remove(client); slots.release() }
                }
            }
        }
    }

    // One-use main documents. No file paths or arbitrary proxy destinations are accepted.
    fun document(html: String): String {
        val path = "/" + UUID.randomUUID()
        if (pages.size >= 32) pages.clear()
        pages[path] = html
        return origin + path
    }

    private suspend fun serve(socket: Socket) {
        socket.soTimeout = 5000
        val source = socket.source().buffer()
        val peek = source.peek()
        var headerLength = 0L
        var host: String? = null
        var first = ""
        while (headerLength < 65536) {
            val end = peek.indexOf(10, 0, 65536 - headerLength)
            if (end < 1) return
            val line = peek.readUtf8(end + 1)
            if (!line.endsWith("\r\n")) return
            if (headerLength == 0L) first = line
            headerLength += end + 1
            if (line.startsWith("Host:", ignoreCase = true)) {
                if (host != null) return
                host = line.substringAfter(':').trim()
            }
            if (line == "\r\n") break
        }
        if (headerLength >= 65536) return
        if (host == "127.0.0.1:$port" && first.startsWith("GET ")) {
            val bytes = pages.remove(first.substringAfter("GET ").substringBefore(' '))?.toByteArray() ?: return
            val head = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\n" +
                "Referrer-Policy: no-referrer\r\nX-Frame-Options: DENY\r\nConnection: close\r\nContent-Length: ${bytes.size}\r\n\r\n"
            socket.getOutputStream().apply { write(head.toByteArray()); write(bytes) }
            return
        }
        if (host != authority) return
        socket.soTimeout = 0
        val id = UUID.randomUUID().toString()
        val stream = Stream(socket)
        streams[id] = stream
        val writer = jobs.launch {
            try {
                val output = socket.getOutputStream()
                for (data in stream.output) output.write(data.decodeBase64()?.toByteArray() ?: break)
            } catch (_: IOException) { /* Closed by Chromium. */ }
            finally { socket.close() }
        }
        try {
            if (!send(id, "open", null) || !send(id, "data", source.readByteString(headerLength).base64())) return
            val buffer = ByteArray(32768)
            while (true) {
                val length = source.read(buffer)
                if (length < 0 || !send(id, "data", buffer.toByteString(0, length).base64())) break
            }
        } finally {
            if (streams.remove(id) != null) send(id, "close", null)
            writer.cancel()
        }
    }

    fun receive(id: String, action: String, data: String) {
        val stream = streams[id] ?: return
        if (action == "close") {
            streams.remove(id)
            stream.output.close()
        } else if (action != "data" || !stream.output.trySend(data).isSuccess) {
            stream.socket.close()
        }
    }

    fun disconnect() {
        streams.values.forEach { it.socket.close() }
        streams.clear()
    }

    override fun close() {
        server.close()
        sockets.forEach { it.close() }
        jobs.cancel()
        pages.clear()
    }
}
