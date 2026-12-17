# E2E Release Tests (Playwright)

Automates the browser-testable part of release verification. Each test has a
stable ID (`AUTH-01`, `WF-04`, ...) grouped by feature area; the release test
sheets reference these IDs, so a green run checks off the matching rows and a
release tester only hand-verifies what the coverage maps list as manual.

- [Quick start](#quick-start)
- [Test environment](#test-environment)
- [Credentials and test accounts](#credentials-and-test-accounts)
- [Running the tests](#running-the-tests)
- [Web UI load lane](#web-ui-load-lane)
- [How the suite works](#how-the-suite-works)
- [Test groups](#test-groups)
- [Coverage maps](#coverage-maps)
- [Troubleshooting](#troubleshooting)

## Quick start

```bash
cd frontend
yarn install
npx playwright install chromium

# point the app at the backend — without REACT_APP_SERVER_* it derives the
# API host from window.location and calls itself, so the first request
# (GET /is_standalone) never answers. Both files are gitignored.
cp .env.example .env

# credentials (see below)
cat > e2e/.env <<'EOF'
TEST_USER_EMAIL=<free-plan test account email>
TEST_USER_PASSWORD=<password>
TEST_PREMIUM_EMAIL=<premium test account email>   # optional
TEST_PREMIUM_PASSWORD=<password>                  # optional
BASE_URL=http://localhost:3003
EOF

yarn test:e2e
```

## Tests that disturb the environment

Some invariants can only be observed by disturbing the thing under test: a
restart, a scale-to-zero, a stopped task, a full disk. Those tests cannot share
a run with anything else, because what they disturb is exactly what every other
spec depends on - and on the shared dev environment, what a colleague depends on
too.

Two mechanisms, and they compose:

**The `@disruptive` tag**, for anything that degrades the environment while it
runs. Filtered out of every run unless `RUN_DISRUPTIVE=1`, the same way `@slow`
is filtered on cost. Tag the test where it naturally lives rather than moving it
into a file of its own - the outage rows belong beside the public specs, the
stop-task rows beside the premium lane - and one variable governs the whole
family wherever it sits.

A tag alone only asks nicely, so `disruptiveSkipReason()` also asks the
environment: it reads `free_user_assignments` and `premium_user_assignments` for
any session active in the last 30 minutes belonging to an account that is not
one of ours, and skips naming those addresses if it finds one. Refusing to
disrupt is also the answer when the database cannot be reached at all, since not
knowing who is on is not the same as nobody being on.

**A file of its own**, for the narrower case where the disturbance breaks the
test runner's own fixtures rather than the environment's users - `20-boot`
restarts the backend container, which every other local spec is mid-conversation
with. Those keep their own variable (`RUN_RESTART=1`).

**PREM-06 needs the premium pool pre-staged**, and skips with its reason when it
is not. It wants two premium users holding two *distinct dedicated* instances,
and the cascade only grants that when both instances are running, carry a
premium ECS task, and have **no row at all** in `premium_user_assignments` - a
leftover standby row makes `try_reserve_instance` answer `already
reserved/assigned`, the second user falls through to the shared tier, and the
outcome half of rows 6221 / 6222 goes unverified. The dev pool parks itself at
one stopped standby after every lane, so staging is: delete the standby rows,
`aws lambda invoke --function-name development-premium-manager --payload
'{"action":"create_standby"}'`, wait for the new instance to actually reach
`stopped` (the Lambda returns its id and stops it a moment later, undoing a
start issued in between), start both instances, delete the standby rows again,
then `aws ecs update-service --service development-premium-optinist-cloud-service
--desired-count 2` and wait for a task on each.

The three lanes that predate the tag keep their own variables, because the sheets
cite them by marker in dozens of rows and re-citing those buys nothing:
`15-premium-aws` (`RUN_PREMIUM_AWS=1`, the `@prem` marker), `16-storage-aws`
(`RUN_S3_AWS=1`, the `S3-xx` markers) and `19-checkout-probe`
(`RUN_CHECKOUT_PROBE=1`). New disruptive work should use the tag.
`RUN_PREMIUM_AWS` is the one variable shared across lanes: it also switches on
`16-storage-aws`'s `S3-21..23`. `S3-22` and `S3-23` spend premium capacity
exactly as `15-premium-aws` does; `S3-21` is API-only and assigns nothing, and
rides the same flag only so that "may this run touch the premium account at
all?" stays one decision rather than two. Those rows carry their own IDs rather
than doubling up on `S3-01..03`: a run that forgot the variable skips them, and
a shared ID would let the free variant's pass tick the premium row off the
sheet. The 20s block is the premium block, paired with the free row on the last
digit (`S3-01` <-> `S3-21`), which leaves the 10s open for further free rows. A
sign-off run should also set `E2E_FAIL_ON_SKIP=1`, which turns that skip into a
failed run instead of a silent gap.

Whichever mechanism, three rules hold:

1. **Restore what you disturbed, or disturb only your own data.** A restart
   comes back; a per-user S3 object is the test account's own. Assert the
   restore rather than doing it best-effort - a spec that leaves the free tier
   scaled to zero has done more damage than a red test ever would.
2. **`--retries 0`.** A pass-on-retry hides real flakiness in something that
   mutated state; the second attempt no longer starts from the same place.
3. **Never in a default or scheduled lane.** `yarn test:e2e` must not restart a
   container or scale a service, however long anyone is prepared to wait.

**Open: `23-subscription-lifecycle` does not yet satisfy rule 3.** It writes plan
and expiry to the shared development RDS through `runSqlWriteOnDev` and carries
no opt-in flag or `@disruptive` tag, so an unfiltered `yarn test:e2e` against a
deployed `BASE_URL` will rewrite its account's subscription without being asked.
Before this change `runSqlWriteOnDev` had exactly one caller, `15-premium-aws`,
gated behind both `RUN_PREMIUM_AWS=1` and `RUN_SLOW=1`; this spec is the only
deployed-write caller in the default lane. What keeps it from being rule 1's
problem is that every write lands on one dedicated account that nothing else
uses, and the `afterAll` restores it to the free-plan shape registration
leaves - so the fabricated premium row exists only while the run does. What it
still needs is a gate, so the choice to write to a shared environment is made
deliberately rather than by default.

Sheet rows whose Action asks for a disruption that nothing covers yet stay
`MANUAL` with the reason in Notes rather than being quietly dropped. The
free-tier outage rows (system sheet 08) are now OUT-01..03, and the public EC2
termination row (827) is ASG-01 awaiting its first run. Still outstanding: the
premium disruption rows (sheet 06-2: `ecs stop-task` on a user's own premium
task, the `reconcile_instance` invoke, stop / terminate of a premium instance).
The ENOSPC row (2030) was adjudicated instead: real disk-full injection on the
shared ECS task risks every co-tenant workload, and the whole observable retry
contract is unit-asserted. Row 824's notification half is not outstanding but
unassertable here: no `development-` alarm carries an SNS action
(`critical_alerts_actions` is empty off production), so there is no notification
path to exercise, and HEALTH-27 asserts the alarm's own evaluation instead.

## What may run against production

The AWS and Stripe reads run on production read-only: `17-aws-health`
and `18-stripe-audit`, under `HEALTH_ENV=subscr`. `runSql` sends every statement
off the local stack through `assertReadOnly`, which strips comments, refuses
multi-statement SQL and requires a leading `select` or `show`, and the Stripe
helper is GET-only and refuses a live key.

Every lane that writes refuses to start anywhere but development, except the
`live` tests of specs 15 and 16:

- **`12-admin` and `13-account`** hold administrative privileges - they promote a
  role with a direct `UPDATE`, delete an account and proxy-sign-in as another
  user. `localStackSkipReason()` skips them on any BASE_URL that is not
  localhost, so they cannot reach a deployed environment at all, production
  included. The one deletion destroys an account the run registered for the
  purpose.
- **`19-checkout-probe`** asserts its BASE_URL contains `development-optinist`
  before touching anything, so a mispointed invocation fails on its first line
  rather than mutating the environment it was pointed at. The one exception is
  CHECKOUT-02 with `RUN_CHECKOUT_PROBE_PROD=1`: it may run on production, where
  it creates a live-mode Checkout Session (no charge, expires in 24 h) and
  never enters a card.
- **`15-premium-aws` and `16-storage-aws`** give every test a scope. A
  `{ devOnly: "<why>" }` test skips off development. A `{ live: "<what it
  changes>" }` test runs on any deployed target once its flag is set. It changes
  only the test accounts' own data and premium assignments, but those
  assignments take capacity from the same pool as real users, and an assign can
  start an instance or scale ECS. The live tests are
  PREM-04, 07, 08, 11, S3-01..03 and S3-21..23. Every AWS write, SQL write and
  shared-instance change is `devOnly`.
- **`22-disruptive`** additionally refuses when another account has been active
  in the last 30 minutes, and refuses when it cannot tell.
- **`24-load`** loads rather than writes, and refuses any BASE_URL that is not
  development's ALB origin on `:8080`, any `HEALTH_ENV` but development, and
  any account not on the free plan; see [Web UI load lane](#web-ui-load-lane).
- **`runSqlWriteOnDev`** makes the same assertion for the one sanctioned SQL
  write path.

## Running a production release round

`E2E_TARGET=<name>` reads `e2e/.env.<name>` in place of `e2e/.env`, so a target is
chosen whole: origin, API, RDS selectors, Stripe selector and accounts together.
Half a swap points the browser at one environment and the API or the account at
another, which reads as a login failure rather than as a mistake. Both files are
gitignored; `e2e/.env.prod.example` is the committed template.

A target inverts the usual precedence: its values win over the shell, so a
one-off `TEST_USER_EMAIL=...` on the command line is overridden rather than
honoured, and the run prints which keys that happened to. A missing target file,
a target name that is not `[A-Za-z0-9_-]+`, or a file lacking `BASE_URL`,
`API_URL`, `HEALTH_ENV` or the `TEST_USER_*` pair all fail at start-up rather
than falling back to development.

```bash
cd frontend
E2E_TARGET=prod npx playwright test e2e/17-aws-health.spec.ts
E2E_TARGET=prod RUN_SLOW=1 npx playwright test e2e/15-premium-aws.spec.ts -g "PREM-09 "
E2E_TARGET=prod RUN_CLEANUP=1 npx playwright test e2e/99-cleanup.spec.ts
```

The opt-in lanes, in this order, with `--retries 0`. The first command
publishes a test record on the public page for some minutes. The second holds
real premium assignments and publishes another test record, so run it in an
agreed time slot. Run HEALTH-31 and HEALTH-33
last: they check that the opt-in lanes left no premium resource behind.

```bash
E2E_TARGET=prod RUN_SLOW=1 RUN_S3_AWS=1 npx playwright test e2e/16-storage-aws.spec.ts -g "S3-0[123] " --retries 0
E2E_TARGET=prod RUN_SLOW=1 RUN_S3_AWS=1 RUN_PREMIUM_AWS=1 npx playwright test e2e/15-premium-aws.spec.ts e2e/16-storage-aws.spec.ts -g "PREM-(04|07|08|11) |S3-2[123] " --retries 0
E2E_TARGET=prod npx playwright test e2e/17-aws-health.spec.ts -g "HEALTH-3[13] "
```

Measured on production on 2026-12-02: the health and audit lane 3.5 min, the
browser specs 11.3 min, S3-01/02 30 s, S3-03 3.8 min, PREM-04 3.1 min, PREM-07
5.8 min, PREM-08 8.7 min, PREM-11 5.0 min, S3-22/23 11.3 min, HEALTH-31/33
22 s, run after the premium lanes. HEALTH-33 polls for up to 17 min while
more than one instance runs a premium task that no user holds: the manager
keeps one warm and stops the rest on its 15-minute cycle.

```bash
python3 infrastructure/scripts/manual_test_scan.py --check production --cases release \
  --user-email <the release premium account> -o scan-report.md
```

The scan requires a pinned target on production, either `--user-email` or
`--user-id`: unpinned it selects the newest premium account, which on production
is a paying customer, and reports their billing history as release results.

**What runs there.** The tests that mutate infrastructure, Stripe or the database
skip or refuse off development, and `12-admin` / `13-account` refuse anything but
localhost, so the guards make the choice. The opt-in lanes run only their `live`
tests (above). What is left is the browser specs, which
carry no environment gate: release sheets 01-05, 07, 08 and part of 10. They write
as the test account, and `globalSetup` skips its cleanup off development, hence the
sweep above; AUTH-04's registrations are outside it and need an admin.
`18-stripe-audit` runs too, minus AUDIT-09 and AUDIT-10, which skip on a live
key. AUDIT-10's question is answered by the scan, but AUDIT-09's is not: nothing
else compares the app's own invoice list against Stripe's or resolves the hosted
invoice and PDF links, so rows 244-250 are unverified on production rather than
covered elsewhere. Restoring them means letting the GET-only reads run against a
live key, as `manual_test_scan.py` already does under `--check production`.

**Accounts.** Production's Firebase project is not development's, so no
development account or password carries over; the addresses exist already and the
passwords live in the shared credential store. `TEST_PREMIUM_*` is a database
state an admin stages with `PUT /admin/users/{id}/subscription`, no payment
needed. `TEST_STRIPE_*` cannot be staged that way: its rows read Stripe's API, so
the account must own a real customer with a live subscription, and borrowing an
existing customer id fails the scan's own identity checks besides pointing the
cancel/reactivate rows at a real payer.

## Operator-run, not CI-enforced

Every lane above needs AWS credentials and a live environment, so none of them
runs on a pull request or in the weekly schedule. A row they cover is green as
of the last time an operator ran it, which is not the same as guarded on every
merge. What runs per-PR is the always-on local specs and `yarn typecheck:e2e`.

## Test environment

Tests run against any deployment of the app; pick one:

### A. Local stack (default)

Backend + DB in docker, frontend on the host (installing node_modules
through the docker bind mount is unusably slow, so don't use the
containerized frontend for e2e):

```bash
# from the repo root: db + backend
docker compose -f docker-compose.dev.multiuser.yml up -d db studio-dev-be

# frontend on the host — pick a free port and match BASE_URL
# (needs frontend/.env from the quick start, or the app calls itself for the API)
cd frontend && PORT=3003 BROWSER=none yarn start
```

First-time local DB setup: the `subscription_plans` table must have the
Free (id 1) and Premium (id 2) rows or registration 500s on a foreign key.
Seed with `infrastructure/scripts/seed_subscription_plans.py` (canonical,
reads `SUBSCRIPTION_PLANS_CONFIG`) or a minimal insert:

```sql
INSERT INTO subscription_plans (id, name, price, billing_cycle, features, currency, status)
VALUES (1, 'Free', 0, 1, JSON_OBJECT(), 1, 1), (2, 'Premium', 2000, 1, JSON_OBJECT(), 1, 1);
```

### B. Deployed environment

```
BASE_URL=https://<frontend-host>
API_URL=https://<backend-host>     # only if not BASE_URL with port 8000
```

The API is used by the global setup and test fixtures (workspace
find-or-create, cleanup). By default it's derived from `BASE_URL` by
swapping the port to 8000, which matches the local stack; deployed
environments usually need `API_URL` set explicitly.

**Warning:** tests create and delete workspaces named `e2e-*` and
copy/delete records inside them, and the global setup **deletes every
workspace whose name starts with `e2e-`** owned by the test account. Use a
dedicated test account; never point the suite at an account whose data you
care about.

## Credentials and test accounts

All credentials come from env vars, or `frontend/e2e/.env` (gitignored,
simple `KEY=VALUE` lines). Nothing is ever committed. `E2E_TARGET=<name>` reads
`e2e/.env.<name>` instead, which is how a production round selects its whole
environment at once; see [Running a production release
round](#running-a-production-release-round).

| Variable                                           | Required                          | Purpose                                                                                                                                                                                                                            |
| -------------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TEST_USER_EMAIL` / `TEST_USER_PASSWORD`           | for logged-in tests               | free-plan account; without it only public/validation tests run, the rest skip                                                                                                                                                      |
| `TEST_PREMIUM_EMAIL` / `TEST_PREMIUM_PASSWORD`     | optional                          | enables SUB-04/05 (premium subscription state)                                                                                                                                                                                     |
| `TEST_LIFECYCLE_EMAIL` / `TEST_LIFECYCLE_PASSWORD` | optional                          | enables `11-lifecycle` (LC-01..05, LC-07..10, LC-14..15, LC-17..20, LC-24..31) and `23-subscription-lifecycle` (LC-06, LC-11..13, LC-16, LC-21..23). Both run on the local stack or against deployed dev, and both rewrite this account's plan, expiry and usage; LC-16 deletes a throwaway it registers itself - use a dedicated address, never a shared account. `11-lifecycle` registers and verifies the account itself on a local run; against a deployed environment that is not possible (forcing `email_verified` needs the Admin SDK), so create it once and verify it out of band |
| `TEST_PREMIUM_OVER_EMAIL` / `TEST_PREMIUM_OVER_PASSWORD` | deployed `11-lifecycle` only | provisioned account already over its own storage quota, with the S3 data to prove it. LC-03 rents that state as-is; LC-04 moves its **quota** (never its data) to land on 95%, and restores it. Without it LC-03/04/08/18..20 skip with a named reason |
| `TEST_GRACE_OVER_EMAIL` / `TEST_GRACE_OVER_PASSWORD` | deployed `11-lifecycle` only | provisioned expired-premium account holding more than the 5GiB free limit in real S3 data - the one state no quota dial can reach, because an expired premium is held to the hardcoded free limit whatever its quota column says. LC-18..20 re-stamp its `expiration` into the grace window per run and restore it. Every expiration pass trims it under the limit, so run `infrastructure/scripts/restore_e2e_fixture_data.py` before a deployed round; without it the rows skip with a named drift reason |
| `TEST_FREE_DOWNGRADE_EMAIL` / `TEST_FREE_DOWNGRADE_PASSWORD` | deployed `11-lifecycle` only | a real formerly-paid account carrying more than the free limit. LC-08 drops its premium row so `determine_lifecycle` reports FREE - a genuine downgrade rather than a faked one - then restores plan and quota. Trimmed and restored the same way as `TEST_GRACE_OVER_*` |
| `TEST_ADMIN_EMAIL` / `TEST_ADMIN_PASSWORD`         | optional, local stack only        | enables ADMIN-01..22 (Account Manager). Defaults to `e2e_ci_admin@test.com` and the free user's password. The spec registers this account itself and promotes it to admin with one `user_roles` UPDATE, because registration always lands as an operator — use a dedicated address |
| `BASE_URL`                                         | default `http://localhost:3000`   | frontend under test                                                                                                                                                                                                                |
| `API_URL`                                          | default `BASE_URL` with port 8000 | backend, for setup/cleanup API calls                                                                                                                                                                                               |
| `RUN_SLOW`                                         | optional                          | include the `@slow` workflow-run tests                                                                                                                                                                                             |
| `RUN_PREMIUM_AWS`                                  | optional, deployed env only       | opt into the `15-premium-aws` lane (PREM-01..09): real premium assignments, real AWS asserts; run with `--retries 0`. Also required, alongside `RUN_S3_AWS=1`, for `16-storage-aws`'s premium rows S3-21..23                       |
| `RUN_S3_AWS`                                       | optional, deployed env only       | opt into the `16-storage-aws` lane: real-S3 asserts on the per-user buckets. On its own it runs S3-01..05, the free rows, and touches no premium capacity; add `RUN_PREMIUM_AWS=1` for the premium rows S3-21..23. Run with `--retries 0`                                           |
| `RUN_RESTART`                                      | optional, local stack only        | opt into the `20-boot` lane (BOOT-01): restarts the backend container to observe a real boot; nothing else may share the stack while it runs                                                                                        |
| `RUN_DISRUPTIVE`                                   | optional                          | include tests tagged `@disruptive`, which degrade the shared environment while they run. They additionally refuse to start if the database shows another user active in the last 30 minutes                                          |
| `RUN_STRIPE_WRITE`                                 | optional, deployed env only       | opt into `21-stripe-roundtrip` (STRIPE-01): cancels a real Stripe subscription at period end and reactivates it; run with `--retries 0` and nothing else reading that account                                                        |
| `E2E_SKIP_FIREBASE_SWEEP`                          | optional                          | set to hold off the startup sweep of stale throwaway Firebase accounts, e.g. while one is being inspected. The sweep itself refuses any credential that is not the shared test project's                                             |
| `FIREBASE_ADMIN_PYTHON`                            | optional, deployed env only       | interpreter that can `import firebase_admin`, used by the startup Firebase sweep (against a deployed `BASE_URL` the sweep runs on the host and, without it, warns and deletes nothing) and by `23-subscription-lifecycle` LC-16 to force `email_verified` on the throwaway it registers. `helpers.ts` does this inside the backend container, which a deployed run has no local copy of; Firebase is the same shared dev project either way. Defaults to `python3`, and on a deployed `BASE_URL` LC-16 skips with a named reason rather than failing when the import is unavailable. A local run verifies the throwaway inside the backend container instead |
| `TEST_STRIPE_EMAIL` / `TEST_STRIPE_PASSWORD`       | optional, deployed env only       | an account whose subscription is really backed by Stripe, i.e. one that owns a Stripe customer with a live subscription. **Not** `TEST_PREMIUM_*` or `TEST_PREMIUM2_*`: those are premium in the database only and own no Stripe customer at all, so every Stripe-side assertion about them would pass against nothing. Enables AUDIT-09 and STRIPE-01, which otherwise skip - and the skip reason distinguishes "unset" from "set, but that account has no Stripe customer". This account does **not** need to be premium-routable: expect `/users/me/premium/status` to report `is_premium: false` for it, because a premium subscription expiring within 24 hours reads as "Limit Grace" (integer-day truncation in `crud_users.py`) and dev bills Premium daily. That is a known app bug, not a broken account - don't "fix" this slot by pointing it at an e2e account with no Stripe data |
| `TEST_PREMIUM2_EMAIL` / `TEST_PREMIUM2_PASSWORD`   | optional                          | second premium account, needed only by PREM-06 (two-user scale-down)                                                                                                                                                               |
| `E2E_TARGET`                                       | optional                          | reads `e2e/.env.<name>` in place of `e2e/.env`, and its values win over the shell; see [Running a production release round](#running-a-production-release-round)                                                     |
| `HEALTH_ENV`                                       | default `development`             | which deployed environment the AWS-reading lanes name: `17-aws-health`'s resources, the log groups `helpers.ts` exports, the Stripe secret `stripeKey()` fetches, and `18-stripe-audit`'s `--check`. `subscr` is production |
| `STRIPE_SECRET_ENV`                                | default `<HEALTH_ENV>-optinist`   | overrides which `<env>/stripe/config` secret is read, when the Stripe account is not named after `HEALTH_ENV`                                                                                                       |
| `RDS_PROXY_HOST` / `RDS_SECRET_ID` / `RDS_SSM_INSTANCE_NAME` | development defaults    | where the SQL-over-SSM rows read. The defaults name development, so a run against another environment must set all three or it reports development's data as that environment's                                     |

The account must exist in **both** Firebase (email/password sign-in,
email verified) and the target environment's DB. Note: the `test_users` in
`development.tfvars` have no passwords recorded — those accounts
authenticate via Admin-SDK-minted tokens in the load-test scripts and can't
be used for UI login as-is.

### Bootstrapping accounts for a local stack

Register through the API, then verify the email with the Firebase Admin SDK
(the backend container has the service-account key):

```bash
# 1. register (note role_id is required)
curl -X POST http://localhost:8000/api/register -H "Content-Type: application/json" \
  -d '{"name":"E2E Free","email":"<email>","password":"<password>","role_id":20}'
# → note the returned "uid"

# 2. mark the email verified
docker exec <backend-container> python -c "
import firebase_admin
from firebase_admin import auth, credentials
cred = credentials.Certificate('studio/config/auth/firebase_private.json')
firebase_admin.initialize_app(cred)
auth.update_user('<uid>', email_verified=True)"
```

For a premium account, additionally upgrade the plan **and** the storage
quota (two tables — forgetting the second leaves the account showing a 5GB
quota):

```sql
UPDATE subscription_users SET plan_id = 2,
  expiration = DATE_ADD(NOW(), INTERVAL 1 MONTH), scheduled_downgrade = 0
  WHERE user_id = <id>;
UPDATE user_storage_usage SET storage_quota_bytes = 214748364800  -- 200GB
  WHERE user_id = <id>;
```

On a local stack (no ECS), premium login shows a "Premium assignment
issue ... Falling back to shared resources" snackbar — expected.

The lifecycle spec (LC-01..23) additionally needs `SKIP_STORAGE_CHECKS=false`
in `studio/config/.env` (restart the backend after changing it). The
local-testing default of `true` disables all storage lookups backend-side —
deployed environments run with `false` — and the spec skips with a clear
reason while it's on.

## CI (GitHub Actions) secrets

The scheduled workflow (`.github/workflows/e2e.yml`) runs the local docker
stack inside the runner, so it needs every credential the local stack reads,
supplied as repo secrets. If any is unset the workflow still starts but writes
an empty config file and the backend fails to boot — the run then crawls to the
90-minute timeout instead of failing fast. Required:

| Secret / variable                                      | Written to                                 | Notes                                      |
| ------------------------------------------------------ | ------------------------------------------ | ------------------------------------------ |
| `E2E_FIREBASE_PRIVATE_JSON`                            | `studio/config/auth/firebase_private.json` | Firebase service account                   |
| `E2E_FIREBASE_CONFIG_JSON`                             | `studio/config/auth/firebase_config.json`  | Firebase web config                        |
| `E2E_STUDIO_ENV`                                       | `studio/config/.env`                       | backend/DB config; strip personal AWS keys |
| `E2E_TEST_USER_EMAIL` / `E2E_TEST_USER_PASSWORD`       | `TEST_USER_*` env                          | free-plan CI user (bootstrap registers it) |
| `E2E_TEST_PREMIUM_EMAIL` / `E2E_TEST_PREMIUM_PASSWORD` | `TEST_PREMIUM_*` env                       | premium CI user                            |
| (none)                                                 | `TEST_LIFECYCLE_*`, `TEST_ADMIN_*` env     | fixed addresses reusing `E2E_TEST_USER_PASSWORD`; both specs bootstrap their own account, so no new secret is needed |
| `SUBSCRIPTION_PLANS_CONFIG` (variable, not secret)     | plan-seed step                             | pulled from the dev task definition        |

The lifecycle user needs no secret — the workflow hardcodes
`e2e_ci_lifecycle@test.com` and reuses `E2E_TEST_USER_PASSWORD`. Values and the
one-time `gh secret set` commands are in the internal drive doc linked from the
PR description.

## The weekly regression, and running it on a branch

The only opt-in lane that runs per PR is `make expiration_it`
(`.github/workflows/expiration-it.yml`, on PRs that touch the deletion path).
`.github/workflows/e2e.yml` gathers all of them into
one Monday 00:00 UTC job: the Playwright suite with `RUN_SLOW=1`, the three
real-database pytest lanes (`make premium_lock_it`, `make workflow_count_it`,
`make expiration_it`), and a re-run of the per-PR unit lanes. A sheet row whose
e2e citation ends in `@slow` is checked off by that run, not by a green PR.

The schedule only ever fires from the default branch. To exercise a feature
branch's version of the workflow before it merges, dispatch it against that
branch by name. A PR number is not a ref:

```bash
gh workflow run e2e.yml --ref <branch>
gh run list --workflow e2e.yml -L 3
```

`--ref` picks both the workflow definition and the checked-out code, so a job
that exists only on the branch still runs. Locally the same lanes are
`RUN_SLOW=1 yarn test:e2e`, `make premium_lock_it`, `make workflow_count_it`
and `make expiration_it`.

## Running the tests

```bash
yarn test:e2e                    # everything except @slow (~14 min, see below)
RUN_SLOW=1 yarn test:e2e         # everything including workflow runs
RUN_SLOW=1 yarn test:e2e --grep @slow   # only the workflow runs
yarn test:e2e 01-auth            # one group
yarn test:e2e -g "WS-06"         # one test case
yarn test:e2e:headed             # watch the browser
yarn test:e2e:report             # open the last HTML report
yarn test:e2e:cleanup            # delete the run's e2e-* data, on demand

# read-only AWS + RDS health lane; needs a deployed BASE_URL and AWS creds
yarn test:e2e e2e/17-aws-health.spec.ts --retries 0
# same lane against production. The RDS and Stripe selectors are mandatory off
# development - their defaults point at development, and the lane refuses to run
# rather than report development's data as production's.
HEALTH_ENV=subscr BASE_URL=https://www.araya-optinist.com \
  RDS_PROXY_HOST=... RDS_SECRET_ID=... RDS_SSM_INSTANCE_NAME=... \
  STRIPE_SECRET_ENV=subscr-optinist \
  yarn test:e2e e2e/17-aws-health.spec.ts --retries 0
# read-only Stripe + DB audit lane (runs manual_test_scan.py and asserts it)
yarn test:e2e e2e/18-stripe-audit.spec.ts --retries 0
# real Stripe checkout hand-off, no card entered (writes to Stripe: opt-in)
RUN_CHECKOUT_PROBE=1 yarn test:e2e e2e/19-checkout-probe.spec.ts --retries 0
# its hosted-page check on production (live mode, creates a session, no charge)
E2E_TARGET=prod RUN_CHECKOUT_PROBE=1 RUN_CHECKOUT_PROBE_PROD=1 \
  yarn test:e2e e2e/19-checkout-probe.spec.ts -g CHECKOUT-02 --retries 0
# restarts the local backend to watch it boot; nothing else may share the stack
RUN_RESTART=1 yarn test:e2e e2e/20-boot.spec.ts --retries 0
# Web UI load on development, in an announced window (see Web UI load lane)
RUN_DISRUPTIVE=1 RUN_LOAD_AWS=1 yarn test:e2e e2e/24-load.spec.ts -g LOAD-01 --retries 0
# the load lane's own logic, offline: E2E_OFFLINE=1 keeps globalSetup from
# signing in with e2e/.env and deleting workspaces on development
E2E_OFFLINE=1 yarn test:e2e e2e/load/load.unit.spec.ts
# type-check the e2e specs (the app tsconfig only covers src/)
yarn typecheck:e2e
```

`yarn test:e2e` vs `npx playwright test`:

- `yarn test:e2e` is just `playwright test` (see `package.json`), and Yarn 1
  forwards any trailing arguments and flags straight through — so
  `yarn test:e2e -g "WS-06"` is equivalent to `npx playwright test -g "WS-06"`,
  and `--grep`, `--retries 0`, a spec path, etc. all work after `yarn test:e2e`.
- Prefer the `yarn` form: it always runs the project-local Playwright.
- Reserve `npx playwright …` for Playwright's own subcommands that have no yarn
  script (e.g. `npx playwright install chromium`); a *global* `npx playwright`
  can resolve a different version and fail with `Cannot find module` (see
  [Troubleshooting](#troubleshooting)).

Notes:

- Tests run sequentially in one worker (they share account state).
- Local runs get 1 automatic retry (CRA dev-server hydration occasionally
  swallows an early click); CI gets 2. A test listed as "flaky" passed on
  retry.
- `@slow` = anything that performs a real workflow execution (5–10 min each;
  slower on an ARM Mac where the backend image is amd64-emulated). Keep the
  machine awake for these — `caffeinate -i RUN_SLOW=1 yarn test:e2e
--grep @slow` — sleep mid-run is the #1 cause of bogus failures. These groups
  are in this lane:
  - WF-04/05/06, the tutorial runs, which are the thing being tested.
  - REC-07, which downloads an NWB file. One exists only after a completed run,
    and global setup deletes the workspace at the start of every run.
  - the whole `Private Dataview` group of `06-dataview`, tagged on the describe.
    Only success records reach the dataview and the sample data ships no
    computed outputs, so its first test mints them with a real run.
  - VIS-02 and VIS-05..09: the `cell_roi` overlay and the ROI editor need a
    suite2p_roi node output, so VIS-05 re-runs Tutorial1 by uid first, VIS-06
    commits an ROI edit and re-runs the workflow by uid, and VIS-07..09 run
    Tutorial1 and commit ROI edits. The other VIS tests plot what the import
    ships: the sample TIFF, and for VIS-04 also the behavior CSV.
  - PUB-05/06/08 in `14-public`, which publish records and read their input
    data back on the public page, anonymously (PUB-05/06) and as a signed-in
    account that does not own them (PUB-08, local stack only). Tutorial1
    carries the CSV and TIFF input nodes, Tutorial4 the HDF5 and MAT pair;
    minting either costs a real run when the records don't already exist.
- **The default lane runs no workflows**, which is what keeps it under 15
  minutes. The trade is that a default run leaves 24 release-sheet rows and 27
  system-sheet rows unchecked; their e2e citations are marked `@slow` in the
  sheets rather than counted as covered by a green default run.

## Web UI load lane

`24-load` measures how many users development's free instance and public
service serve at the same moment, and reports it against the previous
measurement. It is the lane to re-run after a performance change. It loads
the environment the whole team shares, so it is tagged `@disruptive`, needs
`RUN_LOAD_AWS=1` on top, and never runs by default or on the schedule.

**What one step is.** N virtual users of one screen are released together.
Each sends that screen's requests the way a browser does: in the browser's
order, over its own connections, at most 6 at a time (a browser's limit on
this HTTP/1.1 listener). The requests come from a Playwright recording made
at the start of every run, so the replay follows today's frontend. A
recording whose shape the replay does not know (no `reproduce`, a new request
on any screen, a request other than a GET in OutputsView) fails the run
rather than being replayed wrongly; the replay is then updated to the new
request set. So does a recording with a request that failed or answered an
error, which would be replayed as a smaller screen. Only the recorded tab's
requests count; the sign-in tab is closed first. A Dashboard user whose
`/auth/refresh` is refused stops there unfinished, as a browser goes to the
login page.

| Screen | Plan name | What one user does |
| --- | --- | --- |
| Dashboard after sign-in | `dashboard` | a new tab on `/dashboard` with a session: `/auth/refresh`, `/is_standalone`, `/users/me`, then the storage refresh, `/users/me`, the limit warning and `/announcement` at once |
| `/users/me` burst | `usersme` | the Dashboard's two `/users/me`, tokens refreshed beforehand |
| OutputsView from Dataview, owner | `dialog` | the record's `reproduce`, then every item OutputsView fetched, at once |
| PublicDataview without sign-in | `public` | anonymous: `/public` with its thumbnails, then the same record's OutputsView |

Screens carry the frontend code's names: `pages/Dashboard` (`/dashboard`),
`pages/Dataview` (`/dataview/<workspace id>`), `pages/PublicDataview`
(`/public`) and `components/Dataview/OutputsView`, the dialog the Outputs
column opens on both lists. The UI titles OutputsView "Workflow Outputs" and
PublicDataview "OptiNiSt Public Repository"; the code's `PublicRepository` is
a section of the landing page (`/`), which the lane does not load.

OutputsView items and thumbnails are read to their last byte, as a browser
reads them, over the user's kept connections. Each is timed twice: to its
headers from when its request got a connection, the server's time, and to its
last byte from when the user asked for it, which adds the wait for one of the
6 connections and the transfer over the load generator's own link. A screen's
"answered" columns add up each phase's slowest server answer, as the
reference tool, which had no connection limit, measured them; they give the
Improvement. Its "read" columns are the user's own wait to the last byte.
Every request accepts `gzip, deflate`, as a browser does
on this plain-HTTP origin, so the server compresses what it would for a
browser; bytes are counted as they crossed the wire. Free-route requests carry
one `AWSALB` cookie, so every user reaches the same free instance, and each
step checks that they did.

**Stops.** Two probes run once a second: the public service's `/health` and
the free instance's `/is_standalone` with a Bearer token. A step stops at a
probe at or over its threshold (a slow service), at two failed probes in a
row (a service that stopped answering, its own stop reason), at 5xx above 5 %
of the answers, or at its deadline. A stopped step ends its screen, unless the
plan's next step names the stop it accepts. A step whose users did not all
finish, or that got answers a browser would not, is not compared with its
before. Between steps there is a cool-down probed every 5
seconds; a service that fails or reaches its threshold on two probes in a
row, an unhealthy target, or any scaling activity ends the run. A lone slow
probe there is the load generator's own link: no load of the run is going,
and the ALB's response times stay flat through it. After the last step the
run watches for 10 minutes before its post-checks. Inside a step a single slow
probe still stops it; the report gives each step the ALB's slowest answer per
target, so a stop the ALB did not see reads as the generator's, not the
service's.

**Plans** live in `load/plans/`. `default` stops at the largest counts measured
on 2026-11-05, and `parity` runs 1 and 5 users per screen:

| Screen | `default` steps |
| --- | --- |
| Dashboard | 1 / 10 / 50 (50 also after a slow free probe, not after free stopped answering, at a 10 s free threshold) |
| `/users/me` burst | 50 |
| OutputsView from Dataview | 1 / 5 / 10 / 20 |
| PublicDataview | 1 / 5 / 10, then 20 and 30 while the previous public probe max stays under 3 s |

The plan lists larger steps too (100 on the Dashboard, 50 on OutputsView from
Dataview and 50 / 100 on PublicDataview). A step above its screen's cap runs
only when that run sets both `LOAD_MAX_USERS_<SCREEN>=<n>` and
`LOAD_GO_AHEAD=1`, and the report records the override. The committed caps
never change for one run. A plan file outside `load/plans/` brings its own
steps but not its own caps: they are held to `default`'s, and the report names
the file. No step goes above 100 users, the count #846 asks for. A plan whose
cut-off would leave its last step, the 10-minute watch and the post-checks
running into the 13:00 UTC stop is refused.

**Safety rules**, each from something one of the two manual runs hit:

1. **Development only, on `:8080`.** `BASE_URL` must be a bare `http` origin
   on `:8080`, and the pre-checks match its host to development's ALB. Without
   the port the ALB redirects, and the redirect drops the Authorization header.
2. **Free accounts only, at most 5 distinct ones** counting the accounts
   `globalSetup` signs in (`TEST_USER_EMAIL`, and `TEST_ADMIN_EMAIL` when its
   password is set). A premium sign-in through the UI claims a premium
   instance, and a sixth active user makes the Free Manager add a free
   instance; between steps the run ends when more than 5 free users were
   active within 5 minutes.
3. **The public threshold stays at 5 s or less.** The public target group's
   health check times out at 5 s and replaces the instance after three
   misses; on 2026-11-02 a 10 s threshold could not stop a step before that.
   The free threshold may go to 10 s (its check allows 30 s, five times).
4. **At least 4 minutes between steps**, so the free tier's `cpu-high` alarm
   (over 60 % for 2 x 2 minutes) does not add an instance.
5. **Watch 10 minutes after the last step.** Public instances have been
   replaced 2 and 6 minutes after the load that broke them.
6. **Nobody else on development.** The run refuses when an account other than
   the suite's `TEST_*` ones was active in the last 30 minutes, and when it
   cannot tell, and prints the reason (the list reporter does not show a
   skip's). The load accounts count too, labelled: they are shared, so their
   activity may be somebody else's. In a window the team has agreed, or right
   after the lane's own run, `LOAD_WINDOW_ANNOUNCED=1` runs anyway and the
   report says so. Between steps the run ends when an account that was not
   active at the start becomes active. A colleague using one of the shared
   load accounts cannot be told from the run itself, so the window is agreed
   on beforehand.
7. **The image under test is named**: every running free and public task must
   run `LOAD_IMAGE_DIGEST`. Development often runs a teammate's test image.
   With PublicDataview planned, the listener must also send its API to the
   public target group: a tier of its own (#1122) would take load nothing
   watches.
8. **`--retries 0`.** A retry would load the environment again on top of a step
   that may have broken it.
9. **The public record is restored whatever happens.** The restore is owed in
   `publish-restore.json` in the run's folder before the publish request, paid
   at the end, in an `afterEach` hook when the test times out, and by the next
   run when this one was killed. The next run pays it only while the record's
   `updated_at` is within 15 minutes after the publish (the publish's own sync
   moves it); a later change is the owner's, and the run stops and names the
   file. A restore that fails still lets the settle and the report run.

**Settings** (`e2e/.env` or the shell). A flag is on for `1` or `true` only;
a relative path is from `e2e/`:

| Key | Required | What |
| --- | --- | --- |
| `RUN_LOAD_AWS` | yes | opt-in, with `RUN_DISRUPTIVE=1` |
| `AWS_PROFILE` | yes | read access to development's ECS, ELB, Auto Scaling, CloudWatch and logs; every AWS call is a read |
| `LOAD_ACCOUNTS_FILE` | yes | one `email<TAB>password` line per account, 1-5 free accounts. Read, never printed; keep it outside the repository |
| `LOAD_DIALOG_RECORD` | yes | the OutputsView fixture, `<workspace id>/<uid>` |
| `LOAD_DIALOG_OWNER` | yes | its owner's email, one of the accounts |
| `LOAD_PUBLIC_RECORD` | no | the record PublicDataview visitors open, the owner's; default `LOAD_DIALOG_RECORD` |
| `LOAD_PUBLISH` | no | publish the public record for the run when it is not; it is unpublished after the PublicDataview steps, and the run asserts the restore |
| `LOAD_IMAGE_DIGEST` | yes | `sha256:...` the tasks must run |
| `LOAD_WINDOW_END` | yes | ISO-8601 with its offset, e.g. `2026-11-10T17:00+09:00`. No step is released that could still run after it, nor after the plan's cut-off before the next 13:00 UTC stop (12:40 UTC in the committed plans); a run started past that cut-off gets no step |
| `LOAD_WINDOW_ANNOUNCED` | no | see rule 6 |
| `LOAD_PLAN` | no | a plan name or path; default `default` |
| `LOAD_SCREENS` | no | a comma list, to run some screens only |
| `LOAD_MAX_USERS_<SCREEN>`, `LOAD_GO_AHEAD` | no | larger counts, see Plans |
| `LOAD_BASELINE` | no | the baseline to compare with: a baseline file or another run's results folder; default `load/baseline-20261105.json` |
| `LOAD_RESULTS_DIR` | no | default `e2e/load-results` (gitignored) |
| `LOAD_REPORT_FROM` | LOAD-02 | the results folder to rebuild a report from |
| `LOAD_REPORT_OUT` | no | LOAD-02's report file; default `report.md` in that folder |
| `LOAD_BASELINE_OUT`, `LOAD_BASELINE_ON`, `LOAD_BASELINE_NOTE` | no | LOAD-02 also writes a baseline file from the folder, with the date measured and a note |
| `E2E_OFFLINE` | offline runs | `1` keeps `globalSetup` from signing in and cleaning up, for the unit spec and LOAD-02 |

**The OutputsView fixture** is a suite2p result of #637's size (the 1.4 GB
TIFF through `suite2p_file_convert`, `suite2p_registration` and
`suite2p_roi`) owned by one of the accounts. If it is gone, upload the recording as that
account and run the workflow (about 20-25 minutes); a smaller record
measures something else, and the report says so (its bytes per open differ).

**Running it**:

```bash
RUN_DISRUPTIVE=1 RUN_LOAD_AWS=1 AWS_PROFILE=<development profile> \
  yarn test:e2e e2e/24-load.spec.ts -g LOAD-01 --retries 0
# 1 and 5 users per screen, e.g. right after a deploy
LOAD_PLAN=parity RUN_DISRUPTIVE=1 RUN_LOAD_AWS=1 AWS_PROFILE=<development profile> \
  yarn test:e2e e2e/24-load.spec.ts -g LOAD-01 --retries 0
# rebuild a report from saved steps; reads nothing remote
E2E_OFFLINE=1 LOAD_REPORT_FROM=load-results/<run> \
  yarn test:e2e e2e/24-load.spec.ts -g LOAD-02
```

A default run takes about an hour. LOAD-01 fails when a screen's last planned
step (by default the counts above) did not run or did not pass: it stopped,
a user did not finish, a request answered other than a browser's would (the
anonymous `/auth/refresh` answers 401 by design), or another free instance
answered. It also fails when no step ran, when the services did not settle in
the watch after the last step, and when the post-checks find a target
unhealthy, a target group with no target, or any scaling activity. The report
is written either way.

**What a run leaves** in `e2e/load-results/<UTC time>-<plan>/`: per step
`summary.json` (the schema of the tool the 2026-11-02 and 2026-11-05 figures
came from, so those steps compare as they are), `requests.jsonl`,
`probes.jsonl`, `vus.jsonl` and the cool-down's `after.json` with its probes
in `probes-after.jsonl`; the recordings (`capture-*.json`), the 10-minute
watch's `settle.json` with `probes-settle.jsonl`, `run.json` and
`report.md`; and, only while a published record's restore is owed,
`publish-restore.json`. The report gives each
screen's table before → after with an Improvement column, the 1-user
per-item times, the differences the comparison has to be read with (6
connections per user, a different fixture, items compressed in only one of
the runs, other thresholds, a changed request set), the Dashboard's robustness (DB pool timeouts, 401 and 5xx in the
server logs, instance replacement) and the post-checks (target health,
scaling activity, the services' CPU per step, 5xx at the ALB, the ALB's
slowest answer per step, and whether the watch after the last step saw both
services answer). Items are labelled by endpoint, then the output's node
without its random tail, its folders and the file, then the query without its
ids (`image:suite2p_roi/Vcorr.json?end_index=10&start_index=1`), so the same
file name from two nodes or two folders never compares as one item. Labels
from runs before 2026-11-10 dropped folders and queries, so an item with a
query or in a folder (`mc_images.tif` under `tiff/mc_images/`) reads as new
against them, the 2026-11-05 baseline included.

**What may go to GitHub**: `report.md` as it is. It holds measured values
only; instance ids and ARNs in AWS's own text are masked. The rest of the
folder does not: the recordings and summaries carry record ids, instance
hashes and paths. A new baseline is made from a run's folder with
`LOAD_BASELINE_OUT=<file>` on LOAD-02; add the run's CPU and thresholds to it
before committing.

**Cleanup**: none beyond the results folder. The run creates no account and
writes no token file; the tokens stay in memory, and the public record is
restored. A `publish-restore.json` left in a run's folder means a killed run
left the record public: the next run unpublishes it first, or the owner
unpublishes it and deletes the file. Delete the folder once the report is
written up.

**Still manual**: agreeing the window with the team; the OutputsView fixture
when it is missing; the approval to publish a record (`LOAD_PUBLISH=1` is that
approval, given per run); reading the report, what changed and why; and the
issue or PR comments that follow. Scale-out under load is not covered: the
lane pins one free instance and keeps to 5 accounts.

## How the suite works

Understanding these makes failures much easier to read:

- **One login per run** (`global-setup.ts`): logs in through the UI once and
  saves storage state to `e2e/.auth/free.json` (gitignored); all authed
  specs reuse it via `test.use({ storageState })`. This exists because
  per-test Firebase logins hit rate limits. The auth spec (login/logout
  tests) and the premium describe still log in for real — that's what they
  test.
- **Startup cleanup** (`global-setup.ts`): sweeps the shared Firebase project
  of throwaway accounts (`e2e_<prefix>_<Date.now()>@test.com`) that an
  interrupted run left behind and that are older than 4 hours, then deletes
  the test account's `e2e-*` workspaces via the API so leftovers can't push
  rows out of the virtualized workspace grid. There is deliberately no other
  teardown: a run's data survives until the next run, so it can be inspected.
  A throwaway you are inspecting disappears at the next run once it is 4 hours
  old; `E2E_SKIP_FIREBASE_SWEEP=1` holds the sweep off. To drop it sooner, run
  the cleanup group (`99-cleanup`) — same `deleteE2eWorkspaces` helper, opt-in
  via `RUN_CLEANUP` so an ordinary run can never delete data mid-inspection.
  The `99-` prefix is load-bearing: workers are serial and files run in name
  order, so any earlier prefix deletes `e2e-data` out from under the groups
  that follow it.
  `DELETE /workspace/{id}` removes the workspace's input and output data with
  it, in S3 too when remote storage is on.
- **API-based setup, UI-based assertions** (`helpers.ts`): specs that need a
  workspace find-or-create it via the API (`ensureWorkspaceId`, with a
  Bearer token `apiHeaders()` gets from the browser context's refresh
  cookie) and navigate straight to `/workspaces/{id}`. Only the workspace
  spec drives the grid UI, because the grid is what it tests.
- **Shared data workspace**: the workflow/record/file/dataview specs share
  one workspace named `e2e-data`; `ensureTutorialRecords` imports the sample
  data on first need, so the ~1 min import happens once per run and any spec
  can run standalone.
- **Data preconditions are asserted, not skipped**: the record and dataview
  specs used to open with `test.skip(!hasData)` over a probe that swallowed its
  own timeout, so an empty grid produced a skip — and a skip reads as a pass in
  the summary the release sheets are signed off against. They now wait for the
  rows they need and fail if they never arrive. Where the precondition costs a
  real workflow run, the test is `@slow` rather than silently paying for it on
  every default run.
- **A local run of `11-lifecycle`, `12-admin` or `13-account` fails rather than
  skips.** These groups are the only coverage several LC, ADMIN and ACC rows
  have, so on a local BASE_URL every reason they cannot execute (missing
  credentials, unreachable docker DB, `SKIP_STORAGE_CHECKS=true`) is a broken
  environment and is raised as an error naming the rows it leaves unverified.
  `12-admin` and `13-account` still skip off a local BASE_URL; `11-lifecycle`
  no longer does - all 23 of its rows run against deployed dev too.
- **`11-lifecycle` rows must not claim a real premium instance.** A login by an
  account whose plan is premium triggers a genuine assignment on deployed dev:
  a `t3.large`, a per-user ALB target group and a listener rule, none of which
  the run releases. Rows whose subject is the premium plan itself mock the
  assignment endpoints (`mockPremiumAssignment`); rows whose subject is a quota
  or a log line stay on the free plan, because the effective quota for a free
  account is just the quota column and the gate under test reads the same value
  either way. Neither is cosmetic - an unmocked premium login costs money and
  holds pool capacity until the 2h inactivity sweep reclaims it. An
  expired premium is exempt: assignment is gated on the derived status,
  not the plan column, so the grace and overdue rows log in unmocked.
- **The cleanup rows' synthetic `instance_id` is not a cloak.** It hides
  the seeded row from `_get_users_for_cleanup`, which every real worker
  runs instance-scoped, so backdating `logged_out_at` cannot get the
  account's data deleted. The orphan sweep is not instance-scoped and
  reads an id EC2 cannot resolve as a terminated instance, so it deletes
  the seed row itself (DB row only, never files). LC-26/27 re-check the
  seed before each selection so a sweep landing mid-run fails as itself
  rather than as a cleanup-selection bug.

## Test groups

Each spec's own header comment carries the detail - what it asserts, why it is
gated and how to run it. This table is the map, not the documentation.

| Spec file          | IDs         | Covers                                                                                                      |
| ------------------ | ----------- | ----------------------------------------------------------------------------------------------------------- |
| `01-auth`          | AUTH-01..19 | login, logout, session persistence, unverified email and resend, header nav, registration validation, the logged-out guard on protected routes |
| `02-workspace`     | WS-01..09   | workspace create, list, navigate, storage reload, one refresh per session, delete                           |
| `03-workflow`      | WF-01..10   | sample data import, reproduce, tutorial runs (`@slow`), run validation, tabs                                |
| `04-record`        | REC-01..10  | record list, parameters, copy, delete, workflow/Snakemake/NWB downloads                                     |
| `05-file-handling` | FILE-01..06 | file tree dialog, wildcard filter, check-all, sidebar toggle, sync progress indicators (file tree and CSV settings) |
| `06-dataview`      | DV-01..22   | table, filters (incl. workspace, private and public), sort order, pagination, dialogs, public access, thumbnails, publish, concurrent public reads, rapid-toggle last-action-wins and concurrent-publish version integrity. DV-01..08 and DV-12..20 are `@slow` (DV-20 additionally needs the local docker DB and skips elsewhere); DV-09/10/11/18 need no records and run by default |
| `07-subscription`  | SUB-01..26  | free and premium plan UI, per-card feature lists, responsive widths, `/thanks` guard, invoice page, cancel / reactivate, checkout and portal hand-offs, browser-Back out of checkout, the upgrade click-storm guard, two-tab premium consistency |
| `08-storage`       | STO-01..14  | under-quota login, the over-quota modal, dedicated / shared / still-scaling premium assignment snackbars, storage-bar colours by threshold, warning-dismissal persistence and its logout reset, the reload button's in-flight state |
| `09-visualize`     | VIS-01..09  | sidebar info, Cell-ROI plot, frame playback, second plot type, ROI editor, ROI edit commit flagging downstream nodes and a by-uid RUN recomputing them, a deleted ROI reappearing in non_cell_roi and promoted back, merged ROIs un-merged by promoting the sources, a pending merge deleted before commit (VIS-02 and VIS-05..09 `@slow`) |
| `10-uploads`       | UPL-01..10  | CSV, HDF5 and MAT node dialogs (each structure tree asserted by the datasets, types, shapes and sizes the sample files actually carry, and a data path selected in both, which requires moving the selection off the one the tutorial arrived with), image / HDF5 / MAT upload, HDF5 handle typed by dataset rank (2D cannot reach an image input in either drag direction) and the 422 refusal of a mismatched submission |
| `11-lifecycle`     | LC-01..05, LC-07..10, LC-14..15, LC-17..20, LC-24..31 | quota and inactivity lifecycle (including the dead-session Stay Active 401, LC-31), plus free-logout DB bookkeeping and its re-login reset, and the cleanup job's own selection asked of the real MySQL: the 60-minute grace boundary (LC-26) and a stale `active_workflow_count` blocking collection until `recover_stale_workflow_counts()` clears it (LC-27). The deletion the job then performs is left to `test_cleanup_job.py` - running it would delete the test account's own files. Runs on the local stack **and** against deployed dev: locally the storage rows dial a real sparse ballast file inside the backend container, while deployed the same recalculation reads S3 object sizes, where nothing is sparse - so those rows either rent a provisioned fixture's data (`TEST_PREMIUM_OVER_*`, `TEST_GRACE_OVER_*`, `TEST_FREE_DOWNGRADE_*`) or import sample data the account owns and dial the quota against what was measured. LC-26/27 reach the job's own Python through `runInDeployedBackend`, seeding against a synthetic `instance_id` no real worker resolves, which is what keeps a backdated `logged_out_at` from handing the account to the live `cleanup_worker`. The subscription-state tests live in `23-subscription-lifecycle` |
| `12-admin`         | ADMIN-01..22 | admin Account Manager: access gating (drawer entry and dashboard tile), user list columns, sort and rows-per-page, edit / add / delete / proxy-signin / subscription modals and their Cancel paths, the create / edit / role-change / demotion happy paths and their validation, the subscription and storage columns against the DB, one real deletion of a throwaway account, and re-registration of the deleted address. All mutations land on disposable per-run accounts. Local stack only |
| `13-account`       | ACC-01..06  | Account Profile self-service: change-password modal (validation, wrong current password, a real change verified at login) and the inline name edit, on a disposable per-run account. Local stack only |
| `14-public`        | PUB-01..08  | public-instance behaviour: deep-link SPA shell and client routing, `/health`, chunk-load auto-reload, frontend error reporting and the report's arrival in the public tier's log group (PUB-07), anonymous public-page loads of published HDF5 / MAT / CSV / TIFF input data, and the CSV / TIFF loads for a signed-in viewer who does not own the record, whose requests must name it (PUB-08, local stack only: it registers that viewer per run). PUB-05/06/08 are `@slow` (they mint and publish real records) |
| `15-premium-aws`   | PREM-01..09 | real premium assignment against deployed dev: a real login assigns a real tier with the ECS scale-up asserted on the live cluster, the assign / hard-release / reassign round-trip with its per-user ALB target group, reload adoption, the browser-close beacon's soft release, the idle scale-down floor, and a real tutorial run on the dedicated instance with per-user S3 outputs. `@slow` plus `RUN_PREMIUM_AWS=1`; the sheets cite it as `@prem` |
| `16-storage-aws`   | S3-01..08, S3-21..23 | real-S3 truth for the storage rows: the per-user bucket and an uploaded object read back from S3 rather than from the API, which swallows S3 failures; the merged listing and sync round-trip; sample import and workspace delete against the real prefixes; an anonymous public read of a freshly published run; the public sync-error state and its Retry recovery; and the publish-time repair of a broken local config with a five-record batch draining in one sync run. S3-06..08 add the publish sync's own state machine, whose verdict is a DB transition plus the tier's own log line rather than anything a browser can see: an `error` row self-healing to `synced` on the first public read (attributed to the endpoint, not to the 5-minute job, by the version bump only the endpoint makes); the job carrying a publish `pending -> synced`, failing it to `error` once its required S3 configs are gone and retrying it back when they return - through to the public reproduce answering 200 again, which is what makes the retry a recovery rather than a DB flag; and the 202 `pending_sync` the sheet calls unprovokable, staged deterministically by removing only `experiment.yaml` after publishing right behind a fresh sync tick. `@slow` plus `RUN_S3_AWS=1`. Rows 01..03 are registered once per tier from one body — the sheets ask the same S3 question of the free and the premium account, and the only differences are which account signs in and which table carries `active_workflow_count` — but they keep separate IDs, `S3-01..03` free and `S3-21..23` premium (the 20s block, paired on the last digit), so a run that omitted `RUN_PREMIUM_AWS` cannot tick the premium row off the free variant's pass. `S3-21..23` additionally need `RUN_PREMIUM_AWS=1`. Of the three only `S3-22` and `S3-23` hold a real assignment: they wait for the per-user target group to report a healthy target before driving anything through the ALB (a dedicated assignment goes live before its task serves, and work sent too early answers 502), pin their import and their run to the premium instance by reading `x-user-tier: premium` off the wire, release the assignment in an `afterEach` and assert the lane holds nothing in an `afterAll`, and skip with a reason — rather than fail — when the dev pool has no capacity to place or cannot keep a premium task serving. `S3-21` goes through the API alone, never mounts the dashboard and so assigns nothing; expect no assignment evidence from it. Their helper API calls go unrouted, as PREM-07's do: nothing this lane asks of the API needs the premium instance, and routing it there would expose every call to that same 502. S3-04..08 stay free-only, each saying why in the spec |
| `17-aws-health`    | HEALTH-01..35 | read-only truth for the AWS Monitoring sheets and System 20's integrity rows: every tier's ECS service and tasks, the target groups, the ALB's per-tier routing rules, both ASGs and the free ASG's lifecycle hooks (HEALTH-30, a configuration guard with no sheet row), RDS, EFS, the buckets the database names, every declared alarm, the four log groups, the background metric namespace, the public HTTP contract, and the subscription tables read over SSM. HEALTH-27 proves the public unhealthy-hosts alarm last fired on evaluated datapoints rather than a written state. No opt-in flag, ~3 min; `HEALTH_ENV=subscr` points it at production, which is how a release round health-checks prod |
| `18-stripe-audit`  | AUDIT-01..14 | read-only truth for sheet 09's Stripe rows and the Stripe-side half of sheet 20: catalogue, JP tax, the webhook endpoint, the premium account's single customer and subscription, the invoice and event timeline, and the stored ids and dates matching Stripe's own. Runs `infrastructure/scripts/manual_test_scan.py` once and asserts its per-row verdicts rather than reimplementing its forty checks. No opt-in flag, ~30s; `HEALTH_ENV` as above. AUDIT-09 needs `TEST_STRIPE_*` |
| `19-checkout-probe` | CHECKOUT-01..05 | the real Stripe-hosted checkout hand-off, no card ever entered: the endpoint mints a live `cs_test_` session that two clicks never share, the hosted page renders our own amounts and the `Sandbox` badge, and abandoning by Back or by closing the tab leaves the account free - read from the deployed database, not the API. `RUN_CHECKOUT_PROBE=1`, test mode, guarded to `development-optinist`. CHECKOUT-02 also runs on production with `RUN_CHECKOUT_PROBE_PROD=1`, and there asserts that `Sandbox` is absent. Completing a payment is not automatable: the submit is CAPTCHA-gated |
| `20-boot`          | BOOT-01     | the background scheduler's first run after a real boot (system row 127), asserted from APScheduler's own scheduling fields rather than wall clock: the first fire is `INITIAL_RUN_DELAY_SECONDS` after the scheduler starts, the next a full interval later, and the orphan-sweep warm-up skip is logged exactly once. Local `BASE_URL` only and `RUN_RESTART=1` - see [Lanes that own a resource](#lanes-that-own-a-resource) |
| `21-stripe-roundtrip` | STRIPE-01 | cancel at period end through our own API, then reactivate, read back from Stripe rather than a mock: `cancel_at_period_end`, `cancel_at`, the `customer.subscription.updated` event, and our own `scheduled_downgrade` without a plan downgrade. The undo is in a `finally` and asserted. `RUN_STRIPE_WRITE=1` and `TEST_STRIPE_*`, since the `TEST_PREMIUM_*` accounts own no Stripe customer to cancel |
| `22-disruptive`    | OUT-01..05, ASG-01 | the rows that can only be observed by breaking something, against deployed dev: with the free service at zero the public tier still serves the shell, `/auth/login` and an authenticated client error report (OUT-01); a rolling public deployment keeps serving and published data survives the task replacement, 200 rather than the 202 that would mean it re-synced from S3 (OUT-02); a premium user keeps their instance through the outage (OUT-03); the assigned premium instance stopped (OUT-04) or terminated (OUT-05) out from under the user, with the DEGRADED snackbar, the row reconciliation and the instance-lost re-trigger's recovery asserted, and the standby pool healed before the run ends; and terminating a public instance gets it replaced, with an ECS task really placed on the replacement and no request dropped (ASG-01). Row 824's alarm is logged rather than asserted - whether a terminating target is ever counted `unhealthy` or goes straight to `draining` is undocumented, so HEALTH-27 carries that row instead |
| `23-subscription-lifecycle` | LC-06, LC-11..13, LC-16, LC-21..23 | the subscription-state half of the lifecycle rows, split out of `11-lifecycle` so it can run against deployed dev: the expiry captions (Renew / Expires / Expired), the expired-premium grace warning, the downgrade confirmation and its retention notice, the cancelled banner, the profile after cancellation, a renewal writing only a later period end, the post-grace Expired status with the 403 the assign route answers, and one real account deletion on a per-run throwaway. Plan and expiry are staged one statement at a time through `runSqlWriteOnDev`, and an `afterAll` restores the account to exactly what registration leaves, so no fabricated premium row outlives the run. Needs `TEST_LIFECYCLE_*` pointing at a dedicated account (LC-16 deletes the account it runs on) and, for LC-16 on a deployed target only, `FIREBASE_ADMIN_PYTHON`. **Writes to the shared dev RDS and currently runs in the default lane** - see the note below |
| `24-load`          | LOAD-01..02 | Web UI capacity on development: N users of the Dashboard, the `/users/me` burst, the owner's OutputsView from Dataview and PublicDataview released together, step by step, with stop probes, cool-downs, read-only AWS post-checks and a before / after report against the committed baseline (LOAD-01); the report rebuilt from saved steps without touching anything remote (LOAD-02). `@disruptive` plus `RUN_LOAD_AWS=1`, in an announced window - see [Web UI load lane](#web-ui-load-lane). Its logic is unit-tested offline in `load/load.unit.spec.ts` |
| `99-cleanup`       | CLEAN-01    | deletion of the account's `e2e-*` workspaces. Skipped unless `RUN_CLEANUP=1`; runs last so the groups above keep their fixtures |

## Coverage maps

Which test sheet rows this suite checks off, and what stays manual, is tracked
outside this README so the two sheet families stay separate:

| Document                                                                                                               | Covers                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| [`infrastructure/documentation/RELEASE_TEST_COVERAGE.md`](../../infrastructure/documentation/RELEASE_TEST_COVERAGE.md) | `Araya-OptiNiSt Release Test Cases Template` (`BT-1xx` .. `BT-11xx`) - row by row, and what each spec group leaves manual            |
| [`infrastructure/documentation/SYSTEM_TEST_COVERAGE.md`](../../infrastructure/documentation/SYSTEM_TEST_COVERAGE.md)   | `Araya-Optinist System Test Cases Template` - a separate, larger scheme, mostly covered by jest and pytest rather than by this suite |

The release map is also where per-test data preconditions are written down (how
the dataview and Visualize tests get their records, and why that puts most of
them in the `@slow` lane).

## Troubleshooting

| Symptom                                                                    | Cause / fix                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Nearly everything skips with "TEST_USER_EMAIL ... not set"                 | `e2e/.env` missing or not readable; env vars beat the file                                                                                                                                                                                                                                                               |
| `global-setup` login times out                                             | Dev server recompiling after idle/wake — retry; it attempts 3 logins with 60s each. Check `BASE_URL` actually serves the login form                                                                                                                                                                                      |
| Tests hang for hours / half the suite flakes at once                       | The machine slept mid-run. Use `caffeinate -i`, re-run                                                                                                                                                                                                                                                                   |
| Registration/login 500s on a fresh local DB                                | `subscription_plans` not seeded — see [Test environment](#test-environment)                                                                                                                                                                                                                                              |
| `Cannot find module` from a global npx playwright                          | `frontend/node_modules` was pruned (e.g. `yarn install` after a lockfile change) — `yarn install && npx playwright install chromium`                                                                                                                                                                                     |
| Premium account shows Free quota (5GB)                                     | `user_storage_usage.storage_quota_bytes` not updated — see the premium bootstrap SQL                                                                                                                                                                                                                                     |
| "Import sample data" does nothing, or the click times out on the menu `ul` | Two causes, both handled by `importSampleData`: the item is disabled off the Record tab, and a disabled MUI item passes pointer events to its parent list, so switch to the Record tab first; and the menu silently no-ops until `GET /workspace/{id}` has populated the store, so wait for the workspace name to render |
