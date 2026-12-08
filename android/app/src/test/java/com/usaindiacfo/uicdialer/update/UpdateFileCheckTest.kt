package com.usaindiacfo.uicdialer.update

import com.usaindiacfo.uicdialer.sync.CallLogPlan
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateFileCheckTest {
    private fun check(pkg: String? = "app", code: Long = 200, ours: Set<String> = setOf("k"), theirs: Set<String> = setOf("k")) =
        AppUpdater.wrongApkReason("app", 150, pkg, code, ours, theirs)

    @Test fun `a newer build of this app with the same key is fine`() = assertNull(check())

    @Test fun `another app is refused`() = assertEquals("it is a different app", check(pkg = "other"))

    @Test fun `an older or equal build is refused`() {
        assertEquals("it is not newer than the installed version", check(code = 150))
        assertEquals("it is not newer than the installed version", check(code = 100))
    }

    @Test fun `a different signing key is refused`() = assertEquals("it is signed with a different key", check(theirs = setOf("x")))

    @Test fun `what the phone cannot read is not judged`() {
        assertNull(check(pkg = null, code = 0, theirs = emptySet()))
        assertNull(check(ours = emptySet(), theirs = setOf("x")))
    }

    @Test fun `only a refusal of the content is skipped past`() {
        assertTrue(CallLogPlan.refused(400, true))
        assertTrue(CallLogPlan.refused(422, true))
        assertFalse(CallLogPlan.refused(400, false))
        assertFalse(CallLogPlan.refused(429, true))
        assertFalse(CallLogPlan.refused(500, true))
        assertFalse(CallLogPlan.refused(401, true))
    }
}
