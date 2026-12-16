import assert from 'node:assert/strict';
import fs from 'node:fs';
import {loadTs} from './ts-loader.mjs';
const {assessSpeakingPart}=loadTs('app/lib/part-assessment.ts');
const criteria=(score=6)=>Object.fromEntries(['fluency','lexical','grammar','pronunciation'].map(k=>[k,{observation:'Evidence-based observation for '+k,score,evidence:['Speaker was audible and provided a relevant complete answer'],drill:'Practise one sentence and review the audio.'}]));
const makeResponse=ids=>({
 summary:'All answers addressed their assigned questions with some development.',
 strengths:['Clear responses'],priorities:['Use more examples'],
 corrections:[],gaps:[],vocabulary:[],correctedAnswer:'',structures:[],
 improved:'',criteria:criteria(),overall:null,
 transcript:'I want to speak about the topic because it is relevant to my daily life. I have different experiences and some useful examples to explain my opinion.',
 questionFeedback:ids.slice().reverse().map(id=>({questionId:id,transcript:'Original answer for '+id,correctedAnswer:'Corrected answer for '+id,improvedAnswer:'Better answer for '+id,comment:'Relevant response for '+id,corrections:[{original:'go',corrected:'went',explanation:'Past tense',category:'Grammar'}]}))
});
const build=(part,count)=>Array.from({length:count},(_,i)=>({question:{id:'test-p'+part+'-'+i,part,text:'Describe topic number '+i,cue:[],topic:'QA'},transcript:'My answer is relevant to this particular speaking question and includes a personal example.',audio:new Uint8Array([1,2,3,4,5,6]).buffer,mime:'audio/webm',duration:10}));
const prior=globalThis.fetch;
try{
 for(const [part,count] of [[1,4],[2,1],[3,6]]){
  const answers=build(part,count);let requests=0;
  globalThis.fetch=async(url,init)=>{requests++;assert(String(url).includes('generativelanguage.googleapis.com'));
   assert.equal(init.method,'POST');
   assert.equal(init.headers['x-goog-api-key'],'mock-key');
   const body=JSON.parse(init.body);
   assert.equal(body.contents[0].parts.filter(p=>p.inlineData).length,count,'one audio item per question');
   for(const answer of answers)assert(body.contents[0].parts.some(p=>p.text?.includes(answer.question.id)),'question IDs stay paired with audio');
   return new Response(JSON.stringify({candidates:[{content:{parts:[{text:JSON.stringify(makeResponse(answers.map(a=>a.question.id)))}]}}]}),{status:200,headers:{'content-type':'application/json'}});
  };
  const result=await assessSpeakingPart({GEMINI_API_KEY:'mock-key',AI_MODEL:'test-model'},part,answers);
  assert.equal(requests,1,'exactly ONE AI request per completed part');
  assert.equal(result.questionFeedback.length,count);
  assert.deepEqual(result.questionFeedback.map(q=>q.questionId),answers.map(q=>q.question.id),'responses map by question ID despite reversed order');
  assert.equal(result.questionFeedback[0].correctedAnswer,'Corrected answer for '+answers[0].question.id);
  assert.equal(result.questionFeedback[0].corrections[0].category,'Grammar');
  assert.equal(result.overall,6,'four rubric scores should generate the part practice band');
 }
 // Part 3 should recover automatically when the provider returns malformed JSON once.
 {
  const answers=build(3,6);let requests=0;
  globalThis.fetch=async()=>{requests++;if(requests===1)return new Response('{not-json',{status:200,headers:{'content-type':'application/json'}});return new Response(JSON.stringify({candidates:[{content:{parts:[{text:JSON.stringify(makeResponse(answers.map(a=>a.question.id)))}]}}]}),{status:200,headers:{'content-type':'application/json'}})};
  const recovered=await assessSpeakingPart({GEMINI_API_KEY:'mock-key',AI_MODEL:'test-model'},3,answers);
  assert.equal(requests,2,'Part 3 retries one malformed provider response automatically');
  assert.equal(recovered.questionFeedback.length,6,'recovered Part 3 still reviews every answer');
 }
 // A transient fetch/network failure is also retried without losing the audio payload.
 {
  const answers=build(2,1);let requests=0;
  globalThis.fetch=async()=>{requests++;if(requests===1)throw new TypeError('temporary network failure');return new Response(JSON.stringify({candidates:[{content:{parts:[{text:JSON.stringify(makeResponse(answers.map(a=>a.question.id)))}]}}]}),{status:200,headers:{'content-type':'application/json'}})};
  const recovered=await assessSpeakingPart({GEMINI_API_KEY:'mock-key',AI_MODEL:'test-model'},2,answers);
  assert.equal(requests,2,'transient network errors retry automatically');
  assert.equal(recovered.questionFeedback.length,1);
 }
 // Quota failures must not be retried blindly.
 {
  let requests=0;globalThis.fetch=async()=>{requests++;return new Response(JSON.stringify({error:{status:'RESOURCE_EXHAUSTED',message:'Quota exceeded'}}),{status:429,headers:{'content-type':'application/json'}})};
  let failed=false;try{await assessSpeakingPart({GEMINI_API_KEY:'mock-key',AI_MODEL:'test-model'},3,build(3,6))}catch{failed=true}
  assert(failed);assert.equal(requests,1,'429 quota failures are not automatically retried');
 }
 let failed=false;
 try{await assessSpeakingPart({GEMINI_API_KEY:''},1,build(1,4))}catch{failed=true}
 assert(failed,'missing provider secret must fail before trying to assess');
 console.log('PASS: all three Parts, exact question mapping, one AI request per part, four rubric scores and missing key');
}finally{globalThis.fetch=prior}

const apiSource=fs.readFileSync('app/api/[...path]/route.ts','utf8');
const workspaceSource=fs.readFileSync('app/workspace.tsx','utf8');
assert(apiSource.includes("runWithGeminiModelFallback(config,active=>transcribeAudio(active,bytes,audioMime(audio.type),language))"),'audio transcription must use dynamic Gemini model fallback');
assert(apiSource.includes("runWithGeminiModelFallback(config,active=>assessSpeakingPart(active,meta.part,answers))"),'learner speaking assessment must use dynamic Gemini model fallback');
assert(apiSource.includes("runWithGeminiModelFallback(config,active=>assessSpeakingPart(active,part as 1|2|3,evidence))"),'owner Part 1/2/3 audio diagnostics must exercise the same fallback path');
assert(apiSource.includes("if(config.GEMINI_API_KEY&&!refreshed)"),'stale saved model lists must trigger a fresh model discovery before giving up');
assert(apiSource.includes("if(storedSession.completed_at)"),'completed daily/weekly/revision results must be recoverable after a lost response');
assert(workspaceSource.includes("if(part===3&&session.list.every(q=>!!partReceipts.current[q.id]))await finalizeSpeakingSession()"),'Part 3 should automatically finalize once every signed part receipt is ready');
assert(workspaceSource.includes("bookNumber:activeBook?.number??session.day"),'book result persistence must not depend on a non-null UI book object');
assert(workspaceSource.includes("async function finalizeSpeakingSession()"),'all final result paths must use the same UI finalizer');
console.log('PASS: fresh Gemini model discovery, transcription/assessment/diagnostics fallback, automatic Part 3 finalization and recoverable result paths.');
