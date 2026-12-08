package com.usaindiacfo.uicdialer.sync

import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLHandshakeException
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NetworkErrorTest {
    @Test fun connectionFailuresAreNetwork() {
        assertTrue(isNetworkError(SocketTimeoutException("timeout")))
        assertTrue(isNetworkError(UnknownHostException("calls.usaindiacfo.us")))
        assertTrue(isNetworkError(SSLHandshakeException("handshake")))
        assertTrue(isNetworkError(IOException("wrapped", java.net.ConnectException("refused"))))
    }

    @Test fun fileErrorsAreNotNetwork() {
        // e.g. MediaExtractor on a corrupt recording, or a read error from the content provider.
        assertFalse(isNetworkError(IOException("Failed to instantiate extractor.")))
        assertFalse(isNetworkError(IOException("read failed: EIO (I/O error)")))
    }

    @Test fun wrongFileSizeIsNotNetwork() {
        // A file longer than the size stored for it: retried as "network trouble" it blocked every later file.
        assertFalse(isNetworkError(java.net.ProtocolException("expected 17449 bytes but received 24576")))
        assertFalse(isNetworkError(IOException("wrapped", java.net.ProtocolException("expected 17449 bytes but received 24576"))))
        assertTrue(isNetworkError(java.net.ProtocolException("unexpected end of stream")))
    }
}
