# EyeLink GSH

Referral app for Groote Schuur Hospital Ophthalmology. A mobile web app, with a Google Sheet as the database.

| Piece | Where it runs | Cost |
|---|---|---|
| Web app (`index.html`, `app.js`, `style.css`, `sw.js`) | GitHub Pages | free |
| Server (`backend/Code.js`, `backend/shared.js`) | Google Apps Script, attached to the Sheet | free |
| Data: one referral = one row, photo thumbnails in cells | Google Sheet in the owner's Drive | free |
| Photos / OCTs / videos / PDFs | Private Drive folder "EyeLink GSH Files (private)" | free (15 GB) |
| Push notifications (optional) | Firebase Cloud Messaging | free |

**Patient data never goes to GitHub.** GitHub only holds code. Everything about patients stays in your Google Drive.

## Sheet tabs

`Referrals` (one row per referral), `Messages`, `Users`, `Log` (on-call changes, force-offline reasons, non-participant views), `Roster`, `Settings`, plus internal `Reads`, `Drafts`, `Sessions`.
Build stats in **new tabs** that reference `Referrals`. Don't insert, reorder or rename columns in the app's tabs. To get Excel: File > Download > .xlsx.

- **Roster**: one row per day: `date` (yyyy-mm-dd) and the doctor's login `email`. They go on call automatically on weekday mornings if nobody is on call yet.
- **Drainage** comes live from CapeRefer (`cgermzi.github.io/drainage-referral`): suburb suggestions as you type, the referral path is shown and saved in the `facility` column, and there's a warning if the area doesn't drain to Groote Schuur. Fix drainage in CapeRefer and EyeLink picks it up.
- **Settings**: `offline_message`, `auto_reply`, `app_url` (your GitHub Pages URL ending in `/`), `extra_holidays` (comma-separated yyyy-mm-dd).

## One-time setup (about 20 min)

1. **Sheet + server**
   1. In Google Drive create a Google Sheet called `EyeLink GSH Data`.
   2. Extensions > Apps Script. In ⚙ Project Settings, tick *Show "appsscript.json"*, then under **Script Properties** add `OWNER_EMAIL` = the email you'll log in with.
   3. In the editor: replace `Code.gs` with `backend/Code.js`, add a script file `shared` with `backend/shared.js`, and replace `appsscript.json` with `backend/appsscript.json`.
   4. Pick `setup` in the function dropdown, then **Run**. Approve the permissions (Google says "unverified app" because it's your own script: Advanced > Go to project).
   5. Deploy > New deployment > type **Web app**. Execute as: **Me**. Who has access: **Anyone**. Deploy, then copy the URL (ends in `/exec`).
2. **Web app**
   1. Put that URL in `config.js` as `API_URL`.
   2. Push this folder to a **public** GitHub repo, then Settings > Pages > Deploy from branch `main`, folder `/ (root)`.
   3. Put the Pages URL (e.g. `https://you.github.io/eyelink-gsh/`) in the Sheet's `Settings` tab as `app_url`.
3. Open the app and **sign up with the OWNER_EMAIL**. That account becomes a consultant straight away. Every other staff account needs a consultant's approval.

### Updating the server later
Paste the new code, then Deploy > Manage deployments > ✏ > Version: **New version** > Deploy. The URL stays the same.

### Push notifications (optional, recommended for on-call)
1. Create a project at console.firebase.google.com (free Spark plan) and add a **Web app**. Copy its config object into `config.js` as `FIREBASE`.
2. Project settings > Cloud Messaging > Web Push certificates > Generate. Put the key in `config.js` as `VAPID_KEY`.
3. Project settings > Service accounts > Generate new private key. Paste the whole JSON into Script Property `FCM_SERVICE_ACCOUNT`.
4. Each user taps **Me > Turn on notifications**. On iPhone, the app must first be added to the Home Screen (iOS 16.4+).

## Rules the app enforces

- On call: one person at a time, at any hour. You stay on call until you go off call or hand over; nothing turns you off automatically. While nobody is on call, referrers cannot send referrals. The person on call or a consultant can force referrals offline with a reason, and it's logged.
- Offline: referrers can't start a referral. A draft started while online can still be sent for 24 h.
- A RED referral with no reply after 15 min moves to the top, flashes, and re-alerts the on-call doctor every 15 min.
- MO/registrar: see and search everything, but only message or act on referrals they're involved in. Viewing someone else's referral posts a "viewed by" note in that chat (staff only).
- Consultant: reads any chat silently, can send a marked *intervention*, and approves accounts.
- Tech / clerk: view and search only.
- Outcomes: **Accepted** (appointment date + clinic) or **Management advised**.

## Tests

```bash
node test/logic.test.js
```
```bash
node test/e2e.test.js
```
`test/mock.html?as=reg|owner|optom` (served from a local web server) runs the real app and real backend on fake in-memory Google services, for clicking through without deploying.
