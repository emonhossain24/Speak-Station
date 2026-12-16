import {protectMutation,RequestBoundaryError,PRIVATE_HEADERS} from '../../lib/request-security';
import {issueReceipt,readReceipt,receiptResult,type PracticeReceipt} from '../../lib/practice-receipts';
import {summarizeSpeakingParts} from '../../lib/part-scores';
import {buildSpeakingBooks} from '../../lib/speaking-books';
import {readContent,contentSchema,estimatedBand,stageQuestions} from '../../lib/content';
import {env} from 'cloudflare:workers';
import {getChatGPTUser} from '../../chatgpt-auth';
import {isVerifiedGoogleOwner} from '../../lib/owner-access';
import {questions,byId,dailyQuestions,examQuestions,type Question} from '../../lib/questions';
import {nextStage,streak} from '../../lib/learning';
import {WEEKLY_PASS_BAND,weeklyGate,cooldownUntil,passedTest} from '../../lib/weekly-policy';
import {eligibility,PRACTICE_INTERVAL_MS,PRACTICE_DAY_MS,TEST_INTERVAL_MS,type SessionRow,type ModuleRow} from '../../lib/session-policy';
import {assess} from '../../lib/assessment';
import {assessSpeakingPart,type PartAnswer} from '../../lib/part-assessment';
import {transcribeAudio,validAudio,audioMime} from '../../lib/transcription';
import {z} from 'zod';
import {assessmentFailureMessage,ProviderFailure} from '../../lib/provider-errors';
import {aiConfiguration,connectionStatus,encryptCredential,listGeminiModels,validateCredentialEncryptionKey} from '../../lib/integration';
export const dynamic='force-dynamic';
const E=()=>env as any;
const receiptSecret=()=>String(E().PRACTICE_RECEIPT_SECRET||E().CREDENTIAL_ENCRYPTION_KEY||'');
const proof=(value:unknown,userId:string)=>readReceipt(value,receiptSecret(),userId);
const response=(v:any,status=200)=>Response.json(v,{status,headers:{...PRIVATE_HEADERS,'X-Speak-Station-API':'integration-errors-v3'}});
const fail=(msg:string,status=400)=>response({error:msg},status);
const safeError=(error:unknown)=>{
 const message=error instanceof Error?error.message:String(error);
 const secrets=['GEMINI_API_KEY','OPENAI_API_KEY','CREDENTIAL_ENCRYPTION_KEY','AUTH_SECRET','GOOGLE_CLIENT_SECRET'].map(key=>String(E()[key]||'')).filter(value=>value.length>=8);
 return {name:error instanceof Error?error.name:'UnknownError',message:secrets.reduce((value,secret)=>value.split(secret).join('[redacted]'),message).slice(0,1000)};
};
const now=()=>new Date().toISOString();
function db(){if(!E().DB)throw new Error('STORAGE_UNAVAILABLE');return E().DB as D1Database;}
const parse=(s:any,fallback:any=null)=>{try{return JSON.parse(s)}catch{return fallback}};
async function rows(sql:string,...args:any[]){return (await db().prepare(sql).bind(...args).all()).results as any[];}
async function execute(sql:string,...args:any[]){return db().prepare(sql).bind(...args).run();}
async function runWithGeminiModelFallback<T>(config:any,task:(active:any)=>Promise<T>):Promise<{value:T;config:any;modelRefreshed:boolean}>{
 let candidates=[String(config.AI_MODEL||''),...(Array.isArray(config.AI_FALLBACK_MODELS)?config.AI_FALLBACK_MODELS:[])].filter((model,index,array)=>model&&array.indexOf(model)===index);
 const attempted=new Set<string>();
 let lastError:unknown;
 let refreshed=false;
 let availableModels:string[]=[];
 const retryable=(error:unknown)=>error instanceof ProviderFailure&&[400,403,404,429,500,502,503,504].includes(error.httpStatus);
 const saveWorkingModel=async(model:string,available:string[])=>{
  try{
   const storedRows=await rows("SELECT value FROM settings WHERE key='gemini_connection'");
   if(storedRows[0]){
    const stored=JSON.parse(storedRows[0].value);
    stored.model=model;
    stored.models=availableModels.length?availableModels:(available.length?available:[model]);
    stored.fallbackModels=stored.models.filter((item:string)=>item!==model);
    stored.checkedAt=now();
    await execute("UPDATE settings SET value=? WHERE key='gemini_connection'",JSON.stringify(stored));
   }
  }catch(saveError){console.error('[Speak Station model fallback persistence failed]',safeError(saveError));}
 };
 const tryCandidates=async():Promise<{value:T;config:any;modelRefreshed:boolean}|null>=>{
  for(const model of candidates){
   if(attempted.has(model))continue;
   attempted.add(model);
   const active={...config,AI_MODEL:model};
   try{
    const value=await task(active);
    if(attempted.size>1||model!==String(config.AI_MODEL||''))await saveWorkingModel(model,candidates);
    return {value,config:active,modelRefreshed:model!==String(config.AI_MODEL||'')};
   }catch(error){
    lastError=error;
    if(!retryable(error))throw error;
   }
  }
  return null;
 };
 // Use the saved/explicit model first. If no fallback list exists, discover
 // supported models before the first request so a stale primary can recover.
 if(config.GEMINI_API_KEY&&candidates.length<=1){
  try{availableModels=await listGeminiModels(config.GEMINI_API_KEY);candidates=[...new Set([...candidates,...availableModels])];refreshed=true;}
  catch(error){if(!candidates.length)throw error;console.error('[Speak Station Gemini model discovery failed]',safeError(error));}
 }
 if(!candidates.length)throw new Error('No Gemini text-generation model is configured or available for this API key. Refresh the model list in AI Connection & Diagnostics.');
 const first=await tryCandidates();
 if(first)return first;
 // Saved fallback names can also become stale. Refresh from the exact key once,
 // then try every newly available model that has not already been attempted.
 if(config.GEMINI_API_KEY&&!refreshed){
  try{
   availableModels=await listGeminiModels(config.GEMINI_API_KEY);
   refreshed=true;
   candidates=[...new Set([...candidates,...availableModels])];
   const recovered=await tryCandidates();
   if(recovered)return {...recovered,modelRefreshed:true};
  }catch(error){
   if(!retryable(error))throw error;
   lastError=error;
  }
 }
 throw lastError instanceof Error?lastError:new Error('No compatible Gemini model is available.');
}
async function allQuestions(){const changes=await rows('SELECT * FROM question_overrides');const map=new Map(questions.map(q=>[q.id,q]));for(const c of changes){if(c.archived)map.delete(c.id);else map.set(c.id,parse(c.data));}return [...map.values()];}

function compactIssueCounts(feedback:any){
 const issues={grammar:0,vocabulary:0,pronunciation:0,fluency:0,spelling:0,ideas:0};
 for(const item of (feedback.corrections||[]).slice(0,40)){
  const category=String(item.category||'').toLowerCase();
  if(/spelling|orthograph/.test(category)){// Spoken audio cannot establish written spelling: avoid false claims.
   continue;
  }
  if(/pronunci|sound|stress|intonation/.test(category))issues.pronunciation++;
  else if(/fluency|coheren|hesita|repetit/.test(category))issues.fluency++;
  else if(/vocab|lexical|word choice|collocat/.test(category))issues.vocabulary++;
  else issues.grammar++;
 }
 issues.vocabulary+=Math.min(15,(feedback.vocabulary||[]).length);
 issues.ideas=Math.min(20,(feedback.gaps||[]).length);
 return issues;
}

async function activeCooldowns(uid:string){
 await execute('DELETE FROM question_cooldowns WHERE available_at<=?',now());
 return rows('SELECT question_id,available_at FROM question_cooldowns WHERE user_id=? AND available_at>?',uid,now());
}
async function cleanupOldAudio(){
 const cutoff=new Date(Date.now()-24*3600000).toISOString();
 const expired=await rows('SELECT id,audio_key FROM attempts WHERE created_at<? LIMIT 50',cutoff);
 for(const item of expired){try{if(item.audio_key)await E().BUCKET?.delete(item.audio_key)}catch{}await execute('DELETE FROM attempts WHERE id=?',item.id)}
}

async function studyHistory(uid:string){
 const [sessions,days,books,legacy]=await Promise.all([
  rows('SELECT id,category,kind,day,mode,started_at,expires_at,completed_at FROM study_sessions WHERE user_id=? ORDER BY started_at DESC LIMIT 250',uid),
  rows('SELECT day,completed_at FROM days WHERE user_id=?',uid),
  rows("SELECT milestone,completed_at FROM tests WHERE user_id=? AND kind='book'",uid),
  rows("SELECT kind,milestone,completed_at FROM tests WHERE user_id=? AND kind IN ('weekly','revision','book-exam')",uid)
 ]);
 const modules:ModuleRow[]=[
  ...days.map(d=>({module:'daily:'+d.day,completed_at:d.completed_at})),
  ...books.map(t=>({module:'book:'+t.milestone,completed_at:t.completed_at}))
 ];
 // Protect accounts upgraded from older versions, without double-counting new sessions.
 const recentLegacy:SessionRow[]=legacy.filter(t=>!sessions.some(x=>x.category==='test'&&x.kind===t.kind&&x.day===t.milestone&&Math.abs(Date.parse(x.started_at)-Date.parse(t.completed_at))<86400000)).map(t=>({category:'test',started_at:t.completed_at}));
 return {sessions,modules,legacy:recentLegacy};
}
async function studyQuota(uid:string){
 const {sessions,modules,legacy}=await studyHistory(uid);
 return {
  practice:eligibility('practice',sessions,modules),
  test:eligibility('test',[...sessions,...legacy],modules)
 };
}
async function requireStudySession(uid:string,id:string,kind:string,day:number,mode:string){
 if(!id)return null;
 const found=(await rows('SELECT id,category,kind,day,mode,started_at,expires_at,completed_at FROM study_sessions WHERE id=? AND user_id=?',id,uid))[0];
 if(!found||found.kind!==kind||found.day!==day||found.mode!==mode||found.completed_at||Date.parse(found.expires_at)<=Date.now())return null;
 return found;
}
async function learningContext(uid:string){const [profiles,days,tests,content]=await Promise.all([rows('SELECT track FROM profiles WHERE user_id=?',uid),rows('SELECT day FROM days WHERE user_id=?',uid),rows('SELECT kind,milestone,answers FROM tests WHERE user_id=?',uid),readContent(db())]);return {content,stage:nextStage(days.map(d=>d.day),tests,profiles[0]?.track||210,content.exams)};}
async function state(user:any){
 const admin=isVerifiedGoogleOwner(user,E());const authProvider=E().AUTH_MODE==='google'?'Google':'ChatGPT';const connection=await connectionStatus(E(),db());const content=await readContent(db());const revisionRow=await rows("SELECT value FROM settings WHERE key='site_content_revision'");const contentRevision=Number(revisionRow[0]?.value||0);
 if(!user)return {authProvider,content,contentRevision,user:null,profile:null,attempts:[],saved:[],completed:[],activityDays:[],tests:[],streak:0,stage:{type:'daily',day:1},aiConfigured:connection.configured,...(admin?{connection}:{}),storageReady:!!E().DB,audioStorageReady:false,learningStorage:'progress-only',scheduling:{practice:eligibility('practice',[],[]),test:eligibility('test',[],[])},isAdmin:false};
 await execute('INSERT OR IGNORE INTO profiles (user_id,name,track,created_at) VALUES (?,?,?,?)',user.userId,user.displayName,210,now());
 const [profiles,attempts,saved,days,tests,cooldowns]=await Promise.all([rows('SELECT * FROM profiles WHERE user_id=?',user.userId),rows('SELECT * FROM attempts WHERE user_id=? AND created_at>=? ORDER BY created_at DESC LIMIT 100',user.userId,new Date(Date.now()-86400000).toISOString()),rows('SELECT * FROM saved WHERE user_id=?',user.userId),rows('SELECT * FROM days WHERE user_id=? ORDER BY day',user.userId),rows('SELECT * FROM tests WHERE user_id=?',user.userId),activeCooldowns(user.userId)]);
 const complete=days.map(d=>d.day);
 const announcementRow=(await rows("SELECT value FROM settings WHERE key='global_announcement'"))[0];const announcement=parse(announcementRow?.value)||null;
 return {authProvider,content,contentRevision,announcement,messages:await rows('SELECT id,subject,body,reply,status,created_at FROM messages WHERE user_id=? ORDER BY created_at DESC LIMIT 50',user.userId),user:{id:user.userId,name:user.displayName,email:user.email,memberNumber:(await rows('SELECT member_number FROM member_numbers WHERE user_id=?',user.userId))[0]?.member_number??null},profile:profiles[0],attempts:attempts.map(a=>({...a,feedback:parse(a.feedback)})),saved:saved.map(s=>({...s,data:parse(s.data)})),completed:complete,activityDays:days.map(d=>({day:d.day,completedAt:d.completed_at})),tests,streak:streak(days.map(a=>a.completed_at)),stage:nextStage(complete,tests,profiles[0].track,content.exams),cooldowns:admin?[]:cooldowns,scheduling:admin?{practice:{allowed:true,nextAt:null,reason:'Admin access: one start per unit per minute, no hourly or daily cap.',recentCount:0,modulesCompleted:0},test:{allowed:true,nextAt:null,reason:'Admin access: no weekly or revision test gates.',recentCount:0,modulesCompleted:0}}:await studyQuota(user.userId),weeklyPassBand:WEEKLY_PASS_BAND,aiConfigured:connection.configured,...(admin?{connection}:{}),storageReady:true,audioStorageReady:false,learningStorage:'progress-only',isAdmin:isVerifiedGoogleOwner(user,E())};
}
async function handler(req:Request){
 const path=new URL(req.url).pathname.replace(/^\/api\//,'');const user=await getChatGPTUser();
 if(req.method!=='GET')req=await protectMutation(req);
 if(user){const control=(await rows('SELECT status FROM user_access WHERE user_id=?',user.userId))[0];if(control&&control.status!=='active')return fail(control.status==='deleted'?'This account has been removed by the administrator.':'Your account is suspended. Contact the site owner.',403);await execute("INSERT INTO user_access (user_id,email,status,reason,updated_at) VALUES (?,?,'active','',?) ON CONFLICT(user_id) DO UPDATE SET email=excluded.email",user.userId,user.email,now());await execute('INSERT OR IGNORE INTO member_numbers(user_id) SELECT ? WHERE NOT EXISTS(SELECT 1 FROM member_numbers WHERE user_id=?)',user.userId,user.userId);}
 if(req.method==='GET'&&path==='state'){if(user)await cleanupOldAudio();return response(await state(user))}
 if(!user&&E().AUTH_MODE==='google')return fail('Sign in with Google to access Speak Station.',401);
 if(req.method==='GET'&&path==='content')return response({content:await readContent(db())});
 if(req.method==='GET'&&path==='questions')return response({questions:await allQuestions()});
 if(req.method==='POST'&&path==='content-batch'){
  // Only the verified Google owner may change CMS content, even if a service flag is set.
  if(!isVerifiedGoogleOwner(user,E()))return fail('Owner access is required.',403);
  if(E().CONTENT_UPDATES_ALLOWED!=='owner_private')return fail('Content updates are disabled.',403);
  if(req.headers.get('origin')!==new URL(req.url).origin)return fail('Content edits must start from this website.',403);
  if(Number(req.headers.get('content-length')||0)>256000)return fail('Content batch is too large.',413);
  const schema=z.object({questions:z.array(z.object({id:z.string().regex(/^ADD-\d{4}-\d{2}-\d{2}-P[123]-\d{2}$/),text:z.string().min(15).max(1000),part:z.number().int().min(1).max(3),topic:z.string().min(1).max(80),difficulty:z.string().max(40),duration:z.number().int().min(15).max(180),objective:z.string().max(500),cue:z.array(z.string().max(200)).max(5).optional(),related:z.array(z.string()).max(5)})).min(1).max(60)});
  const batch=schema.parse(await req.json());const bank=await allQuestions();const known=new Set(bank.map(q=>q.text.toLowerCase()));let added=0;
  for(const q of batch.questions){if(known.has(q.text.toLowerCase()))continue;const inserted=await execute('INSERT OR IGNORE INTO question_overrides (id,data,archived) VALUES (?,?,0)',q.id,JSON.stringify(q));if(inserted.meta.changes){known.add(q.text.toLowerCase());added++;}}
  if(added)await execute('INSERT INTO audit VALUES (?,?,?,?,?)',crypto.randomUUID(),user?.userId||'site_content_update','content.batch',`${added} original questions added`,now());return response({added,total:(await allQuestions()).length});
 }
 if(!user)return fail('Sign in to save your learning progress.',401);
 const uid=user.userId;
 const admin=isVerifiedGoogleOwner(user,E());
 if(req.method!=='GET'){
  const origin=req.headers.get('origin');if(!origin||new URL(origin).origin!==new URL(req.url).origin)return fail('This action must start from Speak Station.',403);
  const length=Number(req.headers.get('content-length')||0);if(length>(path==='assess-part'?17:9)*1024*1024)return fail(path==='assess-part'?'Combined part audio must be smaller than 17 MB.':'Audio files must be smaller than 8 MB.',413);
 }
 if(req.method==='GET'&&path.startsWith('audio/')){
  const id=path.slice(6);const a=admin?(await rows('SELECT * FROM attempts WHERE id=?',id))[0]:(await rows('SELECT * FROM attempts WHERE id=? AND user_id=?',id,uid))[0];if(!a)return fail('Recording not found.',404);
  const object=await E().BUCKET?.get(a.audio_key);if(!object)return fail('Recording is unavailable.',404);
  return new Response(object.body,{headers:{'Content-Type':a.mime,'Cache-Control':'private, no-store','Content-Disposition':`inline; filename="speak-station-${a.id}.${a.mime.includes('mp4')?'mp4':a.mime.includes('ogg')?'ogg':'webm'}"`,'X-Content-Type-Options':'nosniff'}});
 }
 if(req.method==='GET'&&path==='export')return response(await state(user));
 if(req.method==='POST'&&path==='begin-session'){
  const input=z.object({kind:z.enum(['free','daily','weekly','revision']),day:z.number().int().min(1).max(1000),mode:z.enum(['practice','exam'])}).parse(await req.json());
  const {kind,day,mode}=input,category: 'practice'|'test'=(kind==='weekly'||kind==='revision'||mode==='exam')?'test':'practice';
  if(kind!=='free'&&mode!==(kind==='daily'?'practice':'exam'))return fail('Invalid speaking session mode.',400);
  if(kind==='free'){
   const bank=await allQuestions(),book=buildSpeakingBooks(bank,240)[day-1];
   if(!book||day>240)return fail('Speaking book unavailable.',404);
   if(mode==='practice'&&!admin){
    const locked=new Set((await activeCooldowns(uid)).map(x=>x.question_id));
    if(book.questions.some(q=>locked.has(q.id)))return fail('Book questions are on their 15-day cooldown.',409);
   }
  }else{
   const context=await learningContext(uid);
   if(!admin&&kind==='daily'&&(context.stage.type!==kind||context.stage.day!==day))return fail('Finish the current required stage first.',409);
   if(kind!=='daily'){
    const exam=context.content.exams.find(x=>x.kind===kind&&x.day===day);
    if(!exam)return fail('Unknown weekly or revision exam.',404);
    const previous=await rows('SELECT kind,milestone,answers FROM tests WHERE user_id=?',uid);
    const gate=weeklyGate(previous,kind,exam.number);
    if(!admin&&!gate.unlocked)return fail(gate.reason,409);
    if(!admin&&previous.some(t=>t.kind===kind&&t.milestone===day&&passedTest(t)))return fail('Exam already passed.',409);
   }
  }
  const history=await studyHistory(uid),timestamp=now();
  const resumable=history.sessions.find((row:any)=>row.kind===kind&&row.day===day&&row.mode===mode&&!row.completed_at&&row.expires_at>timestamp);
  if(resumable)return response({sessionId:resumable.id,startedAt:resumable.started_at,expiresAt:resumable.expires_at,resumed:true,scheduling:admin?{practice:{allowed:true,nextAt:null,reason:'Admin access',recentCount:0,modulesCompleted:0},test:{allowed:true,nextAt:null,reason:'Admin access',recentCount:0,modulesCompleted:0}}:await studyQuota(uid)});
  const check=admin?{allowed:true,nextAt:null,reason:'Admin access',recentCount:0,modulesCompleted:history.modules.length}:eligibility(category,[...history.sessions,...history.legacy],history.modules);
  if(!check.allowed)return response({error:check.reason,nextAt:check.nextAt,modulesCompleted:check.modulesCompleted},429);
  const sessionId=crypto.randomUUID(),expiresAt=new Date(Date.now()+86400000).toISOString();
  const cutoff4=new Date(Date.now()-PRACTICE_INTERVAL_MS).toISOString();
  const cutoff24=new Date(Date.now()-PRACTICE_DAY_MS).toISOString();
  const cutoff7=new Date(Date.now()-TEST_INTERVAL_MS).toISOString();
  // Atomic D1 admission: two simultaneous tabs cannot both consume the same slot.
  const sql=admin?
   "INSERT INTO study_sessions(id,user_id,category,kind,day,mode,started_at,expires_at) SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM study_sessions WHERE user_id=? AND kind=? AND day=? AND mode=? AND started_at>?)":
   category==='practice'?
   "INSERT INTO study_sessions(id,user_id,category,kind,day,mode,started_at,expires_at) SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM study_sessions WHERE user_id=? AND category='practice' AND started_at>?) AND (SELECT COUNT(*) FROM study_sessions WHERE user_id=? AND category='practice' AND started_at>?)<6":
   "INSERT INTO study_sessions(id,user_id,category,kind,day,mode,started_at,expires_at) SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM study_sessions WHERE user_id=? AND category='test' AND started_at>?)";
  const values=admin?[sessionId,uid,category,kind,day,mode,timestamp,expiresAt,uid,kind,day,mode,new Date(Date.now()-60000).toISOString()]:
   category==='practice'?[sessionId,uid,category,kind,day,mode,timestamp,expiresAt,uid,cutoff4,uid,cutoff24]:
   [sessionId,uid,category,kind,day,mode,timestamp,expiresAt,uid,cutoff7];
  const admission=await execute(sql,...values);
  if(!admission.meta.changes)return response({error:'Another session just used this time slot. Refresh to see the next available time.',scheduling:await studyQuota(uid)},429);
  return response({sessionId,startedAt:timestamp,expiresAt,resumed:false,scheduling:admin?{practice:{allowed:true,nextAt:null,reason:'Admin access',recentCount:0,modulesCompleted:0},test:{allowed:true,nextAt:null,reason:'Admin access',recentCount:0,modulesCompleted:0}}:await studyQuota(uid)});
 }

 if(path==='integration'&&req.method==='POST'){
  if(!admin)return fail('Only the site owner can connect an AI provider.',403);
  const encryptionKey=String(E().CREDENTIAL_ENCRYPTION_KEY||'');
  if(!encryptionKey)return fail('Secure credential storage is not configured. Add the Cloudflare Worker Secret CREDENTIAL_ENCRYPTION_KEY (Base64-encoded 32 random bytes), then deploy again.',503);
  try{validateCredentialEncryptionKey(encryptionKey);}catch(error){console.error('[Speak Station credential encryption configuration]',safeError(error));return fail(error instanceof Error?error.message:'CREDENTIAL_ENCRYPTION_KEY is invalid.',503);}
  let body:{key:string};
  try{
   const payload:any=await req.json();
   const candidate=payload&&typeof payload==='object'?(payload.key??payload.apiKey??payload.geminiApiKey):null;
   if(typeof candidate!=='string')return fail('The Gemini API key was not received. Enter the key in the Google AI Studio API key field and submit again.',400);
   const key=candidate.trim().replace(/^['\"]|['\"]$/g,'').trim();
   if(key.length<20||key.length>500||/\\s/.test(key))return fail('The Gemini API key format is invalid. Paste the complete key as one continuous string, without spaces or quotation marks.',400);
   body={key};
  }catch(error){return fail('The Gemini key request could not be read. Refresh the Admin page and submit the key again.',400);}
  let models:string[]=[];let model:string;
  try{models=await listGeminiModels(body.key);model=models[0];}
  catch(error){console.error('[Speak Station Gemini key verification]',safeError(error));return fail(error instanceof ProviderFailure?error.message:(error instanceof Error?error.message:'Gemini could not verify this API key. Check the key and Google AI Studio project.'),error instanceof ProviderFailure?error.httpStatus:400);}
  let encrypted:string;
  try{encrypted=await encryptCredential(body.key,encryptionKey);}
  catch(error){console.error('[Speak Station Gemini encryption]',safeError(error));return fail('Gemini key was verified, but encryption failed. Check CREDENTIAL_ENCRYPTION_KEY: it must be Base64-encoded 32 random bytes.',503);}
  const checkedAt=now();
  try{await execute("INSERT INTO settings (key,value) VALUES ('gemini_connection',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",JSON.stringify({encrypted,model,models,fallbackModels:models.filter(item=>item!==model),checkedAt}));}
  catch(error){console.error('[Speak Station Gemini D1 save]',safeError(error));return fail('Gemini key was verified and encrypted, but Cloudflare D1 could not save it. Check the production D1 binding and settings table migration.',503);}
  try{await execute('INSERT INTO audit VALUES (?,?,?,?,?)',crypto.randomUUID(),uid,'integration.connected','Gemini connection verified; key stored encrypted',now());}
  catch(error){console.error('[Speak Station Gemini audit write]',safeError(error));}
  return response({ok:true,model,models,checkedAt});
 }
 if(path==='integration/models'&&req.method==='POST'){
  if(!admin)return fail('Only the site owner can refresh AI models.',403);
  const config=await aiConfiguration(E(),db());
  if(!config.GEMINI_API_KEY)return fail('Save a Gemini API key before refreshing models.',409);
  try{
   const models:string[]=await listGeminiModels(config.GEMINI_API_KEY);
   const storedRows=await rows("SELECT value FROM settings WHERE key='gemini_connection'");
   let selectedModel=String(config.AI_MODEL||models[0]);
   if(storedRows[0]){
    const stored=parse(storedRows[0].value)||{};
    if(!models.includes(String(stored.model||'')))stored.model=models.includes(selectedModel)?selectedModel:models[0];
    stored.models=models;
    stored.fallbackModels=models.filter((item:string)=>item!==stored.model);
    stored.checkedAt=now();
    selectedModel=stored.model;
    await execute("UPDATE settings SET value=? WHERE key='gemini_connection'",JSON.stringify(stored));
   }else{
    if(!models.includes(selectedModel))selectedModel=models[0];
    await execute("INSERT INTO settings (key,value) VALUES ('gemini_models',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",JSON.stringify(models));
    await execute("INSERT INTO settings (key,value) VALUES ('gemini_model',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",selectedModel);
   }
   return response({ok:true,models,model:selectedModel});
  }catch(error){console.error('[Speak Station Gemini model refresh]',safeError(error));return fail(error instanceof Error?error.message:'Unable to refresh Gemini models.',error instanceof ProviderFailure?error.httpStatus:502);}
 }
 if(path==='integration/model'&&req.method==='POST'){
  if(!admin)return fail('Only the site owner can change the AI model.',403);
  let b:{model:string};try{b=z.object({model:z.string().min(3).max(120)}).parse(await req.json())}catch{return fail('Choose a valid available Gemini model.',400)}
  const config=await aiConfiguration(E(),db());
  if(!config.GEMINI_API_KEY)return fail('Save a Gemini API key before selecting a model.',409);
  const models:string[]=await listGeminiModels(config.GEMINI_API_KEY);
  if(!models.includes(b.model))return fail('That model is not available to the saved API key. Refresh the model list and choose an available model.',400);
  const storedRows=await rows("SELECT value FROM settings WHERE key='gemini_connection'");
  if(storedRows[0]){
   const stored=parse(storedRows[0].value);
   if(!stored?.encrypted)return fail('The saved Gemini credential is unavailable.',409);
   stored.model=b.model;stored.models=models;stored.fallbackModels=models.filter((item:string)=>item!==b.model);stored.checkedAt=now();
   await execute("UPDATE settings SET value=? WHERE key='gemini_connection'",JSON.stringify(stored));
  }else{
   await execute("INSERT INTO settings (key,value) VALUES ('gemini_model',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",b.model);
   await execute("INSERT INTO settings (key,value) VALUES ('gemini_models',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",JSON.stringify(models));
  }
  return response({ok:true,model:b.model,models,fallbackModels:models.filter((item:string)=>item!==b.model)});
 }
 if(path==='integration/test'&&req.method==='POST'){
  if(!admin)return fail('Only the site owner can run a connection test.',403);
  const config=await aiConfiguration(E(),db());if(!(config.GEMINI_API_KEY||config.OPENAI_API_KEY))return fail('Connect an AI key first.',503);
  if(!admin){const date=now().slice(0,10),limit=Math.max(1,Math.min(100,Number(E().DAILY_AI_LIMIT)||20));const used=await execute('INSERT INTO usage (user_id,date,count) VALUES (?,?,1) ON CONFLICT(user_id,date) DO UPDATE SET count=count+1 WHERE count<?',uid,date,limit);if(!used.meta.changes)return fail('Daily assessment limit reached. Try again tomorrow.',429);}
  try{
   const sample='Synthetic connection test only: I am living in Dhaka since five years. I enjoy my hometown because the people are friendly.';
   const checked=config.GEMINI_API_KEY?await runWithGeminiModelFallback(config,active=>assess(active,questions[0],sample,null,'')):{value:await assess(config,questions[0],sample,null,''),config,modelRefreshed:false};
   const feedback=checked.value,active=checked.config;
   return response({ok:true,provider:active.AI_PROVIDER||(active.GEMINI_API_KEY?'gemini':'openai'),model:active.AI_MODEL||(active.GEMINI_API_KEY?'Gemini configured model':'gpt-4.1-mini'),modelRefreshed:checked.modelRefreshed,checkedAt:now(),corrections:feedback.corrections.length,vocabulary:feedback.vocabulary.length,summary:feedback.summary,sampleCorrection:feedback.corrections[0]?.corrected||null});
  }catch(e){console.error('[Speak Station AI request failed] ',safeError(e));return fail(assessmentFailureMessage(e),502);}

 }
 if(path==='transcribe'&&req.method==='POST'){
  const config=await aiConfiguration(E(),db());if(!(config.GEMINI_API_KEY||config.OPENAI_API_KEY))return fail('Connect AI to enable automatic audio transcription.',503);
  const f=await req.formData(),audio=f.get('audio'),language=String(f.get('language')||'auto');
  if(!admin){const sessionId=String(f.get('sessionId')||'');const active=(await rows('SELECT id FROM study_sessions WHERE id=? AND user_id=? AND completed_at IS NULL AND expires_at>?',sessionId,uid,now()))[0];if(!active)return fail('Start an eligible practice session before transcribing audio.',429)}
  if(!['auto','en-US','bn-BD'].includes(language))return fail('Choose a supported transcription language.');
  if(!(audio instanceof File)||audio.size<500||audio.size>8*1024*1024||!/^audio\/(webm|ogg|mp4|wav|mpeg)$/.test(audioMime(audio.type)))return fail('Use an audio recording of up to 8 MB.');
  const bytes=await audio.arrayBuffer();if(!validAudio(bytes))return fail('This file is not a supported audio recording.');
  const minute='transcribe:'+now().slice(0,16),date='transcribe:'+now().slice(0,10);
  for(const [key,limit] of (admin?[]:[[minute,8],[date,600]] as const)){const usage=await execute('INSERT INTO usage (user_id,date,count) VALUES (?,?,1) ON CONFLICT(user_id,date) DO UPDATE SET count=count+1 WHERE count<?',uid,key,limit);if(!usage.meta.changes)return fail('Automatic transcription limit reached. Please wait before retrying.',429);}
  try{const result=await runWithGeminiModelFallback(config,active=>transcribeAudio(active,bytes,audioMime(audio.type),language));return response({transcript:result.value,source:'audio',modelRefreshed:result.modelRefreshed});}catch(e){console.error('[Speak Station AI request failed] ',safeError(e));return fail(assessmentFailureMessage(e),502);}
 }

 if(path==='assess-part'&&req.method==='POST'){
  const config=await aiConfiguration(E(),db());
  if(!config.GEMINI_API_KEY)return fail('AI assessment is temporarily unavailable. Please contact the website administrator.',503);
  const form=await req.formData();
  let meta:any;
  try{meta=z.object({
   kind:z.enum(['free','daily','weekly','revision']),
   day:z.number().int().min(0).max(1000),
   part:z.union([z.literal(1),z.literal(2),z.literal(3)]),
   bookNumber:z.number().int().min(1).max(240).optional(),
   sessionId:z.string().uuid(),
   answers:z.array(z.object({questionId:z.string().min(1).max(120),transcript:z.string().max(8000),duration:z.number().min(3).max(900)})).min(1).max(8)
  }).parse(JSON.parse(String(form.get('meta')||'{}')))}catch{return fail('Invalid speaking part details.',400)}
  const activeStudy=await requireStudySession(uid,meta.sessionId,meta.kind,meta.day,meta.kind==='free'?((await rows('SELECT mode FROM study_sessions WHERE id=? AND user_id=?',meta.sessionId,uid))[0]?.mode||'practice'):meta.kind==='daily'?'practice':'exam');
  if(!activeStudy)return fail('This practice or test session is unavailable or expired.',429);
  const ids=meta.answers.map((a:any)=>a.questionId);
  if(new Set(ids).size!==ids.length)return fail('Each speaking question must be unique.',400);
  const bank=await allQuestions();
  let assigned:Question[];
  if(meta.kind==='free'){
   if(!meta.bookNumber)return fail('Choose a complete speaking book first.',400);
   const book=buildSpeakingBooks(bank,240)[meta.bookNumber-1];
   if(!book||meta.day!==meta.bookNumber)return fail('This book no longer matches your session.',409);
   assigned=book.questions;
  }else{
   const current=await learningContext(uid);
   if(meta.kind==='daily'){
    if(!admin&&(current.stage.type!=='daily'||current.stage.day!==meta.day))return fail('Your daily practice stage is not active.',409);
    assigned=dailyQuestions(meta.day,bank);
   }else{
    const test=current.content.exams.find(e=>e.kind===meta.kind&&e.day===meta.day);
    if(!test)return fail('This exam does not exist.',404);
    const previous=await rows('SELECT kind,milestone,answers FROM tests WHERE user_id=?',uid);
    const gate=weeklyGate(previous,meta.kind,test.number);
    if(!admin&&!gate.unlocked)return fail(gate.reason,409);
    if(!admin&&previous.some(t=>t.kind===meta.kind&&t.milestone===meta.day&&passedTest(t)))return fail('You have already passed this exam.',409);
    assigned=stageQuestions(meta.day,meta.kind,bank,current.content,examQuestions);
   }
  }
  const expected=assigned.filter(q=>q.part===meta.part);
  if(meta.kind==='free'&&!admin){
   const locked=new Set((await activeCooldowns(uid)).map((v:any)=>v.question_id));
   if(expected.some(q=>locked.has(q.id)))return fail('These practice questions are resting for 15 days. Pick a different book.',409);
  }
  if(!expected.length||expected.length!==ids.length||expected.some((q,i)=>q.id!==ids[i]))return fail('Complete every question in this part before requesting the AI assessment.',409);
  const answers:PartAnswer[]=[];
  let total=0;
  for(const [index,item] of meta.answers.entries()){
   const file=form.get('audio_'+index);
   if(!(file instanceof File)||file.size<500||file.size>7*1024*1024)return fail('Every question requires an audio recording smaller than 7 MB.',413);
   const mime=audioMime(file.type);
   if(!/^audio\/(webm|ogg|mp4|wav|mpeg)$/.test(mime))return fail('Unsupported recorded audio format.',400);
   total+=file.size;if(total>16*1024*1024)return fail('Speaking part audio exceeds the 16 MB upload limit. Use shorter or smaller recordings.',413);
   const buffer=await file.arrayBuffer();
   if(!validAudio(buffer))return fail('One of the uploaded recordings is invalid.',400);
   answers.push({question:expected[index],transcript:item.transcript,audio:buffer,mime,duration:item.duration});
  }
  if(!admin){
   const date=now().slice(0,10),limit=Math.max(1,Math.min(100,Number(E().DAILY_AI_LIMIT)||20));
   const used=await execute('INSERT INTO usage (user_id,date,count) VALUES (?,?,1) ON CONFLICT(user_id,date) DO UPDATE SET count=count+1 WHERE count<?',uid,date,limit);
   if(!used.meta.changes)return fail('Daily AI assessment limit reached. Try again tomorrow.',429);
  }
  try{
   const checked=await runWithGeminiModelFallback(config,active=>assessSpeakingPart(active,meta.part,answers));const feedback=checked.value;
   const scores=['fluency','lexical','grammar','pronunciation'].map(k=>(feedback.criteria as any)[k].score);
   const issues=compactIssueCounts(feedback),durationSeconds=Math.round(answers.reduce((total,item)=>total+item.duration,0));
   const receipts=await Promise.all(answers.map(async item=>{
    const id=crypto.randomUUID();
    const receipt=await issueReceipt({id,userId:uid,questionId:item.question.id,kind:meta.kind,day:meta.day,sessionId:meta.sessionId,recorded:true,reviewed:true,scores,issues,durationSeconds,exp:Date.now()+12*3600000},receiptSecret());
    return {id,questionId:item.question.id,receipt};
   }));
   if(meta.kind==='free'){
    const availableAt=cooldownUntil(now());
    for(const item of answers)await execute('INSERT INTO question_cooldowns (user_id,question_id,available_at) VALUES (?,?,?) ON CONFLICT(user_id,question_id) DO UPDATE SET available_at=excluded.available_at',uid,item.question.id,availableAt);
   }
   return response({part:meta.part,feedback,receipts,assessmentCount:1,official:false});
  }catch(error){console.error('[Speak Station AI part assessment failed]',safeError(error));return fail(assessmentFailureMessage(error),502)}
 }
 if(path==='submit'&&req.method==='POST')return fail('Use a complete speaking session for Part-based AI assessment.',410);
 if(req.method==='POST'&&path==='message'){const b=z.object({subject:z.string().min(3).max(160),body:z.string().min(10).max(5000)}).parse(await req.json());if(/[\u0980-\u09ff]/.test(b.subject+b.body))return fail('Please write your message in English.');const recent=await rows('SELECT id FROM messages WHERE user_id=? AND created_at>?',uid,new Date(Date.now()-3600000).toISOString());if(recent.length>=5)return fail('You can send up to five support messages per hour.',429);await execute("INSERT INTO messages (id,user_id,subject,body,reply,status,created_at) VALUES (?,?,?,?,'','open',?)",crypto.randomUUID(),uid,b.subject,b.body,now());return response({ok:true});}
 if(req.method==='POST'&&path==='practice-result'){
  const b=z.object({receipts:z.array(z.string().max(4000)).min(3).max(20),questionIds:z.array(z.string().max(100)).min(3).max(20),bookNumber:z.number().int().min(1).max(240).optional(),bookMode:z.enum(['practice','exam']).optional(),sessionId:z.string().uuid()}).parse(await req.json());
  const receipts=await Promise.all(b.receipts.map(v=>proof(v,uid)));if(receipts.some(r=>!r||!r.recorded||!r.reviewed))return fail('Record, assess and review every test answer first.',409);
  const valid=receipts as PracticeReceipt[];
  const study=(await rows('SELECT id,kind,day,mode,expires_at,completed_at FROM study_sessions WHERE id=? AND user_id=?',b.sessionId,uid))[0];
  const sessionMode=b.bookMode||study?.mode||'practice';
  const bookNumber=b.bookNumber??study?.day;
  if(!study||study.kind!=='free'||study.day!==bookNumber||study.mode!==sessionMode||valid.some(r=>r.sessionId!==b.sessionId))return fail('The speaking results do not belong to this practice session. Reopen the same completed book and try again.',409);
  if(new Set(b.questionIds).size!==b.questionIds.length||new Set(valid.map(r=>r.questionId)).size!==b.questionIds.length||valid.length!==b.questionIds.length||valid.some(r=>!b.questionIds.includes(r.questionId)))return fail('Each distinct test question needs its own reviewed answer.',409);
  if(study.completed_at){
   const previous=(await rows('SELECT answers FROM tests WHERE user_id=? AND milestone=? AND kind=? AND completed_at=?',uid,bookNumber,sessionMode==='exam'?'book-exam':'book',study.completed_at))[0];
   if(previous){const saved=parse(previous.answers)||{},threshold=(await readContent(db())).passBand;return response({band:typeof saved.practiceBand==='number'?saved.practiceBand:null,partScores:saved.partScores||{},criteria:saved.criteria||{},issues:saved.issues||{},durationSeconds:saved.durationSeconds||0,answers:saved.answers||valid.length,passed:!!saved.passed,threshold,label:'AI practice estimate',message:saved.passed?'Practice pass threshold met.':'Review your weaker criteria and try the test again.',bookNumber,latestBand:typeof saved.practiceBand==='number'?saved.practiceBand:null,bestBand:typeof saved.bestBand==='number'?saved.bestBand:(typeof saved.practiceBand==='number'?saved.practiceBand:null),previousBestBand:typeof saved.previousBestBand==='number'?saved.previousBestBand:null,recovered:true});}
   return fail('This speaking session was already completed, but its saved final result could not be found. Contact the site owner before repeating the test.',409);
  }
  // Valid, unexpired assessment receipts can safely finish after the session timer.
  const bank=await allQuestions();if(![1,2,3].every(p=>b.questionIds.some(id=>bank.find(q=>q.id===id)?.part===p)))return fail('A speaking test must include all three parts.',409);
  const threshold=(await readContent(db())).passBand;
  const result=summarizeSpeakingParts(valid,bank.filter(q=>b.questionIds.includes(q.id)),threshold);
  const previousRows=await rows('SELECT answers FROM tests WHERE user_id=? AND milestone=? AND kind=?',uid,bookNumber,sessionMode==='exam'?'book-exam':'book');
  const previousBands=previousRows.map((row:any)=>parse(row.answers)?.practiceBand).filter((value:any)=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=9) as number[];
  const previousBestBand=previousBands.length?Math.max(...previousBands):null;
  const lifetimeBestBand=result.band===null?previousBestBand:Math.max(previousBestBand??0,result.band);
  const book=buildSpeakingBooks(bank,240)[bookNumber-1];
  if(!book||book.questions.length!==b.questionIds.length||book.questions.some((q,i)=>q.id!==b.questionIds[i]))return fail('This speaking book has changed. Restart with the current question collection.',409);
  const partScores=result.partScores;
  const mode=sessionMode,finishedAt=now();
  const resultRow=JSON.stringify({bookId:book.id,topic:book.topic,practiceBand:result.band,bestBand:lifetimeBestBand,previousBestBand,partScores,criteria:result.criteria,issues:result.issues,durationSeconds:result.durationSeconds,answers:valid.length,passed:result.passed,mode});
  const writes=await db().batch([
   db().prepare('UPDATE study_sessions SET completed_at=? WHERE id=? AND user_id=? AND completed_at IS NULL').bind(finishedAt,b.sessionId,uid),
   db().prepare("INSERT INTO tests(id,user_id,milestone,kind,answers,completed_at) SELECT ?,?,?,?,?,? FROM study_sessions WHERE id=? AND user_id=? AND completed_at=?").bind(crypto.randomUUID(),uid,bookNumber,mode==='exam'?'book-exam':'book',resultRow,finishedAt,b.sessionId,uid,finishedAt)
  ]);
  if(!writes[0].meta.changes||!writes[1].meta.changes)return fail('This attempt was already completed.',409);
  return response({...result,partScores,bookNumber,latestBand:result.band,bestBand:lifetimeBestBand,previousBestBand,improved:result.band!==null&&(previousBestBand===null||result.band>previousBestBand)});
 }
 if(req.method==='POST'&&path==='complete-stage'){
  const body=z.object({receipts:z.array(z.string().max(4000)).min(1).max(30),sessionId:z.string().uuid()}).parse(await req.json());
  const receipts=await Promise.all(body.receipts.map(v=>proof(v,uid)));
  if(receipts.some(r=>!r||!r.recorded||!r.reviewed))return fail('Assess all three speaking parts before completing the exam.',409);
  const valid=receipts as PracticeReceipt[],kind=valid[0].kind,day=valid[0].day;
  if(!['daily','weekly','revision'].includes(kind)||valid.some(r=>r.kind!==kind||r.day!==day||r.sessionId!==body.sessionId))return fail('Assessment receipts do not belong to the same session.',409);
  const storedSession=(await rows('SELECT id,kind,day,mode,completed_at FROM study_sessions WHERE id=? AND user_id=?',body.sessionId,uid))[0];
  if(!storedSession||storedSession.kind!==kind||storedSession.day!==day||storedSession.mode!==(kind==='daily'?'practice':'exam'))return fail('This speaking session is unavailable.',429);
  if(storedSession.completed_at){
   const prior=(await rows('SELECT answers FROM tests WHERE user_id=? AND milestone=? AND kind=? AND completed_at=?',uid,day,kind==='daily'?'daily-score':kind,storedSession.completed_at))[0];
   if(!prior)return fail('The session was completed but its saved final result could not be recovered. Contact the site owner.',409);
   const saved=parse(prior.answers)||{};
   if(valid.length!==Number(saved.answers||0))return fail('The saved result does not match the submitted speaking evidence.',409);
   const threshold=kind==='daily'?(await readContent(db())).passBand:WEEKLY_PASS_BAND;
   const stageResult={band:typeof saved.practiceBand==='number'?saved.practiceBand:null,partScores:saved.partScores||{},criteria:saved.criteria||{},issues:saved.issues||{},durationSeconds:saved.durationSeconds||0,answers:saved.answers||valid.length,passed:!!saved.passed,threshold,label:'Unverified AI practice estimate',message:saved.practiceBand===null?'Insufficient clear audio evidence to score all three speaking parts.':saved.passed?'Practice pass threshold met.':'Review your weaker parts and try again.'};
   return response({...await state(user),stageResult,recovered:true});
  }
  const active=await requireStudySession(uid,body.sessionId,kind,day,kind==='daily'?'practice':'exam');
  if(!active)return fail('This session expired or was already completed.',429);
  const context=await learningContext(uid),bank=await allQuestions();
  let assigned:Question[];
  if(kind==='daily'){
   if(!admin&&(context.stage.type!=='daily'||context.stage.day!==day))return fail('This daily stage is not active.',409);
   assigned=dailyQuestions(day,bank);
  }else{
   const exam=context.content.exams.find(t=>t.kind===kind&&t.day===day);
   if(!exam)return fail('This exam is unavailable.',409);
   const previous=await rows('SELECT kind,milestone,answers FROM tests WHERE user_id=?',uid);
   const gate=weeklyGate(previous,kind as 'weekly'|'revision',exam.number);
   if(!admin&&!gate.unlocked)return fail(gate.reason,409);
   if(previous.some(t=>t.kind===kind&&t.milestone===day&&passedTest(t)))return fail('This exam is already passed.',409);
   assigned=stageQuestions(day,kind,bank,context.content,examQuestions);
  }
  if(valid.length!==assigned.length||new Set(valid.map(r=>r.questionId)).size!==assigned.length||!assigned.every(q=>valid.some(r=>r.questionId===q.id)))return fail('All assigned answers must have completed Part assessments.',409);
  const threshold=kind==='daily'?context.content.passBand:WEEKLY_PASS_BAND;
  const result=summarizeSpeakingParts(valid,assigned,threshold);
  const summary={passed:result.passed,practiceBand:result.band,partScores:result.partScores,criteria:result.criteria,issues:result.issues,durationSeconds:result.durationSeconds,answers:valid.length};
  const finishedAt=now(),resultId=crypto.randomUUID(),payload=JSON.stringify(summary);
  const writes=[
   db().prepare('UPDATE study_sessions SET completed_at=? WHERE id=? AND user_id=? AND completed_at IS NULL AND expires_at>?').bind(finishedAt,body.sessionId,uid,finishedAt),
   db().prepare("INSERT INTO tests(id,user_id,milestone,kind,answers,completed_at) SELECT ?,?,?,?,?,? FROM study_sessions WHERE id=? AND user_id=? AND completed_at=?").bind(resultId,uid,day,kind==='daily'?'daily-score':kind,payload,finishedAt,body.sessionId,uid,finishedAt)
  ];
  if(kind==='daily')writes.push(db().prepare("INSERT OR IGNORE INTO days(user_id,day,completed_at) SELECT ?,?,? FROM study_sessions WHERE id=? AND user_id=? AND completed_at=?").bind(uid,day,finishedAt,body.sessionId,uid,finishedAt));
  const saved=await db().batch(writes);
  if(!saved[0].meta.changes||!saved[1].meta.changes)return fail('This practice or test was already completed.',409);
  return response({...await state(user),stageResult:result});
 }
 if(req.method==='POST'&&path==='save')return fail('New practice notes and feedback stay in this tab only. Use Download to keep a personal copy.',410);
 if(req.method==='POST'&&path==='profile'){
  const p=z.object({name:z.string().min(1).max(100),phone:z.string().trim().max(25).refine(v=>v===''||/^\+?[0-9][0-9 -]{6,23}$/.test(v),'Enter a valid phone number.').optional().default(''),target:z.enum(['5.0','5.5','6.0','6.5','7.0','7.5','8.0','8.5','9.0']),track:z.union([z.literal(90),z.literal(120),z.literal(180),z.literal(210)]),examDate:z.string().max(10)}).parse(await req.json());
  await execute('UPDATE profiles SET name=?,phone=?,target=?,track=?,exam_date=? WHERE user_id=?',p.name,p.phone,p.target,p.track,p.examDate,uid);return response({ok:true});
 }
 if(req.method==='POST'&&path==='delete-attempt'){
  const {id}=z.object({id:z.string().uuid()}).parse(await req.json());const a=(await rows('SELECT * FROM attempts WHERE id=? AND user_id=?',id,uid))[0];if(!a)return fail('Recording not found.',404);if(a.audio_key)await E().BUCKET?.delete(a.audio_key);await execute('DELETE FROM attempts WHERE id=? AND user_id=?',id,uid);return response({ok:true});
 }
 if(path.startsWith('admin')){
  if(!admin)return fail('Administrator access is required. The owner must configure the administrator email first.',403);
  if(req.method==='POST'&&path==='admin/part-smoke'){
   // Owner-requested, isolated REAL provider smoke test. No learner progress
   // record, cooldown, transcript, or score is written to production D1.
   const form=await req.formData();
   const part=Number(form.get('part'));
   if(![1,2,3].includes(part))return fail('Choose speaking Part 1, 2 or 3.',400);
   const file=form.get('audio');
   if(!(file instanceof File)||file.size<500||file.size>2*1024*1024)return fail('Use the short bundled QA audio sample (maximum 2 MB).',413);
   const mime=audioMime(file.type);
   if(!/^audio\/(wav|mp4|webm|ogg|mpeg)$/.test(mime))return fail('Unsupported sample audio format.',400);
   const audio=await file.arrayBuffer();
   if(!validAudio(audio))return fail('Invalid sample audio.',400);
   const config=await aiConfiguration(E(),db());
   if(!config.GEMINI_API_KEY)return fail('AI connection is not configured for the full Part assessment.',503);
   const assigned=questions.filter(q=>q.part===part).slice(0,part===1?4:part===2?1:6);
   if(assigned.length!==(part===1?4:part===2?1:6))return fail('The default question bank is incomplete.',503);
   const evidence:PartAnswer[]=assigned.map(q=>({question:q,transcript:'',duration:4,audio,mime}));
   try{
    const checked=await runWithGeminiModelFallback(config,active=>assessSpeakingPart(active,part as 1|2|3,evidence));
    const feedback=checked.value;
    if(feedback.questionFeedback?.length!==assigned.length||feedback.questionFeedback.some((q,i)=>q.questionId!==assigned[i].id))return fail('The AI response did not preserve every question-to-answer mapping.',502);
    return response({ok:true,part,questionCount:assigned.length,criteriaCount:Object.keys(feedback.criteria||{}).length,questionMappingVerified:true,model:String(checked.config.AI_MODEL||'configured model'),modelRefreshed:checked.modelRefreshed,note:'Real provider + bundled sample audio; no learner score was created or saved.'});
   }catch(e){console.error('[Speak Station AI request failed] ',safeError(e));return fail(assessmentFailureMessage(e),502)}
  }
  if(req.method==='GET'&&path==='admin/diagnostics'){
   // Authenticated OWNER ONLY. Uses the actual production binding and Google
   // session; never returns secrets, user records or account identifiers.
   const checks:{name:string;status:'pass'|'fail';detail:string}[]=[];
   const probe=async(name:string,run:()=>Promise<void>)=>{
    try{await run();checks.push({name,status:'pass',detail:'Verified on this Cloudflare deployment'})}
    catch(error){console.error('[Speak Station diagnostics] '+name,safeError(error));checks.push({name,status:'fail',detail:'Verification failed. Review private Worker logs and applied D1 migrations.'})}
   };
   await probe('Owner Google session and authorization',async()=>{
    if(E().AUTH_MODE!=='google'||!user.userId.startsWith('google:')||!admin)throw Error('NOT_GOOGLE_OWNER');
   });
   await probe('Cloudflare D1 database binding',async()=>{await rows('SELECT 1 AS test')});
   const requiredTables=['profiles','user_access','days','tests','settings','question_cooldowns','question_overrides','messages','audit','usage'];
   for(const table of requiredTables)await probe('D1 table: '+table,async()=>{
    // Table names come only from the static list, never user-supplied input.
    await rows('SELECT * FROM '+table+' LIMIT 0');
   });
   await probe('Authenticated learner profile',async()=>{
    const records=await rows('SELECT user_id FROM profiles WHERE user_id=? LIMIT 1',uid);
    if(records.length!==1)throw Error('PROFILE_NOT_FOUND');
   });
   await probe('Production D1 transactional write and cleanup',async()=>{
    const id=crypto.randomUUID();
    const statements=[
     db().prepare('INSERT INTO audit (id,actor,action,detail,created_at) VALUES (?,?,?,?,?)').bind(id,uid,'qa.probe','Temporary, non-personal health check',now()),
     db().prepare('DELETE FROM audit WHERE id=?').bind(id)
    ];
    const responses=await db().batch(statements);
    if(responses.length!==2||!responses.every(r=>r.success))throw Error('WRITE_FAILED');
    const remaining=await rows('SELECT id FROM audit WHERE id=?',id);
    if(remaining.length)throw Error('PROBE_CLEANUP_FAILED');
   });
   const status=await connectionStatus(E(),db());
   checks.push({name:'Gemini API credential available',status:status.configured?'pass':'fail',detail:status.configured?'A Gemini credential is configured ('+status.source+').':'No Gemini credential is configured. '+String(status.reason||'')});
   await probe('Gemini model catalogue and generateContent access',async()=>{
    const config=await aiConfiguration(E(),db());
    if(!config.GEMINI_API_KEY)throw Error('GEMINI_KEY_MISSING');
    const models=await listGeminiModels(config.GEMINI_API_KEY);
    if(!models.length)throw Error('NO_COMPATIBLE_MODELS');
    checks[checks.length-1]={name:'Gemini model catalogue and generateContent access',status:'pass',detail:models.length+' compatible Gemini models discovered for this API key.'};
   });
   return response({checks,passed:checks.filter(c=>c.status==='pass').length,total:checks.length,verifiedAt:now(),scope:'Live authenticated owner session, production Cloudflare D1 and saved AI configuration. Provider generation and microphone are separate tests.'});
  }
  if(req.method==='GET'&&path==='admin/questions'){const overrides=await rows('SELECT * FROM question_overrides');const map=new Map(questions.map(q=>[q.id,{...q,archived:false}]));for(const row of overrides){const q=parse(row.data);if(q)map.set(row.id,{...q,archived:!!row.archived});}return response({questions:[...map.values()]});}
  if(req.method==='GET'&&path==='admin/learner'){const target=new URL(req.url).searchParams.get('userId');if(!target||target.length>200)return fail('Choose a learner.');const profile=(await rows('SELECT * FROM profiles WHERE user_id=?',target))[0];if(!profile)return fail('Learner not found.',404);return response({profile,attempts:(await rows('SELECT * FROM attempts WHERE user_id=? ORDER BY created_at DESC LIMIT 100',target)).map(a=>({...a,feedback:parse(a.feedback)})),days:await rows('SELECT * FROM days WHERE user_id=?',target),tests:(await rows('SELECT * FROM tests WHERE user_id=? ORDER BY completed_at DESC',target)).map(t=>({...t,details:parse(t.answers)}))});}
  if(req.method==='GET')return response({administratorEmail:user.email,connection:await connectionStatus(E(),db()),users:await rows('SELECT p.user_id,p.name,p.target,p.track,p.created_at,a.email,a.status FROM profiles p LEFT JOIN user_access a ON a.user_id=p.user_id'),messages:await rows('SELECT m.*,p.name FROM messages m LEFT JOIN profiles p ON p.user_id=m.user_id ORDER BY m.created_at DESC LIMIT 200'),activity:await rows('SELECT * FROM audit ORDER BY created_at DESC LIMIT 100'),statistics:(await rows('SELECT COUNT(*) AS attempts, SUM(duration) AS seconds FROM attempts'))[0]});
  const body:any=await req.json();
  const audit=async(action:string,detail:string)=>execute('INSERT INTO audit VALUES (?,?,?,?,?)',crypto.randomUUID(),uid,action,detail,now());
  if(path==='admin/content'){
   const content=contentSchema.parse(body.content);const current=(await rows("SELECT value FROM settings WHERE key='site_content_revision'"))[0];if(Number(body.expectedRevision)!==Number(current?.value||0))return fail('Content changed in another session. Reload before publishing.',409);
   const bank=await allQuestions();for(const e of content.exams)if(e.questionIds.length&&(![1,2,3].every(p=>e.questionIds.some(id=>bank.find(q=>q.id===id)?.part===p))||e.questionIds.some(id=>!bank.some(q=>q.id===id))))return fail('Each custom exam must contain valid questions from all three speaking parts.');
   const next=Number(current?.value||0)+1;await db().batch([db().prepare("INSERT INTO settings (key,value) VALUES ('site_content',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(JSON.stringify(content)),db().prepare("INSERT INTO settings (key,value) VALUES ('site_content_revision',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(String(next))]);await audit('content.publish','Website content revision '+next);return response({ok:true,revision:next});
  }
  if(path==='admin/topic'){
   const b=z.object({action:z.enum(['add','rename','delete']),name:z.string().min(1).max(80),replacement:z.string().max(80).optional()}).parse(body);if(/[\u0980-\u09ff]/.test(b.name+(b.replacement||'')))return fail('Topic names must be in English.');const content=await readContent(db()),bank=await allQuestions();if(b.action==='add'){if(content.topics.some(t=>t.toLowerCase()===b.name.toLowerCase()))return fail('This topic already exists.');content.topics.push(b.name);}else{if(!content.topics.includes(b.name))return fail('Topic not found.',404);if(b.action==='rename'&&(!b.replacement?.trim()||content.topics.includes(b.replacement)))return fail('Choose a unique topic name.');if(b.action==='delete'&&content.exams.some(e=>e.questionIds.some(id=>bank.find(q=>q.id===id)?.topic===b.name)))return fail('Update custom exam questions before deleting this topic.');if(b.action==='delete'&&!bank.some(q=>q.topic!==b.name&&[1,2,3].every(p=>bank.some(v=>v.topic===q.topic&&v.part===p))))return fail('Keep at least one complete speaking topic.');for(const q of bank.filter(q=>q.topic===b.name)){const updated={...q,topic:b.action==='rename'?b.replacement!:q.topic};await execute('INSERT INTO question_overrides (id,data,archived) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,archived=excluded.archived',q.id,JSON.stringify(updated),b.action==='delete'?1:0);}content.topics=content.topics.flatMap(t=>t!==b.name?[t]:b.action==='rename'?[b.replacement!]:[]);}
   await execute("INSERT INTO settings (key,value) VALUES ('site_content',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",JSON.stringify(content));await execute("INSERT INTO settings (key,value) VALUES ('site_content_revision','1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1");await audit('topic.'+b.action,b.name);return response({ok:true});
  }
  if(path==='admin/user'){
   const b=z.object({userId:z.string().min(1).max(200),action:z.enum(['ban','unban','delete-user','override-pass']),reason:z.string().min(8).max(1000),day:z.number().int().min(1).max(210).optional(),kind:z.enum(['daily','weekly','revision']).optional()}).parse(body);const target=(await rows('SELECT p.*,a.email FROM profiles p LEFT JOIN user_access a ON a.user_id=p.user_id WHERE p.user_id=?',b.userId))[0];if(!target)return fail('Learner not found.',404);if(b.userId===uid||target.email?.toLowerCase()===E().ADMIN_EMAIL?.toLowerCase())return fail('The owner account is protected from learner actions.',409);
   if(b.action==='override-pass'){if(!b.day||!b.kind||b.day>target.track)return fail('Choose a valid learning milestone.');if(b.kind==='daily')await execute('INSERT OR IGNORE INTO days (user_id,day,completed_at) VALUES (?,?,?)',b.userId,b.day,now());else{const content=await readContent(db());if(!content.exams.some(e=>e.kind===b.kind&&e.day===b.day))return fail('Choose an existing exam milestone.');await execute('INSERT INTO tests (id,user_id,milestone,kind,answers,completed_at) VALUES (?,?,?,?,?,?)',crypto.randomUUID(),b.userId,b.day,b.kind,JSON.stringify({override:true,practiceBand:null,reason:b.reason,actor:uid}),now());}}
   else{const status=b.action==='ban'?'banned':b.action==='unban'?'active':'deleted';const old=(await rows('SELECT status FROM user_access WHERE user_id=?',b.userId))[0];if(old?.status==='deleted')return fail('A deleted account cannot be restored by unbanning.',409);if(b.action==='delete-user'){const recordings=await rows('SELECT audio_key FROM attempts WHERE user_id=?',b.userId);for(const a of recordings)if(a.audio_key)await E().BUCKET?.delete(a.audio_key);for(const table of ['attempts','saved','days','tests','messages','usage','profiles'])await execute(`DELETE FROM ${table} WHERE user_id=?`,b.userId);}await execute('INSERT INTO user_access (user_id,email,status,reason,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET status=excluded.status,reason=excluded.reason,updated_at=excluded.updated_at',b.userId,target.email||'',status,b.reason,now());}
   await audit('user.'+b.action,JSON.stringify({userId:b.userId,reason:b.reason,day:b.day,kind:b.kind}));return response({ok:true});
  }
  if(path==='admin/announcement'){const b=z.object({message:z.string().trim().min(5).max(2000),active:z.boolean().default(true)}).parse(body);if(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(b.message))return fail('Announcement contains unsupported characters.');const value={id:crypto.randomUUID(),message:b.message,active:b.active,updatedAt:now()};await execute("INSERT INTO settings (key,value) VALUES ('global_announcement',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",JSON.stringify(value));await audit('announcement.publish',JSON.stringify({active:b.active,id:value.id}));return response({ok:true,announcement:value});}
  if(path==='admin/message'){const b=z.object({id:z.string().uuid(),reply:z.string().min(1).max(5000),status:z.enum(['open','answered','closed'])}).parse(body);if(/[\u0980-\u09ff]/.test(b.reply))return fail('Reply in English.');const m=(await rows('SELECT id FROM messages WHERE id=?',b.id))[0];if(!m)return fail('Message not found.',404);await execute('UPDATE messages SET reply=?,status=? WHERE id=?',b.reply,b.status,b.id);await audit('message.reply',b.id);return response({ok:true});}
  if(path==='admin/question'){
   const q=z.object({id:z.string().min(1).max(100),text:z.string().min(8).max(1000),part:z.number().int().min(1).max(3),topic:z.string().min(1).max(100),difficulty:z.string().max(50),duration:z.number().int().min(15).max(180),objective:z.string().max(1000),cue:z.array(z.string()).optional(),related:z.array(z.string())}).parse(body.question);if(body.archived&&(await readContent(db())).exams.some(e=>e.questionIds.includes(q.id)))return fail('Remove this question from custom exams before archiving it.');if(/[\u0980-\u09ff]/.test(q.text+q.objective+q.topic+(q.cue||[]).join(' ')))return fail('Questions must be written in English.');
   await execute('INSERT INTO question_overrides (id,data,archived) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,archived=excluded.archived',q.id,JSON.stringify(q),body.archived?1:0);
   await execute('INSERT INTO audit VALUES (?,?,?,?,?)',crypto.randomUUID(),uid,'question.update',q.id,now());return response({ok:true});
  }
 }
 return fail('Route not found.',404);
}
export async function GET(req:Request){try{return await handler(req)}catch(e){console.error('Speak Station GET failed',safeError(e));return fail('Your workspace could not load. Please try again.',503);}}
export async function POST(req:Request){try{return await handler(req)}catch(e){if(e instanceof RequestBoundaryError)return fail(e.message,e.status);if(e instanceof z.ZodError||e instanceof SyntaxError)return fail('Please check the submitted information.');console.error('Speak Station POST failed',safeError(e));return fail('This action could not finish. Please try again.',503);}}
