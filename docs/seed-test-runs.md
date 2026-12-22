# Work instruction: fill staging with test production runs

**Tool:** `tools/seed_test_runs.py` · **Use it on:** staging, or a local development server · **Never on:** live (the tool refuses it)

## Purpose

Testing a change request on staging often needs runs at different stages: drafts partway through the log, runs waiting for review, runs waiting for
Quality, and released runs with stock on hand. This tool creates those runs through the same API the browser uses. It checks in totes, fills the log,
finalizes, reviews and releases, so every rule, log line, signature and stock movement is real. Everything it creates is marked
**TEST DATA (seed_test_runs)** in its notes.

## Before you start (once per staging copy)

1. **Python 3** on the PC (`py --version`). Nothing else needs installing: the tool uses only the standard library.
2. **The KelpWorks repository** checked out on this PC, on `main` or the branch under test. Run the commands from the repository folder.
3. **Staging is running** the code you want to test, and (if needed) has been refreshed from live. See `docs/staging.md`.
4. **Your staging account**: sign in to staging once with the staging password. To make **reviewed** or **released** runs, an administrator ticks
   these for you in Admin > Users:
   - **Production Manager**, to sign the production-log review.
   - **Quality Manager**, to sign the release.

   You can also have other accounts sign (see `--reviewer-email` / `--releaser-email` below).
5. **Released runs only:** on the Calculations page, set `coa_application_rate_kg_ha` above 0 (for example 1000). Without it heavy metals cannot be
   judged and the tool stops those runs at "reviewed".

## Steps

1. Open PowerShell in the repository folder.
2. Do a dry run first. It checks the server and prints the plan, and creates nothing:

   ```powershell
   py tools/seed_test_runs.py --target https://kelpworks-erp-staging.onrender.com --email <your email> --drafts 2 --finalized 2 --reviewed 2 --released 3 --dry-run
   ```

3. Read the output. It must say the server is **staging** (or development) and list the runs it would make. If it says **REFUSED**, stop: the
   address is not a staging server.
4. Run the same command without `--dry-run`. Type your staging password when asked, then type `SEED` to confirm.
5. Wait for `Done: N run(s) created, M failed.` Each run takes a few seconds.
6. In staging, open Production Runs and Product Release to check that the runs are there.

If any run failed, the tool prints the server's message for it and exits with code 3. The runs that succeeded are kept.

## Arguments

| Argument | Required? | What it means | Default |
|---|---|---|---|
| `--target URL` | Yes | Address of the server to fill, e.g. `https://kelpworks-erp-staging.onrender.com` or `http://localhost:8002`. | none |
| `--email EMAIL` | Yes | The account that signs in and creates the runs. It also signs the review and the release unless the next two arguments are given. | none |
| `--reviewer-email EMAIL` | No | Another account that signs the production-log review. It must be a **Production Manager**. Its password is asked once. | `--email` |
| `--releaser-email EMAIL` | No | Another account that signs the Quality release. It must be a **Quality Manager**. Its password is asked once. | `--email` |
| `--drafts N` | No | Number of runs left **in progress**. The totes are committed and the log is filled up to a random section. | 0 |
| `--finalized N` | No | Number of runs **finalized**, waiting for the production-log review. Their finished goods are Pending Release. | 0 |
| `--reviewed N` | No | Number of runs finalized and **reviewed**, waiting for Quality release. | 0 |
| `--released N` | No | Number of runs **released**: given a placeholder lab report with passing microbial and heavy-metal results. Their finished goods are On hand. | 0 |
| `--totes N` | No | Totes checked in and used per run, from 1 to 6. | 2 |
| `--days N` | No | Spread the run dates over the last N days. | 60 |
| `--seed N` | No | Random seed. The same number gives the same SKUs, species, farms and readings, so a test can be repeated. | random |
| `--dry-run` | No | Check the server and print the plan. Nothing is created. | off |
| `--yes` | No | Skip the "type SEED" confirmation. Use it in scripts only. | off |

**Password:** typed at the prompt and never stored or shown. For scripted use, the password for `--email` can be set in the environment variable
`KELP_SEED_PASSWORD` first (`$env:KELP_SEED_PASSWORD = '...'`). Reviewer and releaser passwords are always typed.

**Exit codes:** 0 = done (or dry run), 1 = stopped at the `SEED` question, 2 = refused (not a staging or development server), a wrong address or
password, or a bad argument, 3 = at least one run failed.

## Good to know

- Each run gets **its own new totes** through harvest check-in, with a farm, species and harvest date that fit its SKU, and two small placeholder
  feedstock photos per tote.
- **Stock moves as in a real run** (reagents and IBCs are deducted). Stock may go negative, which never blocks a run.
- **Lot numbers carry today's date.** The server sets the processing lot number when a run is created, so only the run date is in the past.
- **Nothing is deleted.** To start again from a clean copy, refresh staging from live (`docs/staging.md`).
- **On a local server**, start it with `run.bat` (development mode) and use `--target http://localhost:8002 --email admin@kelp.local`. For reviewed or released runs, first tick Production Manager and
  Quality Manager for that account in Admin > Users, because the administrator role alone cannot sign.
