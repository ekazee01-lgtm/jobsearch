# Job Search Automation - Supabase-Native Architecture

**Decision (June 2026):** the planned `n8n` + VPS deployment was retired before
it ever ran. The active automation path is fully Supabase-native: Edge
Functions, `pg_cron`, `pg_net`, and a static tracker UI on GitHub Pages.
Historical `n8n` artifacts remain under `archive/n8n/` for reference only.

## Screening modes

The default mode uses title and eligibility rules. The digest favors postings from the last 72 hours, remote or Dallas–Fort Worth access, full-time work and contracts of at least three months. Missing details need manual review. Feed dates can reflect reposting.

Set `JOB_SEARCH_AI_ENABLED=true` with an API key to opt into model scoring, additional email formats and reply classification. The switch does not disable direct résumé generation or pause the `process-ready-jobs` schedule. Check that schedule separately before running a trial without model charges.

Keep the shared scoring code and the digest's bundled screening function in sync. Run the parity test below and deploy both consumers of the shared module when changing it.

## Architecture

```text
pg_cron (inside Supabase Postgres)
  -> 13:00 UTC daily -> Edge Function: discover-jobs
     1. fetch 11 feeds and check seven direct employer boards
     2. normalize listings and archive by URL, filtering direct board roles before storage
     3. screen for target work, mandatory credentials, geography and contract length
     4. deduplicate by employer and title and promote qualifying roles to "To Review"
     5. leave rule-only matches unscored. Optional model scoring uses a 1–10 scale.

  -> 13:15 UTC daily -> Edge Function: daily-digest
     1. filter the owner's last 24 hours of review cards and rank the shortlist
     2. show five primary roles, up to 25 additional matches, pipeline counts and held alerts
     3. deliver via Resend to the configured recipient

  -> every 10 min when enabled -> Edge Function: process-ready-jobs
     1. find jobs the user moved to the "Applying" stage lacking materials
     2. gate: skip unless a Positioning Profile is seeded
     3. atomic per-job claim (tailoring_locks) so overlapping runs can't double
     4. generate via the shared tailoring core (Master + Positioning Profile),
        validate, refuse to save fabricated/truncated output
     5. save into public.resume_versions + log provenance to application_events

User-triggered -> Edge Function: plan-submission (Phase 0, no outward actions)
  1. classify active jobs into email / assisted / manual lanes
  2. keep API routing disabled unless employer-issued credentials are configured
  3. snapshot candidate fields + latest tailored-material references
  4. write versioned plans to application_submissions + application_answers
  5. show plans in the tracker review queue; marking reviewed still sends nothing

Gmail Apps Script -> Edge Function: ingest-application-replies (Phase 1A)
  1. forward only messages in JobReplies-labeled Gmail threads
  2. exclude known alert senders and trim the message. Without a model verdict, queue manual review with no status proposal.
  3. conservatively correlate to an existing application or leave unmatched
  4. write a pending review proposal to application_replies
  5. apply zero job status changes and perform zero outward actions

Tracker UI (GitHub Pages)
  -> move a card to "Applying" to queue it for the separately scheduled worker
  -> OR click the AI button on a card for instant tailoring from a chosen template
  -> generated materials saved into public.resume_versions (review before sending)
```

Materials are always drafts to review — nothing is auto-submitted. The tailoring
model may use only facts present in the Master resume; it cannot invent metrics
(percentages absent from the master are rejected), employers, dates, or company
facts, and the job description is treated as untrusted input.

## What Replaced The Old Workflow Plan

| Retired workflow idea | Current implementation |
|---|---|
| Job discovery + relevance filter | `discover-jobs` + `pg_cron` |
| Daily digest / tracker summary | `daily-digest` + `pg_cron` |
| Resume tailoring (manual) | `tailor-resume` Edge Function (AI button) |
| Auto-tailoring on apply | `process-ready-jobs` + `pg_cron` (server-side, durable) |
| Submission routing / review | `plan-submission` + tracker review queue (Phase 0; zero outward actions) |
| Employer reply tracking | `ingest-application-replies` + Gmail Apps Script + tracker reply queue (Phase 1A; proposals only) |
| Email job-alert ingestion | `ingest-email-jobs` + [Gmail Apps Script](docs/email-ingest.md) every four hours. The supported single-job Indeed format is parsed locally. Other formats need enabled model extraction or enter the retry queue. Message IDs prevent repeated processing. Five failed attempts trigger quarantine. |
| Gmail auto-reply workflow | Deferred |
| Weekly analytics workflow | Dropped |
| VPS-hosted workflow engine | Removed |

## Current Project

- Supabase project ref: `hndkhpwzvybbiagnjkdr`
- Base URL: `https://hndkhpwzvybbiagnjkdr.supabase.co`
- Tracker URL: `https://ekazee01-lgtm.github.io/jobsearch/tracker.html`

## One-Time Deployment

The restored database data does **not** recreate platform-level resources. A
fresh project still needs extensions, secrets, functions, and cron schedules.
The checked-in migrations are incremental against the restored application
schema; they are not a complete empty-database bootstrap. Restore/create the
base tables before running `supabase db push` on a brand-new project.

```powershell
# 1. Link the repo to the current project
supabase link --project-ref hndkhpwzvybbiagnjkdr

# 2. Set project-specific function secrets
# Keep model-based screening off unless intentionally enabled.
supabase secrets set JOB_SEARCH_AI_ENABLED=false
# OPENAI_API_KEY is required for model use, including separate tailoring functions.
supabase secrets set CRON_SECRET=<random-string>
supabase secrets set USER_ID=<auth-user-uuid>
supabase secrets set NOTIFICATION_EMAIL=<verified-recipient>
supabase secrets set RESEND_API_KEY=<key>   # required for delivery
supabase secrets set AI_SCORING_MODEL=gpt-5.4-nano   # optional; discover-jobs scoring model
supabase secrets set AI_SCORE_THRESHOLD=7            # optional; min 1-10 score to promote (code default 7)
supabase secrets set TAILORING_MODEL=gpt-4o-mini     # optional; tailor-resume + process-ready-jobs model

# 3. Store the same cron secret in Vault from the SQL editor
#    select vault.create_secret('<same-random-string>', 'cron_secret');

# 4. Deploy the functions
supabase functions deploy discover-jobs --no-verify-jwt
supabase functions deploy daily-digest --no-verify-jwt
supabase functions deploy process-ready-jobs --no-verify-jwt
supabase functions deploy ingest-email-jobs --no-verify-jwt
supabase functions deploy tailor-resume
supabase functions deploy plan-submission
supabase functions deploy ingest-application-replies --no-verify-jwt

# 5. Enable the server-side extensions and apply the migrations
#    create extension if not exists pg_cron;
#    create extension if not exists pg_net;
supabase db push

# 6. Seed your materials (PII — local, gitignored): paste
#    supabase/seed/seed_eric_materials.sql into the SQL editor and run it.
#    The Positioning Profile row gates auto-tailoring — until it exists,
#    process-ready-jobs intentionally skips (won't tailor from a stale resume).
```

## Weekly Health Checks (search-criteria Section 6)

Run in the SQL editor; review weekly.

```sql
-- 1. Feed health: ALL configured feeds vs rows produced in the last 7 days.
--    Zero new rows can reflect no eligible roles or duplicate URLs. Check source results in the logs.
with configured(feed) as (values
  ('WeWorkRemotely – Product'), ('WeWorkRemotely – Other'),
  ('WeWorkRemotely – Programming'), ('WeWorkRemotely – Management/Finance'),
  ('Google Alert 1'), ('Google Alert 2'), ('Google Alert 3'), ('Google Alert 4'),
  ('Google Alert 5'), ('Remotive'), ('Himalayas'),
  ('Direct · Harvey'), ('Direct · Ironclad'), ('Direct · Legora'),
  ('Direct · OpenAI'), ('Direct · Zapier'), ('Direct · Ashby'), ('Direct · Notion'))
select c.feed, count(r.id) as rows_7d
from configured c
left join public.job_raw r
  on r.raw_data->>'feed' = c.feed and r.created_at > now() - interval '7 days'
group by c.feed order by rows_7d asc;

-- 2. Count promotions by day. Rule-only matches have no model score.
--    This does not measure the share of unique openings that were a fit.
select date_trunc('day', created_at)::date as day, count(*) as promoted
from public.job_applications
where created_at > now() - interval '14 days'
group by 1 order by 1 desc;

-- 3. Tier / employer mix of recent promotions
select raw_data->>'tier' as tier,
       raw_data->>'employer_group' as employer_group,
       count(*)
from public.job_applications
where created_at > now() - interval '7 days'
group by 1, 2 order by 3 desc;
```

Deferred (need infra not run here): lab career-page scraping, LinkedIn scraping,
the legal-AI 20% cap, and web-researched cover-letter personalization. See
`private/search-criteria.md`.

## Verification

1. From the repository root, run `node scripts/test-job-screening.mjs` with Node 24. The suite uses mocked dependencies and does not call external services.
2. Use the existing authenticated function invocation path with `{"preview":true}` for discovery. Check `feeds_ok`, each board's `checked` and `eligible` counts, and `failures`. Both mail handlers also accept a preview request with sample emails.
3. On a live run, verify `inserted_raw`, `promoted_to_review`, `duplicates_skipped`, and `llm_scoring`. Repeating an unchanged feed should add no duplicates. If promotion was interrupted, preview a recent batch with `recover_batch` set to its exact UTC creation timestamp and `preview` set to true. Review results first. Replay without preview writes eligible cards. This recovery path is owner-scoped and limited to 500 non-email rows per batch within 48 hours.
4. Confirm cron jobs exist:
   ```sql
   select jobid, jobname, schedule, active from cron.job order by jobid;
   ```
5. Check dispatch history, then verify the actual HTTP results in the function logs. A successful cron dispatch can still return an HTTP error.
   ```sql
   select jobid, start_time, status from cron.job_run_details order by start_time desc limit 5;
   ```
6. Check `daily-digest` with `{"preview":true}` before a real send. Preview lists up to 30 matched roles without sending email. For scheduled delivery, check both `email_sent` and receipt in the intended inbox. Missing sender credentials or recipient configuration returns HTTP 503.
7. Leave `process-ready-jobs` paused when testing without paid services. Test generation only when the worker, queue and model budget are ready.
8. Click `Plan Applications` and confirm:
   - active jobs receive a current row in `public.application_submissions`
   - profile fields appear in `public.application_answers`
   - the function response reports `outward_actions: 0`
   - rerunning without changing a job or its materials reports the plans as unchanged
9. Mark one queued plan reviewed and confirm its status changes only to
   `awaiting_approval`; no email or ATS request is made in Phase 0.

## Important Schema Notes

- `discover-jobs` now targets the restored schema:
  - `public.job_raw.job_url` is the dedupe key
  - `public.job_applications.url` stores the job link
  - `public.job_applications.ai_match_score` is null for rule-only recommendations. Model scores use a 1–10 scale.
- The browser tracker and Edge Functions now agree on those column names.

## Cost Profile

| Item | Current |
|---|---|
| VPS | $0 |
| Supabase | Free tier / project-based |
| Email | Resend free tier |
| LLM | Optional for screening and replies. Tailoring has separate model usage. |
| Workflow engine | None |
