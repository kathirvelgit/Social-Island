# Social Island - Phase 1

Anonymous random text chat for adults (18+). Gender choice is free.

What is inside:

- Account with username + password (no email). A recovery code is shown once at sign-up.
- 18+ gate: date of birth is checked at sign-up (not stored) plus an "I am 18+" box.
- Random 1-to-1 chat. You choose who to meet (Anyone / Women / Men) and a language.
- Text chat with emoji, typing indicator, Skip, Leave, online count.
- Report (5 reasons) and Block. 3 different people reporting one user = automatic 24 hour ban.
- Link blocking, word masking, repeat and speed limits.
- Admin page to review reports and ban or unban people.
- Terms, Privacy, Guidelines and Contact pages.

## 1. Run it on your laptop

Open the folder in VS Code, open the terminal (Terminal > New Terminal) and run:

```
node -v
```

Use Node 22.13 or newer if you can. (Older Node 20 also works, it just installs one extra package.)

```
npm install
copy .env.example .env        (Windows)
cp .env.example .env          (Mac / Linux)
npm start
```

Open http://localhost:3000

To test chatting, open the site in a normal window and in a private / incognito window, create two accounts (one Male, one Female), press Start chatting in both.

Edit `.env` first:

| Setting | What to do |
| --- | --- |
| `ADMIN_PASSWORD` | Set a long password. Then go to `/admin` (user name `admin`). Empty = admin page is off. |
| `CONTACT_EMAIL` | Your real support email. It shows on the legal pages. |
| `SESSION_SECRET` | Leave empty. One is created and saved in `data/.secret`. |

Run the tests any time with `npm test`.

## 2. Put it online

Socket.IO needs a server that stays running, so Vercel / Netlify will not work. Use Railway or Render.

1. Upload this folder to GitHub. (`.gitignore` already keeps `.env` and `data/` out.)
2. Create a new project on Railway (or Render) from that GitHub repo.
3. Add these variables: `NODE_ENV=production`, `ADMIN_PASSWORD=...`, `CONTACT_EMAIL=...`, `TRUST_PROXY=1`.
   (Use `TRUST_PROXY=2` if you also put Cloudflare in front.)
4. Start command: `npm start`.
5. **Keep the database.** The accounts live in a file (`data/social-island.db`). On Render's free plan the disk is wiped at every deploy and every sleep, so all accounts would disappear. On Railway add a Volume, mount it at `/app/data`. Before real users arrive, use a host with a persistent disk (or move to Supabase later).
6. Add your domain, turn on https. Cookies are marked Secure when `NODE_ENV=production`.

Only run **one** server copy. Matching waits in memory, so two copies would not see each other's users.

## 3. Things you can change

| Want to change | File |
| --- | --- |
| Words that get masked | `server/moderation.js` (`MASKED_WORDS`, add Tamil / Hindi / Tanglish words too) |
| Reports needed for auto ban, ban length | `server/config.js` (`reportsToBan`, `autoBanHours`) |
| Languages, report reasons | `server/validators.js` |
| Colours and fonts | top of `public/css/app.css` |
| Legal text | `public/terms.html`, `privacy.html`, `guidelines.html`, `contact.html` |

## 4. Before real users

- Have a lawyer read the Terms, Privacy Policy and the grievance officer section. They are a sensible starting draft, not legal advice. Add the grievance officer's name on `public/contact.html`.
- Gender and language are what each person says about themselves. Nothing verifies them.
- Chat messages are not saved, so a report has the reason and details but no chat copy.
- Check the admin page every day in the first weeks.
- Do not add photo, voice or video until you add real age verification.

## Folder map

```
server/    index.js (start), app.js (web + admin), chat.js (live chat), auth.js,
           db.js, matcher.js, moderation.js, validators.js, config.js
public/    index.html, css/, js/, legal pages, admin.html
tests/     52 automatic tests
data/      created on first run (database + secret). Never share or commit it.
```
