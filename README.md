# Talent Vault

Candidate registration and profile portal. Requires Node.js 22.5 or newer.

## Run locally

1. Copy `.env.example` to `.env`.
2. Set `ADMIN_EMAIL` and replace `ADMIN_PASSWORD` with a unique password of at least 16 characters.
3. Run `npm install`, then `npm start`.
4. Open `http://localhost:3000`.

When a candidate saves a profile, Talent Vault emails `ADMIN_NOTIFICATION_EMAIL`. Set up 2-Step Verification on the sending Google account, create an App Password in its Google Account security settings, and put that password in `SMTP_PASS` in `.env`. Keep it private; do not paste it into chat or commit it. Restart the server after changing `.env`. The email only says that a profile is ready for review; candidate details and CVs are never sent by email.

On first startup, the configured admin account is created or promoted. Use it to log in and review candidate references at the separate `/admin` page. Candidate accounts are created from the landing page; after login, candidates manage their profiles on the separate `/candidate` page.

Local email confirmation links use `APP_BASE_URL` or default to `http://localhost:3000`; they only work on the computer running the local server. Hosted Netlify confirmation links use `APP_BASE_URL=https://talentvault0.netlify.app`.

The login form's **Forgot your password?** link sends a one-time reset link to the account email. Reset links expire after 30 minutes and can only be used once; changing a password signs that account out of existing sessions. Password resets require working SMTP settings. To reset the admin password without email, set a new `ADMIN_PASSWORD` and add `RESET_ADMIN_PASSWORD=1` to `.env`, start the service once, then remove `RESET_ADMIN_PASSWORD` and restart.

Administrators can review candidate name, email, phone, professional title, experience, languages, qualification, nationality, passport answers, cruise-ship experience, criminal-record and visa-denial answers, profile photo, CV, and contactable references in the admin portal. A pending check is shown for each reference. Confirm each only after contacting it; the candidate's verified badge appears after both references are confirmed.

New candidate accounts must confirm their email address before logging in. Confirmation links expire after 24 hours; candidates can request a replacement from the sign-in form.

Candidate profiles use curated cruise-ship job titles, experience bands, qualifications, and nationality options. Candidates enter the languages they speak as a list, one per line. Candidates must upload a clear profile photo in work uniform and provide contactable references; any valid email address, including Gmail, or a phone number is accepted. Candidates also provide passport-validity, cruise-ship-experience, criminal-record, and prior visa-denial answers. The title appears beneath the candidate's photo in their profile and employer results. Candidates can permanently delete their account and associated profile data and files from the candidate portal.

After both references are confirmed, an administrator can unlock a one-time mock interview from the admin portal. Talent Vault emails the candidate a link to sign in and open the private `/interview` page; if email delivery fails, the admin portal reports the issue and offers a resend action. The candidate portal profile does not display interview controls or status. On the separate interview page, the candidate must consent to recording and employer access, then answer three profession-related questions in one continuous video, with up to one minute per answer. The recording is saved automatically after the third question and is viewable by approved employers alongside the verified candidate's profile. Videos are private, limited to 30 MB, and deleted with the candidate account. A completed interview cannot be replaced.

Employers request individual accounts with their work email and organization. A request email is sent to `ADMIN_NOTIFICATION_EMAIL`; the administrator approves or revokes each employer account from the admin portal. Approved employers sign in to the separate `/employer` page. Candidates appear there once both references have been verified by an administrator; the directory refreshes automatically while open. Employers can search by candidate name or profession, then view a candidate's profile, enlarge their photo, open their CV, and see contact details; passport answers, criminal-record answers, visa-denial answers, and reference details remain admin-only. Employer accounts and sessions are individual, and the application does not store or expose a shared employer activity/history feed.

Candidate accounts, employer accounts, sessions, and profiles are stored in `data/talent-vault.sqlite`. CVs and required JPG, PNG, or WEBP work-uniform profile photos (up to 5 MB) are stored outside the public web root in `private_uploads/`. Files are available to their candidate and administrators; approved employers can access a CV or photo only for a fully verified candidate. Set `TALENT_VAULT_DATA_DIR` and `TALENT_VAULT_UPLOAD_DIR` to persistent private volumes when deploying. Back up these directories securely.

Before deploying publicly, configure HTTPS at the hosting layer and set `NODE_ENV=production` so session cookies are marked secure. Keep `.env`, the database, and uploaded CVs private; never commit them.

## Deploy the free Netlify backend

The public site uses Netlify Functions and Supabase rather than the local Express server. A static-only Netlify upload does not include this backend; deploy the project from a Git repository so Netlify can build `netlify/functions/api.mjs` and apply `netlify.toml`.

1. Create a Supabase project on its Free plan. In the Supabase SQL Editor, run the complete `supabase/schema.sql` file. This creates the private database tables, rate-limit RPCs, and private upload bucket. If the project already has an earlier Talent Vault schema, run the updated file again to add the mock-interview fields and video-upload support. Keep the Supabase secret/service-role key private.
2. Connect this project repository to the existing Netlify site. Netlify reads `netlify.toml`; its build installs npm dependencies and deploys the Functions and page routes.
3. In Netlify site environment variables, set `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SECRET_KEY`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NOTIFICATION_EMAIL`, `SMTP_USER`, `SMTP_PASS`, `APP_BASE_URL=https://talentvault0.netlify.app`, `NODE_ENV=production`, `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, and `SMTP_SECURE=true`. Use Netlify's secure variable editor; do not commit these values or send them in chat. Set `ADMIN_PASSWORD` to a unique password of at least 16 characters.
4. Trigger a production deploy. Verify `https://talentvault0.netlify.app/api/session` returns JSON. Candidates can then open `https://talentvault0.netlify.app` from their phones, confirm email through the emailed link, and log in; after login they are sent to `/candidate`.

Supabase Free currently includes limited database and file storage and may pause projects after inactivity. Keep a separate secure backup of candidate data and files. If the Supabase project is paused, resume it in its dashboard. Check current provider quotas before inviting candidates.

The landing-page hero image is `public/image.jpg`; keep it in `public/` so it is served by both Express and Netlify. The Express/SQLite setup remains available for local development at `http://localhost:3000`. Local candidate data is separate from the Netlify/Supabase deployment.

Always open the local site through the running server at `http://localhost:3000`, not by opening `index.html` directly or using an old test-server port.
