package com.usaindiacfo.uicdialer.reminders

import com.usaindiacfo.uicdialer.data.api.FollowUpItem
import com.usaindiacfo.uicdialer.data.api.FollowUpKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant

class ReminderPlanTest {
    @Test fun `morning report text for a rep and a manager`() {
        val r = com.usaindiacfo.uicdialer.data.api.MeReport(viaUic = 30, viaPhone = 12, answered = 18, missed = 3, talkS = 4800, followUpsOverdue = 2)
        val lines = ReminderPlan.reportText(r).lines()
        assertEquals("Yesterday: 42 calls (30 UIC, 12 phone dialer) · 18 answered · 1 h 20 m talk · 3 missed", lines[0])
        assertEquals("2 overdue follow-ups", lines[1])
        val m = r.copy(followUpsOverdue = 0, team = com.usaindiacfo.uicdialer.data.api.TeamReport(reps = 5, viaUic = 50, viaPhone = 10, answered = 30, missed = 4,
            lowest = listOf(com.usaindiacfo.uicdialer.data.api.LowRep("Ravi", 0))))
        val ml = ReminderPlan.reportText(m).lines()
        assertEquals("Team (5): 60 calls · 30 answered · 4 missed", ml[1])
        assertEquals("Fewest calls: Ravi 0", ml[2])
        assertEquals("Yesterday: no calls", ReminderPlan.reportText(com.usaindiacfo.uicdialer.data.api.MeReport()).lines()[0])
    }

    @Test fun interestedButNotInZohoIsToldOncePerCustomer() {
        val a = com.usaindiacfo.uicdialer.data.api.NotInZohoItem("c1", "+919876543210", "Zaheer")
        val b = com.usaindiacfo.uicdialer.data.api.NotInZohoItem("c2", "+919876543211")
        assertEquals(listOf(a, b), ReminderPlan.newNotInZoho(listOf(a, b, a), emptySet()))
        assertEquals(listOf(b), ReminderPlan.newNotInZoho(listOf(a, b), setOf("c1")))
        assertEquals(emptyList<Any>(), ReminderPlan.newNotInZoho(listOf(a), setOf("c1")))
    }

    // 2026-11-18 10:00 IST
    private val now = Instant.parse("2026-11-18T04:30:00Z").toEpochMilli()

    private fun item(key: String, due: String, kind: FollowUpKind = FollowUpKind.FOLLOW_UP) =
        FollowUpItem(key = key, kind = kind, phoneE164 = "+919876543210", name = "Rahul", dueAt = due)

    @Test fun newSalesOsLeadGetsOneSecondAlertAtItsRemindTime() {
        val lead = FollowUpItem(
            key = "task:l1", kind = FollowUpKind.NEW_LEAD, phoneE164 = "+919876543210", name = "Priya Shah",
            dueAt = "2026-11-18T04:25:00Z", slaDueAt = "2026-11-18T04:35:00Z", remindAt = "2026-11-18T04:35:00Z",
        )
        val noRemind = lead.copy(key = "task:l2", remindAt = null)
        val plan = ReminderPlan.plan(listOf(lead, noRemind), emptyMap(), now)
        assertEquals(listOf("leaddue:task:l1"), plan.map { it.key })
        assertEquals(Instant.parse("2026-11-18T04:35:00Z").toEpochMilli(), plan[0].atMs)
        assertEquals("New lead still not called: call Priya Shah now", ReminderPlan.title(plan[0]))
        // Fired once: not again on the next sync.
        assertEquals(emptyList<String>(), ReminderPlan.plan(listOf(lead), emptyMap(), now, mapOf("leaddue:task:l1" to plan[0].atMs)).map { it.key })
        // Called (the server no longer returns the lead): a notice still showing comes down.
        assertEquals(setOf("leaddue:task:l1"), ReminderPlan.staleNotices(mapOf("leaddue:task:l1" to plan[0].atMs), emptyList(), 10))
        assertEquals(emptySet<String>(), ReminderPlan.staleNotices(mapOf("leaddue:task:l1" to plan[0].atMs), listOf(lead), 10))
    }

    @Test fun leadAlertHeldDuringACallComesBackLater() {
        val lead = FollowUpItem(
            key = "task:l1", kind = FollowUpKind.NEW_LEAD, phoneE164 = "+919876543210", name = "Venu",
            dueAt = "2026-11-18T03:00:00Z", remindAt = "2026-11-18T04:28:00Z", holdOnCall = true,
        )
        val key = ReminderPlan.leadDueKey(lead.key)
        val held = now + ReminderPlan.HOLD_MS
        val plan = ReminderPlan.plan(listOf(lead), mapOf(key to held), now)
        assertEquals(listOf(held), plan.map { it.atMs }) // a re-sync during the call must not ring it at once
        assertEquals(true, plan[0].holdOnCall)
        // A long call: the first time is over 30 minutes ago, the held one still counts.
        assertEquals(listOf(now + 3_600_000), ReminderPlan.plan(listOf(lead), mapOf(key to now + 3_600_000), now + 3_000_000).map { it.atMs })
        // Shown at the held time: not again.
        assertEquals(emptyList<Long>(), ReminderPlan.plan(listOf(lead), emptyMap(), held, mapOf(key to held)).map { it.atMs })
    }

    @Test fun onlyFutureContactFollowUpsGetAlarms() {
        val plan = ReminderPlan.plan(
            listOf(
                item("contact:b", "2026-11-18T10:00:00Z"),
                item("contact:a", "2026-11-18T05:00:00Z"),
                item("contact:a", "2026-11-18T05:00:00Z"), // also in "upcoming"
                item("contact:past", "2026-11-18T04:00:00Z"),
                item("task:m", "2026-11-18T06:00:00Z", FollowUpKind.MISSED_CALL),
                item("contact:bad", "not a date"),
            ),
            emptyMap(), now,
        )
        assertEquals(listOf("contact:a", "contact:b"), plan.map { it.key })
        assertEquals(Instant.parse("2026-11-18T05:00:00Z").toEpochMilli(), plan[0].atMs)
    }

    @Test fun snoozeWinsEvenAfterDueTimePassed() {
        val snoozedTo = now + 15 * 60_000L
        val plan = ReminderPlan.plan(
            listOf(item("contact:past", "2026-11-18T04:00:00Z"), item("contact:later", "2026-11-18T10:00:00Z")),
            mapOf("contact:past" to snoozedTo, "contact:later" to now - ReminderPlan.GRACE_MS - 1), // an expired snooze is ignored
            now,
        )
        assertEquals(listOf("contact:past" to snoozedTo, "contact:later" to Instant.parse("2026-11-18T10:00:00Z").toEpochMilli()), plan.map { it.key to it.atMs })
    }

    @Test fun liveSnoozesDropsGoneAndExpired() {
        val s = mapOf("contact:a" to now + 1, "contact:gone" to now + 1, "contact:old" to now - ReminderPlan.GRACE_MS - 1)
        assertEquals(mapOf("contact:a" to now + 1), ReminderPlan.liveSnoozes(s, setOf("contact:a", "contact:old"), now))
    }

    @Test fun dueButUnfiredAlarmSurvivesResyncWithinGrace() {
        val due = Instant.parse("2026-11-18T04:27:00Z").toEpochMilli() // 3 min ago; a late setWindow alarm may not have fired
        val items = listOf(item("contact:late", "2026-11-18T04:27:00Z"), item("contact:old", "2026-11-18T03:00:00Z"))
        assertEquals(listOf("contact:late" to due), ReminderPlan.plan(items, emptyMap(), now).map { it.key to it.atMs })
        // Once it fired, it is not armed again.
        assertEquals(emptyList<String>(), ReminderPlan.plan(items, emptyMap(), now, mapOf("contact:late" to due)).map { it.key })
    }

    @Test fun firedSnoozeDoesNotReviveEarlierDueTime() {
        val due = Instant.parse("2026-11-18T04:10:00Z").toEpochMilli()
        val snoozed = due + ReminderPlan.SNOOZE_MS // fired at 4:25, snooze cleared
        val plan = ReminderPlan.plan(listOf(item("contact:a", "2026-11-18T04:10:00Z")), emptyMap(), now, mapOf("contact:a" to snoozed))
        assertEquals(emptyList<String>(), plan.map { it.key })
    }

    @Test fun rearmKeepsOverdueUnfiredButNotFired() {
        val specs = listOf(
            ReminderSpec("contact:offline", now - 2 * 60 * 60_000L, "+91"), // fell due while the phone was off
            ReminderSpec("contact:done", now - 60_000L, "+91"),
            ReminderSpec("contact:ancient", now - ReminderPlan.REARM_MAX_AGE_MS - 1, "+91"),
            ReminderSpec("contact:future", now + 60_000L, "+91"),
        )
        val kept = ReminderPlan.rearmable(specs, mapOf("contact:done" to now - 60_000L), now)
        assertEquals(listOf("contact:offline", "contact:future"), kept.map { it.key })
    }

    @Test fun titleUsesIstTimeAndFallsBackToNumber() {
        val at = Instant.parse("2026-11-18T10:00:00Z").toEpochMilli() // 3:30 pm IST
        assertEquals("Call Rahul at 3:30 pm", ReminderPlan.title(ReminderSpec("k", at, "+919876543210", "Rahul")))
        assertEquals("Call +919876543210 at 3:30 pm", ReminderPlan.title(ReminderSpec("k", at, "+919876543210", " ")))
        assertEquals("12:05 am", ReminderPlan.timeText(Instant.parse("2026-11-17T18:35:00Z").toEpochMilli()))
    }

    @Test fun bodyJoinsCompanyAndNote() {
        assertEquals("Acme · Wants a quote", ReminderPlan.body(ReminderSpec("k", 0, "1", company = "Acme", lastNote = "Wants a quote")))
        assertEquals("Acme", ReminderPlan.body(ReminderSpec("k", 0, "1", company = "Acme", lastNote = "")))
        assertNull(ReminderPlan.body(ReminderSpec("k", 0, "1")))
    }

    @Test fun nextMorningIsNextNineIst() {
        fun ist(s: String) = Instant.parse(s).toEpochMilli()
        // 08:59 IST -> 09:00 same day
        assertEquals(ist("2026-11-18T03:30:00Z"), ReminderPlan.nextMorningMs(ist("2026-11-18T03:29:00Z"), 9))
        // exactly 09:00 IST and 09:00:01 -> tomorrow
        assertEquals(ist("2026-11-19T03:30:00Z"), ReminderPlan.nextMorningMs(ist("2026-11-18T03:30:00Z"), 9))
        assertEquals(ist("2026-11-19T03:30:00Z"), ReminderPlan.nextMorningMs(ist("2026-11-18T03:30:01Z"), 9))
        // 23:00 UTC is already the next IST day (04:30), so 09:00 that day
        assertEquals(ist("2026-11-19T03:30:00Z"), ReminderPlan.nextMorningMs(ist("2026-11-18T23:00:00Z"), 9))
        assertEquals("2026-11-19", ReminderPlan.istDate(ist("2026-11-18T23:00:00Z")))
    }

    @Test fun texts() {
        assertEquals("Good morning! No follow-ups due today", ReminderPlan.summaryText(0))
        assertEquals("You have 1 follow-up today", ReminderPlan.summaryText(1))
        assertEquals("You have 5 follow-ups today", ReminderPlan.summaryText(5))
        assertEquals("9:00 am", ReminderPlan.hourText(9))
        assertEquals("12:00 pm", ReminderPlan.hourText(12))
    }

    @Test fun newLeadsNotifyOnceLikeMissedCalls() {
        val lead = FollowUpItem(key = "task:l1", kind = FollowUpKind.NEW_LEAD, phoneE164 = "+919876543210", name = "Priya Shah", dueAt = "2026-11-18T04:00:00Z", source = "Website")
        val anon = lead.copy(key = "task:l2", name = null)
        val items = listOf(lead, anon, item("contact:a", "2026-11-18T10:00:00Z"))
        assertEquals(listOf("task:l1", "task:l2"), ReminderPlan.newLeads(items, emptySet()).map { it.key })
        assertEquals(listOf("task:l2"), ReminderPlan.newLeads(items, setOf("task:l1")).map { it.key })
        assertEquals("New lead: Priya Shah", ReminderPlan.newLeadTitle(lead))
        assertEquals("New lead: +919876543210", ReminderPlan.newLeadTitle(anon))
        assertEquals("Website", ReminderPlan.newLeadBody(lead))
        // Leads never get follow-up alarms; done leads are forgotten.
        assertEquals(listOf("contact:a"), ReminderPlan.plan(items, emptyMap(), now).map { it.key })
        assertEquals(setOf("task:l1"), ReminderPlan.liveLeadKeys(items, setOf("task:l1", "task:gone")))
    }

    @Test fun headsUpBeforeEachFutureFollowUp() {
        val due = Instant.parse("2026-11-18T05:00:00Z").toEpochMilli() // 10:30 IST, 30 min from now
        val plan = ReminderPlan.plan(listOf(item("contact:a", "2026-11-18T05:00:00Z").copy(brief = "Sales OS · Tier A")), emptyMap(), now, headsUpMin = 10)
        assertEquals(listOf("headsup:contact:a" to due - 10 * 60_000L, "contact:a" to due), plan.map { it.key to it.atMs })
        val heads = plan[0]
        assertEquals(true, heads.headsUp)
        assertEquals("In 10 min: call Rahul (10:30 am)", ReminderPlan.title(heads, due - 10 * 60_000L))
        assertEquals("Sales OS · Tier A", ReminderPlan.body(heads))
        assertEquals("Call Rahul at 10:30 am", ReminderPlan.title(plan[1]))
    }

    @Test fun noHeadsUpWhenOffSnoozedPastOrFired() {
        val items = listOf(item("contact:a", "2026-11-18T05:00:00Z"), item("contact:past", "2026-11-18T04:00:00Z"))
        assertEquals(listOf("contact:a"), ReminderPlan.plan(items, emptyMap(), now, headsUpMin = 0).map { it.key })
        // The past follow-up gets neither; a snoozed one only its snooze.
        val snoozed = ReminderPlan.plan(items, mapOf("contact:a" to now + 60_000L), now, headsUpMin = 10)
        assertEquals(listOf("contact:a"), snoozed.map { it.key })
        val at = Instant.parse("2026-11-18T05:00:00Z").toEpochMilli() - 10 * 60_000L
        val fired = ReminderPlan.plan(items, emptyMap(), now, mapOf("headsup:contact:a" to at), headsUpMin = 10)
        assertEquals(listOf("contact:a"), fired.map { it.key })
    }

    @Test fun noInstantHeadsUpAndNoRepeatAfterTheLeadTimeShrinks() {
        val due = Instant.parse("2026-11-18T04:35:00Z").toEpochMilli() // 5 min from now
        val items = listOf(item("contact:soon", "2026-11-18T04:35:00Z"))
        // Set for "in 5 minutes" with a 10 minute lead: no instant heads-up, only the call-time reminder.
        assertEquals(listOf("contact:soon"), ReminderPlan.plan(items, emptyMap(), now, headsUpMin = 10).map { it.key })
        // The same alarm armed earlier (then delayed by Doze) still fires.
        assertEquals(listOf("headsup:contact:soon", "contact:soon"), ReminderPlan.plan(items, emptyMap(), now, headsUpMin = 10, armed = setOf("headsup:contact:soon")).map { it.key })
        // A heads-up fired 30 min before; the admin then lowers the lead to 2 min: it does not ring again.
        val firedEarlier = mapOf("headsup:contact:soon" to due - 30 * 60_000L)
        assertEquals(listOf("contact:soon"), ReminderPlan.plan(items, emptyMap(), now, firedEarlier, headsUpMin = 2).map { it.key })
    }

    @Test
    fun `stale notices - done, moved or unchanged`() {
        val due = Instant.parse("2026-12-09T10:00:00Z").toEpochMilli()
        val hu = due - 10 * 60_000L
        val fired = mapOf(
            "headsup:contact:a" to hu, "contact:a" to due, // unchanged: both stay
            "headsup:contact:b" to hu, // b moved to 11:00: its heads-up goes
            "headsup:contact:c" to hu, "contact:c" to due, // c done: both go
        )
        val items = listOf(item("contact:a", "2026-12-09T10:00:00Z"), item("contact:b", "2026-12-09T11:00:00Z"))
        assertEquals(setOf("headsup:contact:b", "headsup:contact:c", "contact:c"), ReminderPlan.staleNotices(fired, items, 10))
        assertEquals(emptySet<String>(), ReminderPlan.staleNotices(emptyMap(), items, 10))
    }
}
