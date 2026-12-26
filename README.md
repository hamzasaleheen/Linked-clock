# Linked Clock

A clock app where **timers feed stopwatches that never reset on their own**.

- Every second a timer runs is added to each stopwatch it's linked to. Run a
  20-minute timer and its stopwatches go up by 20 minutes.
- Stopwatch totals are saved on the device and survive closing the app,
  restarting the phone, etc. They only go back to zero when you press
  **Reset** (or delete the stopwatch).
- Links are many-to-many: one timer can feed several stopwatches, and one
  stopwatch can be fed by several timers. Change links from either side
  (timer **Edit** or stopwatch **Edit**).
- Timers can be paused, reset, or given a new length at any time. Time they
  already ran stays on the stopwatches.
- Timers keep running while the app is closed. When you reopen it, the time is
  caught up — a timer that ran out while closed credits its full length.
- Stopwatches and timers can be renamed.
- **Interval timers:** set a work time, a rest time and a number of rounds
  (work → rest → work … → work). Only work time goes to the timer's
  stopwatches. Rest time never counts as work, but you can send it to its own
  stopwatch(es) — e.g. a "Total rest" stopwatch — if you want to track it.
  A short cue plays when switching between work and rest.
- **Ringtones:** each timer has its own ringtone. Pick a built-in one or
  upload your own sound file (mp3, m4a, wav, ogg…, up to 15 MB) from the timer
  editor or the **Ringtones** link at the bottom, where you can also preview
  and delete them.
- **Clock:** the current time and date are always shown at the top.
- **Lock-in totals:** three built-in stopwatches — **Daily**, **Weekly** and
  **Monthly lock in** — count the work time of *every* timer (each minute once,
  rest never counts) and reset on their own at midnight, at the end of Sunday
  (weeks run Monday–Sunday) and at the end of the month. A session that runs
  past midnight is split between the two days.
- **Daily commitment:** the first time you open the app each day it asks how
  long you'll study today. Skip it or change it any time that day from the
  dashboard.
- **Dashboard** (below the clocks; its own tab on phones):
  - *Today*: time locked in, when you started and stopped, and progress
    toward your commitment.
  - *Days / Weeks / Months*: average, median, best and lowest (with dates),
    totals, a bar chart (last 30 days / 12 weeks / 12 months, with your
    commitment marked on the daily chart) and a full table. The daily table
    lists each date's time, start time, end time, commitment and whether you
    met it.
  - *Commitments*: how many days you met your commitment, current and
    longest streak, and a list of every committed day with its length and
    result.
  - *Streaks & daily rhythm*: current/longest study streak, average start and
    finish time, earliest start and latest finish.
  - History starts from when this feature was added; **Clear dashboard
    history** wipes it without touching timers or stopwatches.
- **Commitment ring:** the big clock sits inside a ring that fills toward
  today's commitment, with a "only 25m to go — almost there!" nudge in the last
  half hour and a green ring once you've met it.
- **Session check-in:** when a timer finishes you're asked how focused you
  were (😫 / 😐 / 🔥) and where you studied (with your usual places one tap
  away). The dashboard's *Focus & places* section shows average focus, your
  most-used and best-focus places, time per place and every session.
- **Focus mode** (button under the clock, or press **F**): a full-screen view
  of just the running timer, today's progress and a **Got distracted** button
  that counts distractions.
- **Calendar heatmap:** up to a year of days as colored squares (darker =
  more hours), with commitment-met days outlined.
- **Look & feel:** background themes (Aurora, Sunset, Ocean, Forest, Plain,
  and a dim red *Night* mode for late sessions), collapsible dashboard
  sections, animated alarms, and keyboard shortcuts — **Space** start/pause,
  **R** reset, **F** focus mode, **Esc** exit.
- **Automatic night mode:** from sunset to sunrise the app switches to the
  dim red *Night* theme on its own, then back to your chosen background in the
  morning. Sun times are worked out on your device from your location (asked
  once; until allowed, estimated from your time zone) — nothing is sent
  anywhere. Turn it off with the checkbox under *Background*; picking
  *Night* as your background also turns it off and keeps the red light on all day.
- **Export backup / Import backup** at the bottom saves your data to a JSON
  file and loads it back.

## Running it

**Live app:** https://hamzasaleheen.github.io/Linked-clock/ (served by GitHub
Pages from the `main` branch).

It's a static web app — no build step. To run it locally, serve this folder
with any web server:

```sh
python3 -m http.server 8000
# open http://localhost:8000
```

Or host it on GitHub Pages / Netlify / etc. Once hosted over HTTPS you can
"Add to Home Screen" on a phone and it opens like a normal app, and works
offline.

## Limitations

- Data lives in the browser's storage on that one device. Clearing site data
  wipes it — use **Export backup** if the totals matter to you.
- Uploaded ringtones aren't included in backups (they can be large). After
  importing on another device, timers that used one fall back to Beeps until
  you upload it there.
- **Background tabs:** the countdown, tab title and finish check run from a
  small background worker, and alarm sounds are booked ahead on the audio
  clock, so they stay on time when you switch to another tab or window.
  **Background mode** (on by default, toggle at the bottom of the page) also
  plays a tone too quiet to hear while a timer runs, because browsers — Chrome's
  Energy Saver especially — leave tabs that are playing sound alone. Chrome may
  show a speaker icon on the tab while it's on. Keep the tab open (it can be in
  the background) and allow notifications to also get a pop-up. The version
  number at the bottom of the page shows which copy you have.
- **Fully closed app or a phone that's asleep:** the time is still counted
  correctly, but no web page can make sound then — iPhones and Android pause
  web pages when the screen locks or you switch apps. You'll hear the alarm
  when you come back. Keep the app on screen (or the computer awake) if you
  need to hear it.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Layout and the edit dialogs |
| `styles.css` | Styles (light and dark themes) |
| `app.js` | Timer engine, storage, rendering |
| `sw.js`, `manifest.webmanifest`, `icon.svg` | Offline support and home-screen install |
