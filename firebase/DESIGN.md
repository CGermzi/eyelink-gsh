# EyeLink on Firebase — design

Project `eyelink-gsh`, everything in **us-central1** (owner chose cheapest). Web app stays on GitHub Pages.

## Who does what
- **Phones read Firestore directly (live listeners)**: lists, chats, ticks, on-call status. No polling.
- **Cloud Function `api` (callable, us-central1)** does every change that needs rules beyond "my own doc":
  submit/accept/advise/messages/people/on call/approvals/profile/push/stats/search.
- **Phones write directly only**: their own `reads/{uid}` doc, `readBy.{uid}` / `deliveredBy.{uid}` on a referral, their own `drafts/{uid}`.
- **Firebase Auth** (email + password). Sign-up/verify/reset emails come from Firebase. Cell-number login goes through
  the function (`phoneLogin`, custom token) so emails are never revealed.
- **Custom claims** on each user: `role`, `active`, `admin` (consultants + OWNER_EMAIL) → rules need no extra reads.
- **Apps Script stays as a bridge only** (secret `BRIDGE_SECRET`): the function reads Settings / Roster / Invites from the
  Sheet, sends support/approval emails through it, and writes the nightly export there.

## Data (times are ms numbers)
- `users/{uid}`: email, name, surname, callMe, displayName, role, status, phone, institution, profession, hpcsa, degree,
  about, photo (storage path), approvedBy, created, staff (bool)
- `tokens/{uid}`: { list: [fcm tokens] } — server only
- `referrals/{id}`: all referral fields as before + `participants: [uid]`, `names: {uid: displayName}`,
  `readBy: {uid: ms}`, `deliveredBy: {uid: ms}`, `files: [{path,name,mime,eye?}|{kit,…}]`
- `referrals/{id}/messages/{mid}`: ts, senderId, sender, kind (msg|intervention|system|member|staff), text, files,
  replyTo, mentions [uid], `vis` ('all' | 'staff')
- `reads/{uid}`: { [refId]: { r: readAt, a: archivedAt } } — one doc per user
- `drafts/{uid}`: { data, startedAt, updated }
- `config/status`: { online, forced, oncall {id,name,phone}, message } — live in every app
- `config/settings`, `config/roster`, `config/invites`: copied from the Sheet by `tick` (every 5 min)
- `files/{fileId}`: { by, viewers: [uid] } — who may download an attachment (storage rules read it)
- `log/{auto}`: ts, action, byId, by, target, reason
- `once/{uid_rid}`: retry de-duplication for saving actions

## Storage
- `up/{uid}/{fileId}`: uploads (photos/videos/PDF ≤ 25 MB). Read: staff, the uploader, or anyone in `files/{fileId}.viewers`.
- `photos/{uid}`: profile photos, readable by any signed-in user.

## Scheduled
- `tick` every 5 min: refresh config from the Sheet, roster on-call, RED escalation.
- `nightly` 02:00 SAST: export referrals/messages/users/log to the Sheet (Export tabs) via the bridge.

## Secrets (functions/.env, never in git)
OWNER_EMAIL, BRIDGE_URL, BRIDGE_SECRET
