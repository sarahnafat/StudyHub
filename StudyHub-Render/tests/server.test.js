'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

process.env.NODE_ENV='test';
process.env.SHARED_EMAIL='glowbatch-test@example.test';
process.env.SHARED_PASSWORD='a-test-only-shared-password';
process.env.STUDYHUB_DATA_DIR=path.join(os.tmpdir(),`studyhub-test-${crypto.randomUUID()}`);
const { handleApi, db, yearStructure, statsData, DATA_DIR, UPLOAD_DIR } = require('../server');

const token='test-session-token';
db.prepare('INSERT INTO sessions(token_hash,expires_at) VALUES(?,?)').run(crypto.createHash('sha256').update(token).digest('hex'),Date.now()+60000);

async function call(method,url,body={},authenticated=true){
  const bytes=Buffer.from(body===undefined?'':JSON.stringify(body));
  const req={method,headers:{'content-length':String(bytes.length),...(authenticated?{cookie:`studyhub_session=${token}`}:{})},socket:{remoteAddress:'test'},async *[Symbol.asyncIterator](){if(bytes.length)yield bytes;}};
  const res={status:0,headers:{},body:'',writeHead(status,headers={}){this.status=status;this.headers=headers},end(value=''){this.body=Buffer.isBuffer(value)?value.toString():String(value)}};
  await handleApi(req,res,new URL(url,'http://localhost'));
  let data={};try{data=JSON.parse(res.body)}catch{}
  return{...res,data};
}

after(()=>{try{db.close()}catch{}});

test('seeds five years, three semesters each, and the seven requested Second Year subjects',()=>{
  const years=yearStructure();
  assert.equal(years.length,5);
  assert.deepEqual(years.map(y=>y.semesters.length),[3,3,3,3,3]);
  const second=years.find(y=>y.name==='Second Year');
  assert.deepEqual(second.semesters[0].subjects.map(s=>s.name),['H&N','H&N Lab','Pathology','Histology','Histology Lab','Oral Physiology','Dental Anatomy']);
  assert.equal(second.semesters[1].subjects.length,0);
});

test('shared login creates a session and protected endpoints reject anonymous requests',async()=>{
  const denied=await assert.rejects(call('GET','/api/bootstrap',{},false),e=>e.status===401);
  assert.equal(denied,undefined);
  const login=await call('POST','/api/login',{email:process.env.SHARED_EMAIL,password:process.env.SHARED_PASSWORD},false);
  assert.equal(login.status,200);
  assert.match(login.headers['Set-Cookie'],/HttpOnly/);
});

test('chapters, persistent resources, quiz scoring, calendar, discussion, search, and stats work',async()=>{
  const subject=yearStructure().find(y=>y.name==='Second Year').semesters[0].subjects.find(s=>s.name==='Histology');
  const chapter=await call('POST',`/api/subjects/${subject.id}/chapters`,{number:'1',title:'Tissues',description:'Introductory chapter',estimatedMinutes:40,difficulty:'Easy'});
  assert.equal(chapter.status,201);
  const chapterId=chapter.data.id;
  const upload=await call('POST',`/api/subjects/${subject.id}/resources`,{room:'files',title:'Tissue notes',fileName:'notes.pdf',mimeType:'application/pdf',category:'Chapter Notes',chapterId,uploader:'Student A',data:Buffer.from('%PDF-test').toString('base64')});
  assert.equal(upload.status,201);
  const resources=await call('GET',`/api/subjects/${subject.id}/resources?room=files`);
  assert.equal(resources.data.length,1);
  assert.equal(fs.readFileSync(path.join(UPLOAD_DIR,resources.data[0].stored_name),'utf8'),'%PDF-test');
  await call('PUT',`/api/resources/${upload.data.id}`,{title:'Updated tissue notes',category:'Summaries',uploader:'Student A',chapterId});
  assert.equal((await call('GET',`/api/resources/${upload.data.id}`)).data.title,'Updated tissue notes');
  await call('POST',`/api/resources/${upload.data.id}/replace`,{fileName:'revised.pdf',mimeType:'application/pdf',data:Buffer.from('%PDF-revised').toString('base64')});
  const replaced=(await call('GET',`/api/resources/${upload.data.id}`)).data;
  assert.equal(replaced.original_name,'revised.pdf');
  assert.equal(fs.readFileSync(path.join(UPLOAD_DIR,replaced.stored_name),'utf8'),'%PDF-revised');

  const questions=Array.from({length:5},(_,i)=>({prompt:`Question ${i+1}`,options:['A','B','C','D'],correctIndex:2,explanation:'Because option C is correct.'}));
  const quiz=await call('POST',`/api/subjects/${subject.id}/quizzes`,{title:'Quick histology quiz',quizType:'quick',chapterId,questions});
  assert.equal(quiz.status,201);
  const publicQuiz=await call('GET',`/api/quizzes/${quiz.data.id}`);
  assert.equal(publicQuiz.data.questions[0].correctIndex,null);
  const editQuiz=await call('GET',`/api/quizzes/${quiz.data.id}/edit`);
  assert.equal(editQuiz.data.questions[0].correctIndex,2);
  await call('PUT',`/api/quizzes/${quiz.data.id}`,{title:'Updated quiz',quizType:'quick',chapterId,questions});
  assert.equal((await call('GET',`/api/quizzes/${quiz.data.id}`)).data.title,'Updated quiz');
  const score=await call('POST',`/api/quizzes/${quiz.data.id}/submit`,{answers:editQuiz.data.questions.map(q=>({questionId:q.id,answerIndex:2}))});
  assert.equal(score.data.percentage,100);
  await assert.rejects(call('POST',`/api/subjects/${subject.id}/quizzes`,{title:'Bad quick quiz',quizType:'quick',questions:questions.slice(0,4)}),e=>e.status===400);

  const exam=await call('POST','/api/exams',{title:'Histology midterm',subjectId:subject.id,examType:'Midterm',startsAt:new Date(Date.now()+86400000).toISOString()});
  assert.equal(exam.status,201);
  assert.equal((await call('GET','/api/exams')).data.length,1);
  await call('PUT',`/api/exams/${exam.data.id}`,{title:'Revised histology midterm',subjectId:subject.id,examType:'Final',startsAt:new Date(Date.now()+172800000).toISOString()});
  assert.equal((await call('GET','/api/exams')).data[0].title,'Revised histology midterm');

  const post=await call('POST','/api/discussions',{subjectId:subject.id,title:'Question about tissue layers',body:'Can someone explain the layers?',author:'Student B'});
  const reply=await call('POST',`/api/discussions/${post.data.id}/replies`,{body:'Here is a helpful explanation.',author:'Student C'});
  assert.equal(reply.status,201);
  const useful=await call('POST',`/api/replies/${reply.data.id}/useful`,{});
  assert.equal(useful.data.useful,true);
  assert.equal((await call('GET','/api/discussions?q=tissue')).data.length,1);
  assert.equal((await call('GET',`/api/discussions/${post.data.id}`)).data.replies[0].useful,1);

  await call('POST','/api/progress',{deviceId:'12345678-1234-1234-1234-123456789012',chapterId,status:'Completed'});
  const stats=await call('GET','/api/stats');
  assert.equal(stats.data.counts.resources,1);
  assert.equal(stats.data.counts.completed_chapters,1);
  assert.equal(stats.data.counts.quizzes,1);
  assert.ok(stats.data.topAccessed.some(x=>x.name==='Histology'&&x.count>0));
  assert.ok(stats.data.topUploaded.some(x=>x.name==='Student A'));
  assert.ok((await call('GET','/api/search?q=notes')).data.some(x=>x.title==='Updated tissue notes'));

  await call('PUT',`/api/chapters/${chapterId}`,{number:'1',title:'Updated tissues',description:'Updated description',estimatedMinutes:50,difficulty:'Medium'});
  assert.equal((await call('GET',`/api/subjects/${subject.id}/chapters`)).data[0].title,'Updated tissues');
  await call('DELETE',`/api/replies/${reply.data.id}`);
  await call('DELETE',`/api/discussions/${post.data.id}`);
  await call('DELETE',`/api/quizzes/${quiz.data.id}`);
  await call('DELETE',`/api/exams/${exam.data.id}`);
  await call('DELETE',`/api/chapters/${chapterId}`);
  await call('DELETE',`/api/progress?deviceId=12345678-1234-1234-1234-123456789012`);
  await call('DELETE',`/api/resources/${upload.data.id}`);
  assert.equal((await call('GET',`/api/subjects/${subject.id}/resources?room=files`)).data.length,0);
  assert.equal(fs.readdirSync(UPLOAD_DIR).length,0);
});
