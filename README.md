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
The root sign-in page (`/`) is for the developer only. Use the **Developer key** there to open `/platform`, add schools,
set any staff password or login code, and set webhook secrets.

Each school has its own sign-in link (`/school/<slug>`). Owners and staff sign in there with their staff code and
password; signing in opens that school's `/dashboard`. The public school homepage is `/school/<slug>/home` and
links back to that school's sign-in page.
### Creating schools and staff logins (developer only)
Only the developer key can add a school. On `/platform`:
1. **Add a school** with the owner's name and a password you choose (at least 8 characters, typed twice).
2. Press **Open** on a school's row. That page has the school's address and webhook secret, the
   **Add staff** form (you choose each person's password), and a **Set a password** form for changing one.
   Replacing a password signs that person out.
School owners and admins can also add staff and reset passwords from their own **Staff** tab.
Passwords are stored scrambled and cannot be looked up later, so write down the ones you choose. Staff codes ignore capital letters.
Classes are school-defined: owners and admins can add them from **Menu > School > Classes**, then select one or more classes when adding a teacher. Subject-specific assignments can be added afterward.
Owners and admins can add stock items from **Menu > Finance > Inventory items**, set opening quantities and prices, and record later restocks. When recording a student's payment allocation, select a catalog item to link it to the student's profile; the catalog price is used. Available stock decreases only when the item is handed over, and both the purchase and handover appear in the student's linked records.
Each school has its own sign-in link, `/school/<slug>` (for example `/school/riverside`). The developer area shows the
sign-in link when a school is created and both its sign-in and public homepage links on the school's page. Once you have your own domain,
set `TENANT_BASE_DOMAIN` (with a wildcard DNS record pointing at Render) and `SCHOOL_LINK_STYLE=subdomain`, and the
links change to `https://<slug>.<your domain>`. The `/school/<slug>` links keep working either way.

### School pages and branding
Choose a section from the dashboard's **Menu**. Related sections are grouped, and each menu item has a short description.
Only the selected section is shown; choose **Back to menu** when you are done. Owners and admins can customize the school's
sign-in page, public homepage, and signed-in portal from **Menu > Administration > School pages & branding**. Each page
supports a title, tagline, logo, main/background/text colours, a built-in font choice, and footer note. The public homepage
also has a welcome message. Logos must use a full `https://` address. Only display settings are public; keys and secrets are
never included in page responses.

Teachers use the **Teacher dashboard** menu to choose an academic term, see their assigned classes, enter scores, review
student results and comments, and record psychomotor and other evaluations. Scores receive an automatic grade and suggested
comment using the WAEC scale by default; owners and admins can configure custom grade bands and comments, and teachers can
review or override the grade and comment. Only owners and admins can view, export, or print school-wide reports.

Sessions last 12 hours and end on sign out. Changing a password or login code signs that person out.

| Role | Can use |
|---|---|
| owner, admin | Everything (only an owner can manage owners) |
| bursar | Payments, receipts, students, ledger |
| storekeeper | Payments (view), store issuance |
| teacher | Assigned-class scores and evaluations; assigned students' academic results |

## Webhooks
Each school points its provider at `https://<school address>/webhooks/moniepoint`.

## Care
Payments, ledger lines and store issuances are permanent. `npm run verify` writes test payments, and
only does so when the database is local.

## Disposable PostgreSQL integration tests
Set `TEST_DATABASE_URL` to an empty disposable PostgreSQL database, then run:

```powershell
cd school-webhook-receiver
$env:TEST_DATABASE_URL="postgres://..."
npm run test:db
```

The database is expected to be disposable: the integration suite runs migrations and creates isolated test schools. Do not point this command at production.
