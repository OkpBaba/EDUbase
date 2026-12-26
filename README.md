# EDUBASE

School payments, receipts, store issuance, records and reports.

## Run it
```
cd school-webhook-receiver
cp .env.example .env      # fill in the values
npm install
npm run migrate           # creates or updates the database; safe to repeat
npm start                 # http://localhost:3000
npm test
```

## Deploying an update (Render)
Run `npm run migrate` **before** the new code starts: set it as the pre-deploy command, or use
`npm run migrate && npm start` as the start command. Back up the database first.

Set `ADMIN_API_KEY`, `DATABASE_URL` and `NODE_ENV=production`.

## Schools and sign-in
Everyone starts at the sign-in page (`/`) and is sent to the right place:
- **Developers:** the **Admin key** tab with `ADMIN_API_KEY` opens `/platform`, where you add schools, issue
  school admin keys and set webhook secrets. In production the first school needs a key: choose "New admin key".
- **School owner:** the **Admin key** tab with the school's admin key, or their own staff login, opens `/dashboard`.
- **Staff:** the **Staff** tab with staff code and password (set on the Staff tab by an owner or admin) opens
  `/dashboard` showing only what their role needs.
### Creating schools and staff logins (developer only)
Only the developer key can add a school. On `/platform`:
1. **Add a school** with the owner's name and a password you choose (at least 8 characters, typed twice).
   The school's admin key is shown once. Write it down or give it to the owner.
2. Press **Open** on a school's row. That page has the school's address, admin key and webhook secret, the
   **Add staff** form (you choose each person's password), and a **Set a password** form for changing one.
   Replacing a password signs that person out.
School owners and admins can also add staff and reset passwords from their own **Staff** tab.
Passwords are stored scrambled and cannot be looked up later, so write down the ones you choose. Staff codes ignore capital letters.
Each school has its own sign-in link, `/school/<slug>` (for example `/school/riverside`). The developer area shows it
when a school is created and on the school's page. Its owner and staff sign in there. Once you have your own domain,
set `TENANT_BASE_DOMAIN` (with a wildcard DNS record pointing at Render) and `SCHOOL_LINK_STYLE=subdomain`, and the
links change to `https://<slug>.<your domain>`. The `/school/<slug>` links keep working either way.

### Each school's sign-in page
Every school's sign-in page is at its own address and shows its own title, tagline, logo, main and background
colours, and footer note. Owners and admins change these on the **Sign-in page** tab. Only these display settings are
public; keys and secrets never are. Logos must be full `https://` addresses. Developers see each school's address as a
link on `/platform`.

Sessions last 12 hours and end on sign out. A new school admin key signs out anyone using the old one.

| Role | Can use |
|---|---|
| owner, admin | Everything (only an owner can manage owners) |
| bursar | Payments, receipts, students, ledger, reports |
| storekeeper | Payments (view), store issuance |
| teacher | Assessments, scores, question bank |

## Webhooks
Each school points its provider at `https://<school address>/webhooks/moniepoint`.

## Care
Payments, ledger lines and store issuances are permanent. `npm run verify` writes test payments, and
only does so when the database is local.
