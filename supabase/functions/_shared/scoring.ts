// Shared job scoring + promotion, used by discover-jobs (RSS) and
// ingest-email-jobs (Gmail alerts) so both channels apply identical criteria.
// Given normalized raw job rows already inserted into job_raw, this filters,
// LLM-scores (role fit 1-10 + tier), applies the employer bonus, enforces the
// threshold, dedupes, and promotes survivors into job_applications.

import { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'

// --- Keyword pre-filter (search-criteria Section 1, Tier 1 + Tier 2) ---
export const RELEVANT_KEYWORDS = [
  'ai', 'artificial intelligence', 'machine learning', 'llm', 'genai', 'generative ai',
  'rlhf', 'red team', 'model evaluation', 'ai safety', 'ai evaluation', 'prompt',
  'agentic', 'ai workflow', 'ai automation', 'ai ops', 'mcp', 'n8n', 'mlops',
  'ai adoption', 'ai enablement', 'ai implementation', 'ai training', 'ai readiness',
  'ai onboarding', 'ai solutions', 'ai coach', 'digital adoption', 'enablement',
  'trust and safety', 'policy operations', 'ai policy', 'responsible ai', 'ai governance',
  'content moderation', 'ai program', 'ai project', 'ai delivery', 'ai product operations',
  'annotation', 'annotator', 'human feedback', 'model trainer', 'legal ai', 'harvey', 'copilot', 'llms', 'trust & safety',
  'legal tech', 'legal technology', 'legal software', 'legal systems', 'legal system', 'imanage', 'netdocuments',
]

export function matchKeywords(text: string, keywords: string[]): string[] {
  return keywords.filter((kw) => new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text))
}

export function looksNonEnglish(title: string): boolean {
  return /[ãõçáàâéêíóôúüñöäß]/i.test(title) || /\(m\/[wfx]\/[dx]\)/i.test(title)
}

// --- Hard title exclusions (Section 7) ---
const EXCLUDED_TITLE_PATTERNS = [
  /\bsoftware\s+engineer\b/i, /\bdata\s+scientist\b/i, /\bml\s+engineer\b/i,
  /\bmachine\s+learning\s+engineer\b/i, /\bresearch\s+scientist\b/i,
  /\bdata\s+engineer\b/i, /\bback[\s-]?end\s+engineer\b/i, /\bfront[\s-]?end\s+engineer\b/i,
  /\bfull[\s-]?stack\b/i, /\bdevops\b/i,
]
const EXCLUDED_PROFESSION_PATTERNS = [
  /\battorney\b/i, /\bparalegal\b/i, /\bnurse\b/i, /\bphysician\b/i,
  /\bpharmacist\b/i, /\baccountant\b/i, /\bcpa\b/i,
]
export function isExcludedTitle(title: string): boolean {
  const aiEngineerException = /\bai\s+(implementation|enablement)\s+engineer\b/i.test(title)
  if (!aiEngineerException && EXCLUDED_TITLE_PATTERNS.some((re) => re.test(title))) return true
  if (EXCLUDED_PROFESSION_PATTERNS.some((re) => re.test(title))) return true
  if (/\banalyst\b/i.test(title) && !/\bai\b|artificial intelligence|model evaluation|rlhf|\bllms?\b|genai/i.test(title)) return true
  return false
}

// --- Employer bonus (Section 2) ---
const FRONTIER_LABS = [
  'anthropic', 'openai', 'deepmind', 'google labs', 'meta ai', 'xai', 'grok',
  'microsoft ai', 'azure ai', 'copilot', 'bedrock', 'aws ai', 'amazon', 'apple',
  'cohere', 'mistral', 'inflection ai', 'adept', 'runway', 'stability ai', 'hugging face',
]
const AI_FORWARD = [
  'scale ai', 'outlier', 'surge ai', 'invisible', 'dataannotation', 'accenture',
  'quantumblack', 'mckinsey', 'bcg x', 'boston consulting', 'deloitte', 'watson',
  'ibm consulting', 'salesforce', 'einstein', 'servicenow', 'workday', 'sap ai',
]
const LEGAL_AI = [
  'harvey', 'casetext', 'thomson reuters', 'ironclad', 'lexisnexis', 'relativity',
  'contractpodai', 'luminance', 'spellbook',
]
export function employerBonus(company: string): { bonus: number; flag: boolean; group: string | null } {
  const c = company.toLowerCase()
  if (FRONTIER_LABS.some((e) => c.includes(e))) return { bonus: 2, flag: true, group: 'frontier-lab' }
  if (AI_FORWARD.some((e) => c.includes(e))) return { bonus: 1, flag: true, group: 'ai-forward' }
  if (LEGAL_AI.some((e) => c.includes(e))) return { bonus: 1, flag: true, group: 'legal-ai' }
  return { bonus: 0, flag: false, group: null }
}

export const FALLBACK_PROFILE = `CANDIDATE PROFILE SUMMARY:
- 12+ years enterprise technology deployment and enablement; hands-on RLHF
  evaluation, rubric design, adversarial prompting (Outlier/Scale AI); agentic
  workflow design (Claude, n8n, MCP, Supabase); production AI deployment.
- Not an engineer (BS Biology); targets AI-native operational/enablement roles,
  not software-engineering or ML-research roles.
- Located Dallas-Fort Worth; open to remote/hybrid/travel.`

export interface LlmVerdict {
  score: number
  reason: string
  tier: string
}

export function parseScoreVerdicts(content: string, candidateCount: number): Map<number, LlmVerdict> | null {
  let parsed: { scores?: Array<{ i: number; score: number; reason: string; tier?: string }> }
  try {
    parsed = JSON.parse(content)
  } catch {
    console.error('LLM scoring returned invalid JSON')
    return null
  }
  if (!Array.isArray(parsed.scores) || parsed.scores.length !== candidateCount) {
    console.error(`LLM scoring returned ${parsed.scores?.length ?? 'no'} verdicts for ${candidateCount} candidates`)
    return null
  }

  const verdicts = new Map<number, LlmVerdict>()
  for (const s of parsed.scores) {
    if (!Number.isInteger(s.i) || s.i < 0 || s.i >= candidateCount || !Number.isFinite(s.score) || verdicts.has(s.i)) {
      console.error('LLM scoring returned an invalid or duplicate candidate index')
      return null
    }
    verdicts.set(s.i, {
      score: Math.max(1, Math.min(10, Math.round(s.score))),
      reason: String(s.reason ?? '').slice(0, 500),
      tier: ['1', '2'].includes(String(s.tier)) ? String(s.tier) : '0',
    })
  }
  return verdicts.size === candidateCount ? verdicts : null
}

export async function scoreWithLlm(
  candidates: Array<{ title: string; company: string; description: string | null }>,
  apiKey: string,
  model: string,
  profileText: string,
): Promise<Map<number, LlmVerdict> | null> {
  const items = candidates.map((c, i) => ({ i, title: c.title, company: c.company, description: (c.description ?? '').slice(0, 1500) }))
  const body: Record<string, unknown> = {
    model,
    messages: [{
      role: 'user',
      content: `You are a job relevance scorer for a specific candidate.

${profileText}

Score each posting 1-10 for ROLE FIT only (ignore employer prestige — an
employer bonus is applied separately). Use these bands:
- 9-10: role explicitly requires RLHF/model evaluation, rubric design, red
  teaming, adversarial testing, AI workflow/agentic design, or AI adoption at
  scale, and requires NO PhD or engineering degree.
- 7-8: a target family below, no PhD/ML-engineering degree required, work
  involves evaluation, enablement, workflow, operations, or adoption.
- 5-6: AI-adjacent but requires heavy engineering/coding, OR legal tech with no
  AI component.
- 3-4: traditional IT/help desk with no AI, gig/task-based annotation, or
  requires an active law/medical/CPA license.
- 1-2: requires PhD/ML-engineering degree or 5+ years software engineering;
  pure software dev, data science, or ML research; salary stated below $80k; or
  on-site outside Dallas-Fort Worth with no remote option.
Score 1 if it requires security clearance, a JD/law degree, nursing/medical
license, or is gig/1099 task-based annotation work.

Target families and tier: Tier 1 = AI Quality/Red Team/Evaluation; Prompt
Operations/AI Workflow; Learning & Enablement/AI Adoption; Trust & Safety/Policy;
AI Program/Project Management. Tier 2 = expert AI Trainer/Annotator (ONLY if
W-2 or a named 3+ month contract — gig/task work is Tier 0) and Legal AI/
Enterprise AI. Set "tier" to "1", "2", or "0".

Return ONLY this JSON object: {"scores":[{"i":<index>,"score":<1-10>,"reason":"<one sentence>","tier":"0|1|2"}]}
Include every item exactly once.

Job postings:
${JSON.stringify(items)}`,
    }],
    response_format: { type: 'json_object' },
    max_completion_tokens: 8000,
  }
  // GPT-5.4's lowest reasoning tier is 'none' (renamed from the original GPT-5
  // 'minimal'). Other GPT-5.x minors disagree on the enum (e.g. 5.1 rejects
  // 'minimal'), so only set it for the model we target and omit it for other
  // GPT-5 variants — an unset value uses the model default and never 400s.
  // Non-GPT-5 models (e.g. gpt-4o-mini) still take temperature.
  if (model.startsWith('gpt-5.4')) body.reasoning_effort = 'none'
  else if (!model.startsWith('gpt-5')) body.temperature = 0

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 45_000)
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!res.ok) {
      console.error(`LLM scoring failed: HTTP ${res.status}`)
      return null
    }
    const result = await res.json()
    const content = result.choices?.[0]?.message?.content ?? ''
    if (result.choices?.[0]?.finish_reason === 'length') {
      console.error('LLM scoring response was truncated')
      return null
    }
    return parseScoreVerdicts(content, candidates.length)
  } catch (err) {
    console.error('LLM scoring error:', err)
    return null
  } finally {
    clearTimeout(timer)
  }
}

// Normalized key for soft company+role dedup: lowercase, drop common company
// suffixes (Inc/LLC/Ltd/Corp/Co) and punctuation, collapse whitespace. Catches
// "Deepgram" vs "Deepgram, Inc.".
function dedupKey(company: string, role: string): string {
  const norm = (s: string) =>
    s.toLowerCase()
      .replace(/[.,]/g, ' ')
      .replace(/\b(inc|llc|ltd|corp|corporation|co|gmbh|sa|plc)\b/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
  return `${norm(company)}|${norm(role)}`
}

export interface RawJobLite {
  id: string
  job_url: string | null
  title: string
  company: string
  description: string | null
  posted_date: string | null
  raw_data: Record<string, unknown>
}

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

// Explicit manual-review lane. No numeric AI score is assigned.
export function reviewByTitle(row: RawJobLite): boolean {
  const t = row.title.replace(/[-–—/]/g, ' ')
  if (/\b(in (london|canada|australia|india|germany|uk)|uk only|canada only|australia only|emea only)\b/i.test(t)) return false
  if (!row.company.trim() || /^unknown$/i.test(row.company) || isExcludedTitle(t)) return false
  if (/\b(medical physicist|tax|accounting|auditing|actuary|ngspice|intern(ship)?|commission only|gig|developer|account executive|per task|sales representative)\b/i.test(t)) return false
  const ai = /\b(ai|artificial intelligence|genai|llms?|generative ai|agentic|rlhf|copilot)\b/i.test(t)
  const work = /\b(adoption|enablement|implementation|delivery|deployment|training|trainer|coach|consultant|consulting|operations|program|project|quality|evaluation|evaluator|governance|red team|workflow|automation|safety|strategist|strategy|prompt|onboarding)\b/i.test(t)
  const targeted = row.raw_data?.direct === true && /\b(implementation|technical adoption|customer education|customer enablement|customer training|customer onboarding|deployment manager|deployment strategist|solutions consultant|automation strategist|technical enablement|learning and development)\b/i.test(t)
  const legalCS = /^(Harvey|Legora|Ironclad)$/i.test(row.company) && /\bcustomer success manager\b/i.test(t)
  const wanted = legalCS || targeted || (ai && work) || /\b(model evaluation|rlhf|digital adoption|trust (and|&) safety|prompt engineer|n8n|legal (tech(nology)?|software|systems?) (training|trainer|implementation|consultant)|imanage|netdocuments)\b/i.test(t)
  return wanted && !screenListing(row.title, row.description, row.posted_date, row.raw_data).block
}

export interface PromoteResult {
  keyword_filtered_out: number
  heuristic_filtered_out: number
  llm_scoring: string
  scoring_failed: boolean
  duplicates_skipped: number
  promoted_to_review: number
}

// Filter -> score -> dedupe -> promote a set of freshly-inserted job_raw rows.
export async function promoteRawJobs(
  supabase: SupabaseClient,
  userId: string,
  insertedRaw: RawJobLite[],
  openaiApiKey: string | undefined,
  scoringModel: string,
  scoreThreshold: number,
  sourceLabel: string,
): Promise<PromoteResult> {
  // Keyword pre-filter
  const keywordPassed = openaiApiKey ? insertedRaw
    .map((row) => ({ row, matched: matchKeywords(`${row.title} ${row.description ?? ''}`, RELEVANT_KEYWORDS) }))
    .filter(({ row, matched }) => matched.length > 0 || reviewByTitle(row))
    : insertedRaw.filter(reviewByTitle).map(row => ({row, matched:matchKeywords(row.title, RELEVANT_KEYWORDS)}))

  // Noise + hard-exclusion heuristics
  const candidates = keywordPassed.filter(({ row, matched }) => {
    if (openaiApiKey && screenListing(row.title, row.description, row.posted_date, row.raw_data).block) return false
    if (looksNonEnglish(row.title)) return false
    if (isExcludedTitle(row.title)) return false
    if (row.company === 'Unknown' && matched.length < 2) return false
    return true
  })

  // Dedup vs jobs already in the tracker by normalized company+role BEFORE
  // scoring, so a retry (where job_raw rows already exist) and already-promoted
  // jobs aren't re-scored. URLs differ across channels (Indeed uses tracking
  // redirects), so URL dedup alone misses these. Best-effort: a rare concurrent
  // run could still slip one through (no DB constraint, since company+role isn't
  // strictly unique); the job_url unique index is the hard guarantee, and a
  // duplicate card is user-deletable.
  let duplicatesSkipped = 0
  let freshCandidates = candidates
  {
    const { data: existing, error: lookupError } = await supabase
      .from('job_applications').select('company, role').eq('user_id', userId)
    if (lookupError) throw new Error("Duplicate check failed")
    const seen = new Set((existing ?? []).map((e) => dedupKey(e.company ?? '', e.role ?? '')))
    freshCandidates = candidates.filter(({ row }) => {
      const key = dedupKey(row.company, row.title)
      if (seen.has(key)) { duplicatesSkipped++; return false }
      seen.add(key)
      return true
    })
  }

  // Candidate scoring profile (DB-injected; comp targets live there)
  const { data: scoringProfileRow } = await supabase
    .from('resume_versions').select('resume_md')
    .eq('user_id', userId).eq('label', 'Scoring Profile').single()
  const profileText = scoringProfileRow?.resume_md?.trim() || FALLBACK_PROFILE

  let verdicts: Map<number, LlmVerdict> | null = null
  if (openaiApiKey && freshCandidates.length > 0) {
    verdicts = await scoreWithLlm(freshCandidates.map(({ row }) => row), openaiApiKey, scoringModel, profileText)
  }
  // True scoring outage (not "no key" / "nothing to score"). Callers may choose
  // to retry rather than acknowledge, so a transient failure doesn't reject a
  // strong role via the weaker keyword fallback and lose it.
  const scoringFailed = !!openaiApiKey && freshCandidates.length > 0 && verdicts === null

  const promotable = freshCandidates
    .map(({ row, matched }, i) => {
      const verdict = verdicts?.get(i) ?? null
      const base = verdict?.score ?? 0
      const tier = verdict?.tier ?? '0'
      const emp = employerBonus(row.company)
      const bonusApplies = emp.flag && (tier === '1' || tier === '2')
      const bonus = bonusApplies ? emp.bonus : 0
      const score = Math.min(10, base + bonus)
      const screen = screenListing(row.title, row.description, row.posted_date, row.raw_data)
      const reason = verdict
        ? `${scoringModel} (tier ${tier}${bonusApplies ? `, +${bonus} ${emp.group}` : ''}): ${verdict.reason}`
        : 'Manual review · ' + [screen.geo, screen.terms, screen.date].join(' · ')
      return { row, matched, score: verdict ? score : null, reason, tier, employer: { ...emp, bonusApplies } }
    })
    .filter(({ row, score }) => score === null ? reviewByTitle(row) : score >= scoreThreshold)

  let promoted = 0
  if (promotable.length > 0) {
    const stamp = new Date().toISOString()
    const applications = promotable.map(({ row, matched, score, reason, tier, employer }) => ({
      user_id: userId,
      company: row.company,
      role: row.title,
      url: row.job_url,
      description: row.description,
      source: (row.raw_data as { feed?: string }).feed ?? sourceLabel,
      published_date: row.posted_date,
      status: 'To Review',
      application_status: 'discovered',
      ai_match_score: score,
      score_reason: reason,
      ai_reasoning: reason,
      raw_data: {
        source_job_id: row.id,
        screening_version: 2,
        feed: row.raw_data?.feed ?? sourceLabel,
        location: row.raw_data?.location ?? null,
        workplace: row.raw_data?.workplace ?? null,
        employment: row.raw_data?.employment ?? null,
        direct: row.raw_data?.direct === true,
        matched_keywords: matched,
        tier,
        employer_group: employer.group,
        employer_bonus_applied: employer.bonusApplies,
        ingested_at: stamp,
      },
    }))
    const { data, error } = await supabase
      .from('job_applications')
      .upsert(applications, { onConflict: 'url', ignoreDuplicates: true })
      .select('id')
    if (error) throw new Error(`job_applications promotion failed: ${error.message}`)
    promoted = data?.length ?? 0
  }

  return {
    keyword_filtered_out: insertedRaw.length - keywordPassed.length,
    heuristic_filtered_out: keywordPassed.length - candidates.length,
    llm_scoring: verdicts === null ? 'title-rules' : scoringModel,
    scoring_failed: scoringFailed,
    duplicates_skipped: duplicatesSkipped,
    promoted_to_review: promoted,
  }
}
