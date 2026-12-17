// Supabase Edge Function: daily morning digest email.
// Replaces the retired external daily digest workflow: summarizes jobs
// promoted to the tracker in the last 24h, the application pipeline by status,
// and mail intake health, then emails the summary via Resend.
// Required secrets: CRON_SECRET, USER_ID, RESEND_API_KEY and NOTIFICATION_EMAIL.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { corsHeaders, createAdminClient, jsonResponse, requireCronSecret } from '../_shared/admin.ts'

// Keep this pure function identical in the independently deployed digest bundle.
function screenListing(title: string, description: string | null, posted: string | null, meta: Record<string, unknown> = {}, now = Date.now()) {
  const clean = (s: string) => s.replace(/<[^>]*>|&nbsp;/gi, ' ').replace(/[\u2010-\u2015-]/g, ' ').replace(/\s+/g, ' ').trim()
  const role = clean(title)
  const body = clean(description ?? '')
  const loc = clean(String(meta.location ?? ''))
  const work = clean(String(meta.workplace ?? ''))
  const kind = clean(String(meta.employment ?? ''))
  const text = role + ' ' + body
  const place = loc + ' ' + work + ' ' + role
  const dfw = /\b(dallas|fort worth|dfw|plano|frisco|irving|denton|richardson|addison|lewisville|mckinney|grapevine|arlington,? tx)\b/i.test(place)
  const inUS = /\b(us|usa|united states|texas|tx|nationwide|worldwide|anywhere in the world|north america|americas)\b/i.test(place.replace(/U\.S\./ig,'US'))
  const remote = /^(?:WeWorkRemotely|Remotive|Himalayas)/i.test(String(meta.feed ?? '')) || /\b(remote|work from home|work from anywhere|fully distributed)\b/i.test(place) ||
    /\b(fully remote|100% remote|remote (position|role|job|anywhere|within|across|in the us)|work from anywhere)\b/i.test(body)
  const language = role.match(/\b(Portuguese|French|Spanish|German|Italian|Japanese|Mandarin|Korean|Dutch|Arabic|Hindi)\s+(?:speaking|fluency|required)\b/i) ||
    body.match(/\b(?:fluency in|must (?:be fluent in|speak)|proficiency in) (Portuguese|French|Spanish|German|Italian|Japanese|Mandarin|Korean|Dutch|Arabic|Hindi)\b/i)
  const office = /\b(on ?site|in office|hybrid)\b/i.test(place) && !/\bremote\b/i.test(place)
  const local = /\b(tx|texas)\b/i.test(place)
  const geo = (language ? 'Check ' + language[1] + ' · ' : '') + (dfw ? (remote ? 'DFW · remote' : 'Dallas–Fort Worth') : remote && local ? 'Texas remote' : remote && inUS ? 'Remote · check states' : remote ? 'Remote · check Texas' : 'Check location')
  const months = text.match(/\b(\d{1,2})\s*(?:to\s*(?:\d{1,2})\s*)?\+?\s*months?\s*(?:contract|assignment|engagement|project|term)\b|\b(?:contract|duration|term)\s*(?:of|:|for)?\s*(\d{1,2})\s*\+?\s*months?\b/i)
  const length = months ? Number(months[1] ?? months[2]) : 0
  const long = length >= 3 || /\b(long term contract|year long contract|contract to hire|one year contract|12 month renewable)\b/i.test(text)
  const contract = !!length || long || /contract/i.test(kind) || /\b(contractor|contract role|contract position|job type: contract|fixed term)\b/i.test(text) || /\bcontract\b/i.test(role) && !/\bcontract (management|lifecycle|intelligence|automation)\b/i.test(role)
  const full = /^full ?time$/i.test(kind) || /\b(full ?time|permanent role|permanent position)\b/i.test(text)
  const terms = long ? (length ? length + ' month contract' : 'Longer contract') : contract ? 'Verify contract term' : full ? 'Full time' : 'Verify employment type'
  const hours = (now - Date.parse(posted ?? '')) / 3600000
  const fresh = hours >= 0 && hours <= 72
  const date = fresh ? 'Posted within 72h' : hours >= 0 ? 'Posted ' + Math.floor(hours/24) + 'd ago' : 'Date unverified'
  let block = ''
  const mandatory = /\b(?:must (?:hold|have|possess|be)(?: an?| the)?|requires?(?: an?)?|mandatory:?)\s+(?:active |current |valid |unrestricted )?(?:j\.?d\.?|law degree|admission to the bar|licensed attorney|licensed physician|registered nurse|cpa|ph\.?d\.?|medical license|security clearance|secret clearance|ts\/sci)\b|\b(?:j\.?d\.?|law degree|ph\.?d\.?|cpa|bar admission|medical license|active security clearance|ts\/sci|rn license)\s+(?:is )?(?:strictly )?(?:required|mandatory)\b|\bmust be licensed to practice law\b/i
  const legalText = text.replace(/\bJ\.?D\.?(?=\s|\)|,|$)/gi,'JD')
  const legalLicense = /\b(?:juris doctor(?:ate)?|jd|law degree)\b.{0,150}\b(?:admission to (?:at least one|an? (?:state |us )?|the )? ?bar|admitted to (?:the |a )?(?:state )?bar|active bar membership|member in good standing)\b/i.test(legalText) ||
    /\b(?:juris doctor(?:ate)?(?: \(jd\))?|jd(?: degree)?|bar membership|bar admission|admission to (?:at least one |the |a )?bar) (?:is )?(?:mandatory|required)\b|\b(?:must (?:have|hold|possess)|requires?) (?:a |an )?(?:jd|juris doctor(?:ate)?|law degree|bar membership)\b/i.test(legalText)
  const requiredDegree = /\b(?:must have|requires?|minimum qualification:?) (?:an? )?(?:bachelor'?s?|master'?s?|graduate|advanced) (?:degree )?in (?:computer science|electrical engineering|computer engineering|medicine|nursing|law)\b(?![^.]{0,90}(?:or equivalent|or related|or similar|or comparable|or a related))/i.test(body)
  // Residency restrictions differ from a request to work Eastern or Pacific hours.
  const zoneRestricted = /\b(?:located|based|reside|live|residing|living) (?:only )?(?:in|within) (?:the )?(?:eastern|pacific|mountain) time ?zone\b(?!\s*(?:or|and|\/|,)\s*(?:the )?central)/i.test(body)
  const audit = /\b\d+\+? years (?:of (?:experience )?)?(?:in|with) (?:public accounting|internal audit|sox audit)\b/i.test(body) && /\bsox\b/i.test(body)
  if (mandatory.test(text.replace(/\b(?:not required|no (?:active )?(?:security clearance|JD|CPA|PhD|law degree) required)\b/gi,'')) || audit || requiredDegree || legalLicense || /\b(active (?:secret|top secret) clearance|licensed attorney|board certified physician)\b/i.test(role)) block = 'mandatory credential or specialist background'
  else if (zoneRestricted || /\b(?:excluding|except|not (?:available|open) (?:in|to)|cannot (?:hire|employ) in|excludes)\s+(?:residents of |candidates in )?(?:texas|tx)\b/i.test(text + ' ' + loc) ||
    /\b(?:uk|canada|emea|australia|europe|india|california|new york|nyc|florida|washington state|massachusetts|ca|ny) only\b/i.test(place + ' ' + body) ||
    (!dfw && (/\b(?:must (?:reside|live|be (?:based|located)) in|hybrid in|on site in) (?:san francisco|new york|boston|seattle|chicago|london|austin|california|canada|the uk)\b/i.test(text) ||
    office && (!!loc || /\b(new york|boston|san francisco|nyc|chicago|austin|seattle|houston)\b/i.test(role)) ||
    (!inUS && /\b(london|canada|australia|emea|europe|austria|germany|india|uk|united kingdom|singapore|toronto|sydney|ireland|france|japan|brazil|apac|latam)\b/i.test(place)) ||
    (meta.direct === true && !local && !(/\b(worldwide|global|anywhere)\b/i.test(place) || remote && (inUS || !loc || /^remote$/i.test(loc))))))) block = 'location restriction'
  else if (hours > 504) block = 'older than 21 days'
  else if (/^(?:part ?time|intern|temporary|internship)$/i.test(kind) || /\b(part time|short term|temporary|freelance gig|per task|internship)\b/i.test(role) ||
    /\b(job type: (?:temporary|part time)|paid per task|pay per task|short term contract|[1-8] weeks? (?:contract|assignment)|this is a part time (?:position|role))\b/i.test(body) || (length > 0 && length < 3)) block = 'short or casual work'
  const focus = /\b(ai enablement|ai adoption|ai implementation|ai deployment|legal agentic|legal technology|ai training|digital adoption|ai workflow|imanage|netdocuments|model evaluation)\b/i.test(role)
  const rank = (language ? -20 : 0) + (fresh ? 6 : 0) + (dfw || remote && inUS ? 5 : remote ? 2 : 0) + (long || full && !contract ? 4 : 0) + (focus ? 4 : 0) + (meta.direct === true ? 1 : 0)
  return {block, rank, geo, terms, date, fresh}
}

const MAX_JOBS_LISTED = 5

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function jobLink(role: string, url: string | null): string {
  const label = escapeHtml(role)
  if (!url || !/^https?:\/\//i.test(url)) return label
  try {
    const link = new URL(url)
    if (link.username || link.password || !['https:', 'http:'].includes(link.protocol)) return label
    return '<a href="' + escapeHtml(link.href) + '">' + label + '</a>'
  } catch { return label }
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  const unauthorized = requireCronSecret(req)
  if (unauthorized) return unauthorized

  try {
    const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')
    const NOTIFICATION_EMAIL = Deno.env.get('NOTIFICATION_EMAIL')

    const owner = Deno.env.get('USER_ID')
    if (!owner) throw new Error('Missing USER_ID')
    const supabase = createAdminClient()
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

    const { data: newJobs, error: newJobsError } = await supabase
      .from('job_applications')
      .select('role, company, url, ai_match_score, raw_data, published_date, description, source')
      .eq('status', 'To Review')
      .eq('user_id', owner)
      .gte('created_at', since)
      .order('ai_match_score', { ascending: false, nullsFirst: false }).order('created_at', { ascending: false })
    if (newJobsError) throw new Error(`job_applications query failed: ${newJobsError.message}`)

    const { count: rawCount, error: rawError } = await supabase
      .from('job_raw')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', owner)
      .gte('created_at', since)
    if (rawError) console.error('job_raw count failed:', rawError.message)

    const { data: applications, error: appsError } = await supabase
      .from('job_applications')
      .select('status').eq('user_id', owner)
    if (appsError) throw new Error(`job_applications status query failed: ${appsError.message}`)

    const statusCounts: Record<string, number> = {}
    for (const app of applications ?? []) {
      statusCounts[app.status] = (statusCounts[app.status] ?? 0) + 1
    }

    const { count: held, error: retryError } = await supabase
      .from('email_ingest_retries').select('message_id', { count: 'exact', head: true })
      .eq('user_id', owner).not('quarantined_at', 'is', null)
    const jobs = (newJobs ?? []).filter(j => j.raw_data?.screened_out !== true)
      .map(job => ({...job, check:screenListing(job.role,job.description,job.published_date,{...job.raw_data, feed:job.source})}))
      .filter(job=>!job.check.block)
      .sort((a,b) => b.check.rank - a.check.rank || (b.ai_match_score ?? 0) - (a.ai_match_score ?? 0) ||
        String(b.published_date ?? '').localeCompare(String(a.published_date ?? '')) || a.role.localeCompare(b.role))
    const jobsListed = jobs.slice(0, MAX_JOBS_LISTED)
    const jobItems = jobsListed
      .map((job) =>
        `<li>${jobLink(job.role, job.url)} - ${escapeHtml(job.company)}` +
        (job.ai_match_score == null ? ' (manual review, unscored)' : ` (score ${Number(job.ai_match_score)}/10)`) +
        `<br><small>${escapeHtml([job.check.geo,job.check.terms,job.check.date,job.source].filter(Boolean).join(" · "))}</small></li>`
      )
      .join('\n')
    const moreNote = jobs.length > MAX_JOBS_LISTED
      ? '<h3>Other matches</h3>' + jobs.slice(MAX_JOBS_LISTED,30).map(job =>
        '<p>' + jobLink(job.role,job.url) + ' — ' + escapeHtml(job.company) + '<br><small>' +
        escapeHtml([job.check.geo,job.check.terms,job.check.date,job.source].filter(Boolean).join(' · ')) + '</small></p>').join('') +
        (jobs.length > 30 ? '<p>' + (jobs.length-30) + ' more in the tracker.</p>' : '')
      : ''

    const statusRows = Object.entries(statusCounts)
      .map(([status, count]) => `<tr><td>${escapeHtml(status)}</td><td>${count}</td></tr>`)
      .join('\n')

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
    const html = `
<h2>Job Search Digest - ${today}</h2>
<h3>${jobs.length} new job(s) for review in the last 24h</h3>
<p>${rawError ? 'Feed count unavailable.' : rawCount ? rawCount + ' new listings archived across sources.' : 'No new listings archived. Check discovery logs for failures or duplicates.'}</p>
<p>${retryError ? 'Email retry count unavailable.' : (held ?? 0) + ' email alerts held for review.'} ${Deno.env.get('JOB_SEARCH_AI_ENABLED') === 'true' ? '' : 'Rule-based screening is active. Dates come from sources and may reflect reposts. Confirm requirements and Texas eligibility.'}</p>
${jobs.length ? `<ul>${jobItems}</ul>${moreNote}` : '<p>No new jobs passed screening.</p>'}
<h3>Pipeline</h3>
${statusRows ? `<table border="1" cellpadding="4" cellspacing="0"><tr><th>Status</th><th>Count</th></tr>${statusRows}</table>` : '<p>No applications tracked yet.</p>'}
<p><a href="https://ekazee01-lgtm.github.io/jobsearch/tracker.html">Open the tracker</a></p>
`

    const options = typeof req.json === 'function' ? await req.json().catch(()=>({})) : {}
    if (options?.preview === true) return jsonResponse({success:true, preview:true, email_sent:false,
      new_relevant_jobs:jobs.length, listed:jobs.slice(0,30).map(j=>({company:j.company,role:j.role,geo:j.check.geo,terms:j.check.terms,date:j.check.date})),
      screened_out:(newJobs?.length ?? 0)-jobs.length})
    let emailSent = false
    let skippedReason: string | null = null
    if (!RESEND_API_KEY || !NOTIFICATION_EMAIL) {
      skippedReason = 'Email delivery skipped: RESEND_API_KEY or NOTIFICATION_EMAIL not configured'
      console.warn(skippedReason)
    } else {
      const emailRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: Deno.env.get('DIGEST_FROM_EMAIL') || 'Job Search Digest <onboarding@resend.dev>',
          to: [NOTIFICATION_EMAIL],
          subject: `Job Search Digest ${today}: ${jobs.length} new, ${statusCounts.Interview ?? 0} interviewing`,
          html,
        }),
      })
      if (!emailRes.ok) {
        throw new Error(`Resend API error (${emailRes.status})`)
      }
      emailSent = true
    }

    const summary = {
      success: emailSent,
      new_relevant_jobs: jobs.length,
      raw_fetched_24h: rawCount ?? null,
      status_counts: statusCounts,
      quarantined: held ?? null,
      email_sent: emailSent,
      skipped_reason: skippedReason,
    }
    console.log('daily-digest summary:', JSON.stringify(summary))
    return jsonResponse(summary, emailSent ? 200 : 503)
  } catch (error) {
    console.error('Error in daily-digest function:', error)
    return jsonResponse({ error: error instanceof Error ? error.message : 'Internal server error' }, 500)
  }
})
