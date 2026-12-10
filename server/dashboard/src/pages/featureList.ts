/** What UIC Dialer does, for the Features page. [title, what it does for you, how to use it, who]. Keep it true to the code. */
export type Who = "me" | "off" | "mgr" | "adm";
export type Feature = [title: string, what: string, how: string, who?: Who];

export const WHO_LABEL: Record<Who, string> = { me: "You turn on", off: "Ask your admin", mgr: "Managers", adm: "Admin" };

export const SECTIONS: { id: string; title: string; intro: string; items: Feature[] }[] = [
  {
    id: "phone",
    title: "Phone app",
    intro: "Three tabs: Today, Calls, Contacts. Your picture at the top right opens Settings.",
    items: [
      ["Today queue", "One person at a time, in the right order: overdue, due today, missed calls, call lists, new leads.", "Each row's ⋯ menu: WhatsApp, Done, Snooze, Details. Your numbers against today's target sit underneath."],
      ["Dials on your SIM", "Tap Call and it dials straight away. Two SIMs? It remembers which one you used for that number.", "The keypad pastes numbers, shows matching contacts as you type, and has a WhatsApp button."],
      ["One-tap outcome", "After each call: Interested, Call back, Not interested or No answer.", "Call back offers In 1 hour, Tomorrow 11 am, Next week, Next month, or any day and time."],
      ["Call-back alarms", "\"Call Rahul at 3:30 pm\" rings with Call now and Snooze 15 min, plus a heads-up shortly before.", "Change the morning reminder time in Settings > Reminders."],
      ["Morning report", "Each morning: today's follow-ups and yesterday's calls (UIC vs phone dialer, answered, talk time, missed). Managers also see their team and who called least.", "Comes with the morning reminder. Only calls uploaded by then are counted.", "off"],
      ["Missed calls and new leads", "A missed call or a new lead lands on Today and notifies you with Call back and WhatsApp.", "Nothing to set up."],
      ["Caller card", "When the phone rings you see who it is, what the last call was about and the plan for this call.", "Works for incoming and outgoing calls."],
      ["\"Tried to reach you\" WhatsApp", "After No answer, send a ready WhatsApp so they can call you back. Their name and yours fill in; you press Send.", "Turn on Message after saving and pick the template."],
      ["Call lists with auto-dial", "Start a list from Today. After each outcome the next number dials in 5 seconds; Cancel stops it.", "A team pool list shows when it opens outside its calling hours."],
      ["Do-not-call", "Mark a number DNC with a reason. Anyone who dials it later gets a warning first.", "Only managers can remove a number from DNC."],
      ["Calls and recordings", "Search your calls by name, number or words said. Play the recording and read the transcript in English.", "Calls tab > Recorded."],
      ["Dial from my laptop", "Click Call on the laptop and your phone dials by itself.", "Settings > Calling.", "me"],
      ["Self-help", "See if your phone is set up right, when it last uploaded, and send a report if something breaks.", "Settings > My phone."],
    ],
  },
  {
    id: "laptop",
    title: "Laptop",
    intro: "The Windows UIC Dialer app, or the dashboard in a browser. Calls still go out on your phone's SIM.",
    items: [
      ["Click to call", "Click Call on Today, a contact or search. The phone dials on its SIM; you talk on your PC headset.", "Pair the phone with Phone Link once, or turn on Dial from my laptop on the phone."],
      ["Type a number anywhere", "Start typing digits and search opens. Press Enter to call. Ctrl+K also opens search.", "Works on every page."],
      ["Call bar and outcome", "\"On call with X · 2:14\", a notes box, and the outcome dialog when the call ends.", "Notes typed during the call fill into the outcome note."],
      ["Desktop reminders", "A Windows pop-up when a follow-up is due or you missed a call.", "Click Turn on desktop reminders on the banner.", "me"],
      ["Call lists", "Next number, Call now or Skip, the script, and the last calls to that number side by side.", "Auto-dials the next number 5 seconds after you save."],
    ],
  },
  {
    id: "dash",
    title: "Dashboard",
    intro: "Today, Contacts, Calls and Call lists for everyone. Managers and admins also get Admin.",
    items: [
      ["Contacts and lead status", "Search and filter by owner, status, Zoho lead status, due date and the customer's mood (AI summary).", "Filters on the Contacts page; build a call list from any filter."],
      ["Calls", "Every call you can see, searchable by words said, with filters for direction, date, rep, recording, talk time and customer mood.", "Export to CSV."],
      ["AI summary and coaching", "A short summary, action items, the customer's mood, and a coaching score.", "Settings > AI.", "off"],
      ["Build a call list", "From a contacts filter, picked contacts or a CSV. Assign reps and a script; pause, resume or reset.", "Call lists > New call list.", "mgr"],
      ["Team pool for SDRs", "Numbers nobody picked up are added to a shared list automatically. SDRs call them in set hours, first come first served, a set number of tries each.", "New call list > Team pool: Add not-answered calls, tries, calling hours.", "mgr"],
      ["Calling order by lead status", "Call lists give reps the lead statuses you care about first (for example Qualified before Not Contacted).", "Settings > Calling > Calling order by lead status.", "adm"],
      ["Team", "Calls, connected rate, talk time, follow-ups done and overdue per rep, who is on a call now.", "Admin > Team.", "mgr"],
      ["Health", "Which phones need attention, and reps' Send reports.", "Admin > Health.", "mgr"],
    ],
  },
  {
    id: "auto",
    title: "Automatic",
    intro: "Things that happen without you doing anything.",
    items: [
      ["Recording upload", "Each recording is matched to its call and uploaded. Gaps are repaired every 15 minutes.", "Needs auto-record on in the phone maker's dialer."],
      ["Every number becomes a contact", "Owned by the rep who called it most. Staff SIMs, colleagues and DNC numbers are skipped.", "No typing needed."],
      ["Transcript and English", "Calls are transcribed and translated to English. Very short and unanswered calls are skipped.", "Shown on the call page."],
      ["Zoho CRM", "Each call adds a Call and a Note to the matching Zoho Contact or Lead.", "Needs the Zoho connection.", "off"],
      ["Daily calling report", "Yesterday per rep: calls from UIC and from the phone dialer, answered, not answered, missed, talk time. Posted to Zoho Cliq.", "Needs a Cliq channel in Settings > Alerts.", "off"],
      ["Sales OS", "Your Sales OS leads land on Today with the research; calls and outcomes go back.", "Settings > Sales OS.", "off"],
    ],
  },
];
