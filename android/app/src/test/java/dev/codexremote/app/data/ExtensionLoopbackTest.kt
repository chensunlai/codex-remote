package dev.codexremote.app.data

import java.net.BindException
import java.net.Socket
import java.util.Base64
import java.util.UUID
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test

class ExtensionLoopbackTest {
    private val packets = LinkedBlockingQueue<Triple<String, String, String?>>()
    private fun listener(): ExtensionLoopback {
        for (port in 19880..19900) {
            try {
                return ExtensionLoopback("${UUID.randomUUID()}.localhost:$port") { id, action, data ->
                    packets.offer(Triple(id, action, data))
                }
            } catch (_: BindException) { continue }
        }
        error("No test port")
    }

    @Test fun servesOneUseDocumentsButNeverForwardsOtherHosts() {
        listener().use { relay ->
            val port = relay.authority.substringAfter(':').toInt()
            val path = relay.document("<p>original</p>").removePrefix(relay.origin)
            fun request(host: String) = Socket("127.0.0.1", port).use {
                it.soTimeout = 3000
                it.getOutputStream().write("GET $path HTTP/1.1\r\nHost: $host\r\n\r\n".toByteArray())
                it.getInputStream().readBytes().decodeToString()
            }
            assertEquals("", request("other.localhost:$port"))
            assertTrue(request("127.0.0.1:$port").endsWith("<p>original</p>"))
            assertEquals("", request("127.0.0.1:$port"))
            assertTrue(packets.isEmpty())
        }
    }

    @Test fun transparentlyForwardsBinaryAndDropsDisconnectedStreams() {
        listener().use { relay ->
            Socket("127.0.0.1", relay.authority.substringAfter(':').toInt()).use { socket ->
                socket.soTimeout = 3000
                val request = "POST / HTTP/1.1\r\nHost: ${relay.authority}\r\nContent-Length: 3\r\n\r\n".toByteArray()
                val body = byteArrayOf(0, -1, 13)
                socket.getOutputStream().write(request + body)
                fun packet() = requireNotNull(packets.poll(3, TimeUnit.SECONDS))
                val open = packet()
                assertEquals("open", open.second)
                assertArrayEquals(request, Base64.getDecoder().decode(packet().third))
                assertArrayEquals(body, Base64.getDecoder().decode(packet().third))
                relay.receive(open.first, "data", Base64.getEncoder().encodeToString(body))
                assertArrayEquals(body, socket.getInputStream().readNBytes(3))
                relay.disconnect()
                assertEquals(-1, socket.getInputStream().read())
            }
        }
    }
}
