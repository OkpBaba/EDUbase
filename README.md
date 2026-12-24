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
- `/platform`: with `ADMIN_API_KEY`, add schools, issue school admin keys and set webhook secrets.
  In production the first school needs a key: choose "New admin key" for it.
- `/`: the school dashboard. The owner uses the school admin key; staff use staff code and password
  (set on the Staff tab).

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
