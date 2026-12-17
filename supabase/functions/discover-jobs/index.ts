// Supabase Edge Function: daily job discovery.
// Replaces the retired external workflow runner: fetches the RSS/Atom feeds
// below, normalizes entries, archives everything into job_raw (deduped by the
// unique job_url index), then promotes relevant new jobs into job_applications
// with status 'To Review' so they appear in the tracker.
// Relevance keywords are preserved from the earlier automation prototype.
// Invoked by pg_cron (see supabase/migrations/*_cron_schedules.sql) with an
// x-cron-secret header; deploy with --no-verify-jwt.
// Required secrets: CRON_SECRET, USER_ID (tracker owner's auth.users id).
// Optional secrets: OPENAI_API_KEY with JOB_SEARCH_AI_ENABLED=true (title rules
// otherwise), AI_SCORING_MODEL (default gpt-5.4-nano), AI_SCORE_THRESHOLD
// (default 7 — minimum 1-10 score to reach the tracker).

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { parseFeed } from 'https://deno.land/x/rss@1.1.2/mod.ts'
import { corsHeaders, createAdminClient, jsonResponse, requireCronSecret } from '../_shared/admin.ts'
import { promoteRawJobs, reviewByTitle } from '../_shared/scoring.ts'

interface FeedSource {
  name: string
  url: string
  // How to split a feed item title into company/role
  titleFormat: 'role-at-company' | 'company-colon-role' | 'plain'
}

// Preserved from the earlier automation prototype.
const FEEDS: FeedSource[] = [
  { name: 'WeWorkRemotely – Product', url: 'https://weworkremotely.com/categories/remote-product-jobs.rss', titleFormat: 'company-colon-role' },
  { name: 'WeWorkRemotely – Other', url: 'https://weworkremotely.com/categories/all-other-remote-jobs.rss', titleFormat: 'company-colon-role' },
  { name: 'WeWorkRemotely – Programming', url: 'https://weworkremotely.com/categories/remote-programming-jobs.rss', titleFormat: 'company-colon-role' },
  { name: 'WeWorkRemotely – Management/Finance', url: 'https://weworkremotely.com/categories/remote-management-and-finance-jobs.rss', titleFormat: 'company-colon-role' },
  { name: 'Google Alert 1', url: 'https://www.google.com/alerts/feeds/14300375354423668492/10755734950416799199', titleFormat: 'plain' },
  { name: 'Google Alert 2', url: 'https://www.google.com/alerts/feeds/14300375354423668492/9346164383827631766', titleFormat: 'plain' },
  { name: 'Google Alert 3', url: 'https://www.google.com/alerts/feeds/14300375354423668492/16331894078291876616', titleFormat: 'plain' },
  { name: 'Google Alert 4', url: 'https://www.google.com/alerts/feeds/14300375354423668492/16143147402762450619', titleFormat: 'plain' },
  { name: 'Google Alert 5', url: 'https://www.google.com/alerts/feeds/14300375354423668492/14045647346583799887', titleFormat: 'plain' },
  // AI-relevant boards (verified live 2026-06-13; the AI-specific Remotive/
  // aijobs.net/mljobs URLs 404'd, so use Remotive's general feed + Himalayas,
  // letting the keyword pre-filter + LLM scoring select AI roles).
  { name: 'Remotive', url: 'https://remotive.com/remote-jobs/feed', titleFormat: 'role-at-company' },
  { name: 'Himalayas', url: 'https://himalayas.app/jobs/rss', titleFormat: 'role-at-company' },
]

// Scoring keywords, exclusions, employer bonus, and the LLM scorer live in
// ../_shared/scoring.ts (shared with ingest-email-jobs).

const FETCH_TIMEOUT_MS = 20_000
const MAX_DESCRIPTION_CHARS = 8000

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function splitTitle(rawTitle: string, format: FeedSource['titleFormat']): { title: string; company: string } {
  const title = stripHtml(rawTitle)
  if (format === 'plain') {
    const hiring = title.match(/^(.{2,80}?) hiring (.{4,150}?)\s*(?:•|\||$)/i)
    if (hiring && !/\bis$/i.test(hiring[1])) return { company: hiring[1].trim(), title: hiring[2].trim() }
    const at = title.match(/^(.{4,150}) at (.{2,80}?)(?:\s+[-|–]\s+.*)?$/i)
    if (at) return { company: at[2].trim(), title: at[1].trim() }
  }
  if (format === 'company-colon-role') {
    const idx = title.indexOf(':')
    if (idx > 0) {
      return { company: title.slice(0, idx).trim(), title: title.slice(idx + 1).trim() }
    }
  }
  if (format === 'role-at-company') {
    const idx = title.lastIndexOf(' at ')
    if (idx > 0) {
      return { title: title.slice(0, idx).trim(), company: title.slice(idx + 4).trim() }
    }
  }
  return { title, company: 'Unknown' }
}

interface RawJobRow {
  user_id: string
  source: string
  job_url: string
  title: string
  company: string
  location: string | null
  description: string | null
  status: string
  discovery_status: string
  posted_date: string | null
  raw_data: Record<string, unknown>
}

async function fetchFeed(feed: FeedSource, userId: string): Promise<RawJobRow[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(feed.url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (job-search-automation; +https://github.com/ekazee01-lgtm/jobsearch)' },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const xml = await res.text()
    const parsed = await parseFeed(xml)

    const rows: RawJobRow[] = []
    for (const entry of parsed.entries ?? []) {
      let link = entry.links?.[0]?.href ?? (entry.id?.startsWith('http') ? entry.id : null)
      const rawTitle = entry.title?.value ?? ''
      if (!link || !/^https?:\/\/[^\s<>"\\]+$/i.test(link) || !rawTitle) continue

      // Use the listing address as the deduplication key, not Google's tracking URL.
      if (feed.titleFormat === 'plain') {
        try {
          const wrapper = new URL(link)
          if (wrapper.hostname === 'www.google.com' && wrapper.pathname === '/url') {
            const dest = new URL(wrapper.searchParams.get('url') ?? '')
            if (dest.protocol !== 'https:' || dest.username || dest.password) continue
            link = dest.href
          }
        } catch { continue }
      }
      let { title, company } = splitTitle(rawTitle, feed.titleFormat)
      // Some feeds (e.g. Himalayas) carry the employer in a custom namespaced
      // field rather than the title — recover it when the title gave 'Unknown'.
      if (company === 'Unknown') {
        const e = entry as unknown as Record<string, { value?: string } | undefined>
        for (const k of ['himalayasjobs:companyname', 'company', 'dc:creator', 'author']) {
          const v = e[k]?.value
          if (v && v.trim()) { company = stripHtml(v); break }
        }
      }
      // Prefer the longer of content vs description — RSS <description> is often
      // a truncated snippet while <content:encoded> carries the full posting.
      const descA = entry.description?.value ?? ''
      const descB = entry.content?.value ?? ''
      const descriptionSource = descB.length > descA.length ? descB : descA
      rows.push({
        user_id: userId,
        source: feed.name,
        job_url: link,
        title: title || 'Untitled',
        company: company || 'Unknown',
        location: /remote/i.test(title) ? 'Remote' : null,
        description: descriptionSource ? stripHtml(descriptionSource).slice(0, MAX_DESCRIPTION_CHARS) : null,
        status: 'To Review',
        discovery_status: 'New',
        posted_date: entry.published?.toISOString?.() ?? entry.updated?.toISOString?.() ?? null,
        raw_data: { feed: feed.name, feed_url: feed.url, original_title: rawTitle },
      })
    }
    return rows
  } finally {
    clearTimeout(timer)
  }
}

const EMPLOYERS = [
  ['harvey', 'Harvey'], ['ironcladhq', 'Ironclad'], ['legora', 'Legora'], ['openai', 'OpenAI'],
  ['Zapier', 'Zapier'], ['ashby', 'Ashby'], ['notion', 'Notion'],
] as const

type Posting = {
  title?: string; jobUrl?: string; isListed?: boolean; descriptionPlain?: string
  location?: string; secondaryLocations?: Array<{location?: string}>
  isRemote?: boolean; workplaceType?: string; employmentType?: string; publishedAt?: string
}

function fromPosting(p: Posting, company: string, owner: string): RawJobRow | null {
  if (p.isListed !== true || !p.title || !p.jobUrl || !/^https:\/\/jobs\.ashbyhq\.com\/[a-z0-9_-]+\/[a-z0-9-]+\/?(?:\?.*)?$/i.test(p.jobUrl)) return null
  const title = stripHtml(p.title)
  const location = [p.location, ...(p.secondaryLocations ?? []).map(s => s.location)].filter(Boolean).join(' / ').slice(0,500)
  const posted_date = Number.isFinite(Date.parse(p.publishedAt ?? '')) ? new Date(p.publishedAt!).toISOString() : null
  const description = ''
  const source = 'Direct · ' + company
  const raw_data = { feed: source, direct: true, location, workplace: p.workplaceType || (p.isRemote ? 'Remote' : ''), employment: p.employmentType || '' }
  const job_url = p.jobUrl.split('?')[0]
  const row = {user_id: owner, source, job_url, title, company, location, description, status: 'To Review', discovery_status: 'New', posted_date, raw_data}
  // Keep the archive limited to relevant roles on large global boards.
  if (!reviewByTitle({...row, id:job_url})) return null
  row.description = stripHtml((p.descriptionPlain ?? '').slice(0,20000)).slice(0,16000)
  return reviewByTitle({...row,id:job_url}) ? row : null
}

async function employerJobs(slug: string, company: string, owner: string) {
  const response = await fetch('https://api.ashbyhq.com/posting-api/job-board/' + slug, {
    headers: {Accept: 'application/json'}, signal: AbortSignal.timeout(15000), redirect: 'error'
  })
  if (!response.ok) throw new Error('HTTP ' + response.status)
  const payload = await response.json() as { jobs?: Posting[] }
  if (!Array.isArray(payload.jobs)) throw new Error('unexpected job board response')
  const rows: RawJobRow[] = []
  for (const p of payload.jobs) {
    const row = fromPosting(p, company, owner)
    if (row) rows.push(row)
  }
  return {checked: payload.jobs.length, rows}
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  const unauthorized = requireCronSecret(req)
  if (unauthorized) return unauthorized

  try {
    const USER_ID = Deno.env.get('USER_ID')
    if (!USER_ID) {
      throw new Error('Missing required environment variable: USER_ID (tracker owner for promoted jobs)')
    }
    const supabase = createAdminClient()

    const options = await req.json().catch(() => ({}))
    const preview = options?.preview === true
    // Optional authenticated replay of one recent, exact raw batch after interrupted promotion.
    if (options?.recover_batch) {
      const stamp = String(options.recover_batch)
      const age = Date.now() - Date.parse(stamp)
      if (!Number.isFinite(age) || age < 0 || age > 48*3600000 || !/^\d{4}-\d\d-\d\dT[0-9:.]+Z$/.test(stamp)) return jsonResponse({error:'Invalid batch'},400)
      const {data:batch,error} = await supabase.from('job_raw')
        .select('id,job_url,title,company,description,posted_date,raw_data')
        .eq('user_id',USER_ID).eq('created_at',stamp).neq('source','email').limit(501)
      if(error || !batch?.length || batch.length>500) throw new Error('Invalid or oversized recovery batch')
      const safeRows = batch.filter(r=>!r.raw_data?.phase1_screened_copy)
      if(preview) return jsonResponse({success:true,preview:true,recovered:safeRows.length,
        direct:safeRows.filter(reviewByTitle).map(r=>({company:r.company,title:r.title,location:r.raw_data?.location})),promoted_to_review:0})
      const result = await promoteRawJobs(supabase, USER_ID, safeRows, undefined,'rules',7,'rss')
      return jsonResponse({success:true,recovered:safeRows.length,...result})
    }
    const rssResults = Promise.allSettled(FEEDS.map((feed) => fetchFeed(feed, USER_ID)))
    const rows: RawJobRow[] = []
    const failures: Array<{ feed: string; error: string }> = []
    const boards: Array<{company:string; checked:number; eligible:number}> = []
    // Only two public boards at a time to bound response memory.
    for (let i=0; i<EMPLOYERS.length; i+=2) {
      await Promise.all(EMPLOYERS.slice(i,i+2).map(async ([slug,company]) => {
        try {
          const {checked, rows: hits} = await employerJobs(slug,company,USER_ID)
          boards.push({company,checked,eligible:hits.length})
          rows.push(...hits)
        } catch (err) {
          failures.push({feed: 'Direct · ' + company, error: String(err).match(/HTTP \d{3}/)?.[0] ?? 'fetch_or_parse_error'})
        }
      }))
    }
    const results = await rssResults
    results.forEach((result, i) => {
      if (result.status === 'fulfilled') {
        rows.push(...result.value)
      } else {
        failures.push({ feed: FEEDS[i].name, error: String(result.reason).match(/HTTP \d{3}/)?.[0] ?? 'fetch_or_parse_error' })
        console.error(`Feed failed: ${FEEDS[i].name}:`, failures[failures.length - 1].error)
      }
    })

    // Dedupe within this batch on the same key the table enforces,
    // otherwise a single upsert statement can hit its own duplicates.
    const seen = new Set<string>()
    const uniqueRows = rows.filter((row) => {
      const key = row.job_url
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })

    const feeds_ok = results.filter(x=>x.status==='fulfilled').length
    if (preview) return jsonResponse({success: feeds_ok>0, preview:true, feeds_ok, boards, failures,
      direct: rows.filter(r=>r.raw_data.direct).slice(0,40).map(r=>({company:r.company,title:r.title,location:r.location})),
      inserted_raw:0,promoted_to_review:0})
    // Stage 1: archive everything into job_raw. With ignoreDuplicates the
    // upsert returns only the rows that were actually inserted, which is
    // exactly the set eligible for promotion (no double-promotion across runs).
    let insertedRaw: Array<{ id: string; job_url: string | null; title: string; company: string; description: string | null; posted_date: string | null; raw_data: Record<string, unknown> }> = []
    // A bounded read avoids re-uploading whole feed archives. URL uniqueness remains authoritative.
    const recent = new Set<string>()
    for(let start=0;start<3000;start+=1000){
      const {data,error}=await supabase.from('job_raw').select('job_url').eq('user_id',USER_ID)
        .order('created_at',{ascending:false}).order('id',{ascending:false}).range(start,start+999)
      if(error || !data) break
      for(const rec of data) recent.add(rec.job_url)
      if(data.length<1000) break
    }
    const pending = uniqueRows.filter(row=>!recent.has(row.job_url))
    if (pending.length > 0) {
      const { data, error } = await supabase
        .from('job_raw')
        .upsert(pending, { onConflict: 'job_url', ignoreDuplicates: true })
        .select('id, job_url, title, company, description, posted_date, raw_data')
      if (error) throw new Error(`job_raw upsert failed: ${error.message}`)
      insertedRaw = data ?? []
    }

    // Stages 2-3: filter, LLM-score, dedupe, and promote — shared with
    // ingest-email-jobs so both channels apply identical criteria.
    const OPENAI_API_KEY = Deno.env.get('JOB_SEARCH_AI_ENABLED') === 'true' ? Deno.env.get('OPENAI_API_KEY') : undefined
    const scoringModel = Deno.env.get('AI_SCORING_MODEL') || 'gpt-5.4-nano'
    const scoreThreshold = Number(Deno.env.get('AI_SCORE_THRESHOLD') || '7')
    const promo = await promoteRawJobs(supabase, USER_ID, insertedRaw, OPENAI_API_KEY, scoringModel, scoreThreshold, 'rss')

    const summary = {
      success: feeds_ok + boards.length > 0,
      feeds_ok, boards,
      fetched: rows.length,
      inserted_raw: insertedRaw.length,
      skipped_duplicates: uniqueRows.length - insertedRaw.length,
      ...promo,
      failures,
    }
    console.log('discover-jobs summary:', JSON.stringify(summary))
    return jsonResponse(summary, summary.success ? 200 : 502)
  } catch (error) {
    console.error('Error in discover-jobs function:', error)
    return jsonResponse({ error: error instanceof Error ? error.message : 'Internal server error' }, 500)
  }
})
