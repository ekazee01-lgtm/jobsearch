import {readFileSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
import assert from 'node:assert/strict'
const getSource = path => readFileSync('supabase/functions/' + path,'utf8')
const files = { scoring: getSource('_shared/scoring.ts'), digest: getSource('daily-digest/index.ts'),
  mail: getSource('ingest-email-jobs/index.ts'), rss: getSource('discover-jobs/index.ts'),
  replies: getSource('ingest-application-replies/index.ts') }
const compile=(key,extra='')=>new Function('serve','Deno','createAdminClient','requireCronSecret','jsonResponse','fetch','promoteRawJobs','reviewByTitle',stripTypeScriptTypes(files[key].replace(/^import .*$/mg,'').replace(/^export /mg,''))+extra)
let scored=[]
const model=compile('scoring',';return {promoteRawJobs,reviewByTitle}')()
const titles=['Senior AI Implementation Consultant','Model Evaluation Analyst','Legal Technology Trainer','LLM Evaluator','Digital Adoption Specialist','AI Trainer','AI Software Engineer','Registered Nurse AI Trainer','AI Account Executive','Customer Support','AI Training Intern','AI Enablement Consultant','AI Trainer']
let rows=titles.map((title,i)=>({title,id:''+i,job_url:'https://example.org/'+i,raw_data:{},company:i===11?'Unknown':'Co',description:'ai genai n8n agentic llm prompt machine learning ai adoption'}))
const mock={from(table){return {select(){return this},eq(){return this},single(){return {data:null}},upsert(a){scored=a;return {select:()=>({data:a})}},data:[]}}}
let r=await model.promoteRawJobs(mock,'uid',rows,undefined,'none',7,'rss')
assert.deepEqual(scored.map(x=>x.role),titles.slice(0,6))
assert(scored.every(x=>x.ai_match_score===null && x.status==='To Review'))
assert.equal(r.duplicates_skipped,1)
assert.equal(model.reviewByTitle({...rows[0],posted_date:'2025-01-01'}),false)
let app,mailbody,env={USER_ID:'user',RESEND_API_KEY:'sample',NOTIFICATION_EMAIL:'sample@example.org'}
const calls=[]
const db={from(name){return {select(s){calls.push([name,s]);return this},eq(k,v){if(k==='user_id'){assert.equal(v,'user'); calls.at(-1).push(v)}return this},gte(){return this},order(){return this},not(){return this},count:23,data:rows.map((j,i)=>({role:j.title+'<script>',company:'a&b',url:['javascript:bad','email://x','https://example.org/link'][i],ai_match_score:i===0?7:null,status:'To Review'}))}}}
const run=key=>compile(key,';return '+(key==='mail'?'parseIndeed':'true'))(fn=>app=fn,{env:{get:k=>env[k]}},()=>db,()=>null,(x,status=200)=>({...x,status}),async(url,opt)=>{assert.equal(url,'https://api.resend.com/emails');mailbody=JSON.parse(opt.body);return {ok:true}},model.promoteRawJobs)
const parse=run('mail')
const mail={from:'Indeed <donotreply@match.indeed.com>',subject:'AI Trainer @ Example',body:'Hi,\r\n\r\nAI Trainer\r\nExample\r\nRemote\r\nJob type: Full-time\r\nView job: https://cts.indeed.com/v3/sample\r\n'}
assert.equal(parse(mail).location,'Remote')
for(const v of [{from:'foo@example.org'},{subject:'AI Trainer @ Other'},{body:mail.body.repeat(2)},{body:mail.body.replace('.com/','.com.evil/')}])assert.equal(parse({...mail,...v}),null)
const p=await app({json:async()=>({emails:[mail],preview:true})})
assert.equal(p.parsed,1); assert.equal(p.recorded,0);assert.equal(calls.length,0)
const parseTitle=compile('rss',';return splitTitle')(()=>{})
run('digest')
let result=await app({})
assert.equal(result.status,200)
assert.equal(calls.length,4);assert(calls.every(call=>call[2]==='user'))
assert(!/javascript:|email:\/\/|<script>|None scheduled|% match/.test(mailbody.html))
assert(mailbody.html.includes('https://example.org/link'));assert(mailbody.html.includes('7/10'));assert(mailbody.html.includes('unscored'));assert.equal(mailbody.html.split('<li>').length,6)
delete env.RESEND_API_KEY;assert.equal((await app({})).status,503)
console.log('PASS | title rules, stale and duplicate rejection, no synthetic score, Indeed parsing and rejection, preview without writes, digest isolation, links, cap, skipped delivery')
for (const title of ['Medical Physicist, Healthcare AI Governance','French Tax, Accounting \u0026 Auditing Specialist (SME) - AI Evaluator','Remote AI Implementation Specialist in London','Ngspice Specialist - AI Trainer']) assert(!model.reviewByTitle({...rows[0],title}))
for (const [s,title,company] of [
 ['Example Inc hiring AI Enablement Manager • Remote ( Work from Home ) | Himalayas','AI Enablement Manager','Example Inc'],
 ['Sr. Digital Product Mgr - Data Products & AI Enablement - Remote at Example Group','Sr. Digital Product Mgr - Data Products & AI Enablement - Remote','Example Group'],
 ['Director, Commercial Data & AI Enablement at Example Labs - DailyRemote','Director, Commercial Data & AI Enablement','Example Labs']]){
 const parsed=parseTitle(s,'plain')
 assert.deepEqual(parsed,{title,company});assert(model.reviewByTitle({...rows[0],...parsed}))
}
console.log('PASS | employer extraction, three review leads and four exclusions')
assert.equal(parseTitle('Sample AI Is Hiring a Senior Engineer for AI Governance - Trade News','plain').company,'Unknown')
assert.equal(parseTitle('&lt;strong&gt;Training&lt;/strong&gt; at Co','plain').title,'Training')
console.log('PASS | news headline and encoded markup')
const replyLib = getSource('_shared/application-replies.ts')
const replyText = replyLib+'\n'+files.replies.replace(/^import [^]*?from '[^']+'$/mg,'')
const replyCode = stripTypeScriptTypes(replyText.replace(/^export /mg,''))
const events=[]
const fakeDb={from(){return {select(){return this},eq(){return this},in(){return this},order(){return this},not(){return this},data:[]}},rpc:async (name,p)=>{events.push({name,p});return {data:[{created:true}]}}}
new Function('serve','Deno','createAdminClient','requireCronSecret','jsonResponse','fetch',replyCode)(fn=>app=fn,{env:{get:k=>env[k]}},()=>fakeDb,()=>null,x=>x,()=>{throw Error('unexpected model call')})
const employer={id:'test',from:'Hiring <hr@example.org>',subject:'Interview tomorrow',body:'Hello'}
const alert={id:'alert',from:'Indeed <donotreply@match.indeed.com>',subject:'Role @ Company'}
const previewTest=await app({json:async()=>({preview:true,emails:[alert,employer,employer]})})
assert.equal(events.length,0);assert.equal(previewTest.alerts_skipped,1);assert.equal(previewTest.manual_review,1)
const queueTest=await app({json:async()=>({emails:[alert,employer,employer]})})
assert.equal(events.length,1);assert.equal(events[0].name,'record_application_reply');assert.equal(events[0].p.p_proposed_status,null)
assert.equal(events[0].p.p_classification_confidence,0);assert.equal(queueTest.outward_actions,0);assert.equal(queueTest.status_changes,0)
console.log('PASS | employer review queue, alert exclusion, no proposed status or outbound action')
const screen=compile('scoring',';return screenListing')()
const digestScreen=compile('digest',';return screenListing')(()=>{})
assert.equal(String(screen),String(digestScreen))
const job='AI Enablement Manager',now=Date.now()
const ago=h=>new Date(now-h*3600000).toISOString()
const classify=(desc,meta={},age=12)=>screen(job,desc,ago(age),meta,now)
for (let x of ['JD required','Must hold a valid CPA','PhD is required', '6+ years in public accounting and/or internal audit, including leading SOX workstreams','Must be based in London','This is a part-time role','2-month contract','Pay per task','Excluding Texas']) assert(classify(x).block,x)
for(let x of ['PhD preferred','JD not required','No security clearance required','CPA is a plus','Bachelor’s degree preferred','6 month contract','Full-time remote role']) assert(!classify(x).block,x)
assert(classify('',{location:'Canada',workplace:'Remote',direct:true}).block)
assert(classify('',{location:'New York',workplace:'Hybrid',direct:true}).block)
assert(!classify('',{location:'Dallas, TX',workplace:'Hybrid',direct:true}).block)
assert.equal(classify('',{},72).fresh,true)
assert.equal(classify('',{},72.01).fresh,false)
assert(classify('',{},505).block)
assert.equal(screen(job,'',null).fresh,false)
assert(classify('Full time').rank>classify('Contract role').rank)
assert(classify('3 month contract').rank>classify('Contract role').rank)
assert(classify('',{location:'Dallas, TX'}).rank>classify('').rank)
assert(classify('',{location:'Remote US'}).rank>classify('Remote').rank)
const board=compile('rss',';return fromPosting')(()=>{},null,null,null,null,null,null,model.reviewByTitle)
const sample={title:'Implementation Consultant',jobUrl:'https://jobs.ashbyhq.com/harvey/123',location:'Dallas, TX',workplaceType:'Hybrid',isListed:true,publishedAt:ago(5),employmentType:'FullTime'}
assert(board(sample,'Harvey','uid'))
for(let fields of [{isListed:false},{jobUrl:'https://example.org'},{location:'Paris'},{employmentType:'PartTime'},{descriptionPlain:'JD required'},{publishedAt:ago(510)}])assert(!board({...sample,...fields},'Harvey','uid'))
console.log('PASS | credential exceptions, audit, locations, contracts, 72-hour cutoff, date unknown, board allowlist and parity')
assert(classify("Must have a bachelor's degree in computer science").block)
assert(!classify("Must have a bachelor's degree in computer science or equivalent experience").block)
assert(!classify("Master's degree preferred").block)
assert(screen('Manager (Portuguese Speaking)','',null).geo.includes('Portuguese'))
assert(classify('Must speak French').rank<classify('').rank)
console.log('PASS | specialist degree, equivalent experience and language review')
assert(classify('Located in the Eastern Time zone (ET)').block)
assert(!classify('Must be able to work Eastern time zone hours').block)
assert(!classify('Based in Eastern or Central time zones').block)
assert.equal(classify('',{feed:'WeWorkRemotely – Other'}).geo,'Remote · check Texas')
assert.equal(classify('Must have professional working proficiency in Portuguese').geo,'Check Portuguese · Check location')
console.log('PASS | timezone residency versus availability, remote source tags')
let recover
const recoveryDb={from(t){if(t!=='job_raw')return mock.from(t);return {select(){return this},eq(){return this},neq(){return this},limit(){return {data:[rows[0],rows[6],{...rows[2],raw_data:{phase1_screened_copy:true}}]}}}}}
compile('rss')(fn=>recover=fn,{env:{get:k=>env[k]}},()=>recoveryDb,()=>null,(x,status=200)=>({...x,status}),()=>{throw Error('external call in replay')},model.promoteRawJobs,model.reviewByTitle)
const recovery=await recover({json:async()=>({recover_batch:ago(1),preview:true})})
assert.equal(recovery.recovered,2);assert.equal(recovery.direct.length,1);assert.equal(recovery.promoted_to_review,0)
assert.equal((await recover({json:async()=>({recover_batch:ago(55)})})).status,400)
assert.equal((await recover({json:async()=>({recover_batch:ago(1)})})).promoted_to_review,1)
console.log('PASS | narrow interrupted batch recovery and archive exclusions')
for(const txt of ['Juris Doctor (J.D.) from an accredited law school or equivalent foreign law degree, and admission to at least one bar','J.D. required','Must hold a Juris Doctor degree','Admission to the bar mandatory','Juris Doctorate required'])assert(classify(txt).block,txt)
for(const txt of ['JD preferred','J.D. not required','Juris Doctor a plus','Experience working with licensed attorneys'])assert(!classify(txt).block,txt)
console.log('PASS | compulsory legal qualifications including bar admission versus preferences')
