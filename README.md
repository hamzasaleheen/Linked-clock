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
- A web page can't ring an alarm while it's fully closed. The time is still
  counted correctly; you just won't hear the alarm until you reopen the app.
  With the app open (or in a background tab, with notifications allowed) you
  get a sound, vibration and a notification.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Layout and the edit dialogs |
| `styles.css` | Styles (light and dark themes) |
| `app.js` | Timer engine, storage, rendering |
| `sw.js`, `manifest.webmanifest`, `icon.svg` | Offline support and home-screen install |
