package com.usaindiacfo.uicdialer.ui.dialer

import org.junit.Assert.assertEquals
import org.junit.Test

class DialPadTest {
    @Test fun gridIsFourRowsOfThree() {
        assertEquals(4, DialPad.ROWS.size)
        DialPad.ROWS.forEach { assertEquals(3, it.size) }
        assertEquals("123456789*0#", DialPad.ROWS.flatten().joinToString("") { it.first })
    }

    @Test fun keySizeFitsColumn() {
        assertEquals(72f, DialPad.keySize(120f))       // wide phone: capped
        assertEquals(68f, DialPad.keySize(80f))        // narrow / "display size: large": shrinks
        assertEquals(48f, DialPad.keySize(40f))        // never below a tappable size
    }
}
