# `demo-data` — the demo branch

**This branch is never merged into `main`.** It is `main` plus dummy data for every screen,
for running a demo server. Changes flow one way only: `main` → `demo-data`.

The file you are reading is the marker. Everything that keeps this branch out of `main` keys
off it, so do not rename or delete it.

## What is on this branch and not on main

| File | What it does |
|---|---|
| `prisma/demo-more.ts` (`pnpm db:demo:more`) | Inbound sea and air bookings, outbound air bookings, two inquiries shared with the demo agent (written straight to the database, like `prisma/demo-data.ts`) |
| `scripts/demo-full.mjs` (`pnpm demo:full`) | Every other screen, through the running API: settings, vendors, agents, roles and logins, rates, tariffs, follow-ups, departures and arrivals, pre-alert, VGM, EGM, IGM, DO, issued BL, copy documents, banks, seven months of vouchers, debit and credit invoices, receipts, supplier payments, TA/DA, freight certificates |
| `deploy/demo-setup.sh` | Builds and loads the whole demo on a server in one command — `docs/DEPLOY_VPS.md` §16 |
| `.githooks/`, `scripts/install-demo-guard.sh` (`pnpm demo:guard`) | Git hooks that stop `demo-data` being merged, committed or pushed into `main` |
| `.github/workflows/demo-branch-guard.yml` | Fails any pull request into `main` that carries this branch |
| `docs/DEPLOY_VPS.md` §16 | How to run a demo server from this branch |

`prisma/demo-data.ts` and `scripts/demo-documentation.mjs` are on `main` already; this branch
runs them first.

## Load it on your own machine

On an empty workspace (a fresh `pnpm db:seed` with `SEED_DEV_TENANT=true`):

```bash
pnpm dev                 # in another terminal — parts 3 and 4 need the API
pnpm demo:all            # db:demo → db:demo:more → demo:docs → demo:full
```

`demo:full` skips what is already there, so it can be run again after a step fails. The parts
before it rebuild from scratch, so once `demo:full` has run, start over by recreating the
database (`pnpm db:reset`, then `pnpm db:seed`) rather than running `pnpm db:demo` again.

Every login it makes signs in with `ChangeMe!2026` (the portal customer: `PortalTest!2026`).

## Keeping it up to date with main

```bash
git checkout demo-data
git merge main           # never the other way round
git push origin demo-data
```

Only `package.json` and `docs/DEPLOY_VPS.md` are changed on both sides, so a conflict, if any,
is in one of those two and is a matter of keeping both sets of lines.

## The guard

Run once in every clone (it copies the hooks into `.git/hooks`, so they work while `main` is
checked out, which is when a mistaken merge would happen):

```bash
pnpm demo:guard
```

Then, on any branch that is not `demo-data`:

- `git merge demo-data` is stopped (a merge commit) or undone straight after (a fast-forward);
- `git merge --squash demo-data` cannot be committed;
- `git push` refuses to send anything carrying this branch to `main` or any other non-`demo…`
  branch.

On GitHub, a pull request from `demo-data` into `main` fails the *Never merge demo-data into
main* check. Make that check required on `main` to grey out the merge button as well
(`docs/DEPLOY_VPS.md` §16.6).
