'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = __dirname;
const STATIC_FILES = new Set(['index.html','style.css','app.js']);
// Load a local .env file when present. Production secrets should be set by the host.
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match && !Object.hasOwn(process.env, match[1])) process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

const DATA_DIR = path.resolve(process.env.STUDYHUB_DATA_DIR || path.join(ROOT, 'data'));
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'studyhub.sqlite');
const PORT = Number(process.env.PORT || 4173);
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB || 100) * 1024 * 1024;
const SESSION_DAYS = Number(process.env.SESSION_DAYS || 14);
const PREVIEW_MODE = process.env.NODE_ENV !== 'production' && process.env.STUDYHUB_PREVIEW_MODE === 'true';

// Supabase Storage (persistent cloud storage for uploaded files)
const SUPABASE_URL = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_SERVICE_KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const SUPABASE_BUCKET = String(process.env.SUPABASE_BUCKET || 'studyhub-files').trim();
const USE_SUPABASE_STORAGE = Boolean(SUPABASE_URL && SUPABASE_SERVICE_KEY);

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS years (id INTEGER PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS semesters (id INTEGER PRIMARY KEY, year_id INTEGER NOT NULL REFERENCES years(id) ON DELETE CASCADE, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS subjects (id INTEGER PRIMARY KEY, semester_id INTEGER NOT NULL REFERENCES semesters(id) ON DELETE CASCADE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS chapters (id INTEGER PRIMARY KEY, subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE, number TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', estimated_minutes INTEGER NOT NULL DEFAULT 0, difficulty TEXT NOT NULL DEFAULT 'Medium', created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS resources (id INTEGER PRIMARY KEY, subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE, room TEXT NOT NULL CHECK(room IN ('recordings','files','scientific')), title TEXT NOT NULL, chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL, category TEXT NOT NULL DEFAULT 'Additional Resources', original_name TEXT NOT NULL, stored_name TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL, uploader TEXT NOT NULL DEFAULT '', duration TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS quizzes (id INTEGER PRIMARY KEY, subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE, chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL, title TEXT NOT NULL, quiz_type TEXT NOT NULL DEFAULT 'quick', timer_minutes INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS questions (id INTEGER PRIMARY KEY, quiz_id INTEGER NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE, prompt TEXT NOT NULL, options_json TEXT NOT NULL, correct_index INTEGER NOT NULL DEFAULT 0, explanation TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS exams (id INTEGER PRIMARY KEY, title TEXT NOT NULL, subject_id INTEGER REFERENCES subjects(id) ON DELETE SET NULL, exam_type TEXT NOT NULL DEFAULT 'Quiz', starts_at TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS posts (id INTEGER PRIMARY KEY, subject_id INTEGER REFERENCES subjects(id) ON DELETE SET NULL, title TEXT NOT NULL, body TEXT NOT NULL, author TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS replies (id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, body TEXT NOT NULL, author TEXT NOT NULL DEFAULT '', useful INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS study_sessions (id INTEGER PRIMARY KEY, subject_id INTEGER REFERENCES subjects(id) ON DELETE SET NULL, chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL, seconds INTEGER NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS study_progress (device_id TEXT NOT NULL, chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE, status TEXT NOT NULL CHECK(status IN ('Not Started','In Progress','Completed')), updated_at TEXT NOT NULL, PRIMARY KEY(device_id,chapter_id));
  CREATE TABLE IF NOT EXISTS subject_visits (id INTEGER PRIMARY KEY, subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, role TEXT NOT NULL DEFAULT 'student', email TEXT NOT NULL DEFAULT '');
`);

const now = () => new Date().toISOString();
const stmt = (sql) => db.prepare(sql);
const sessionColumns = new Set(stmt('PRAGMA table_info(sessions)').all().map(column => column.name));
if (!sessionColumns.has('role')) db.exec("ALTER TABLE sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'student'");
if (!sessionColumns.has('email')) db.exec("ALTER TABLE sessions ADD COLUMN email TEXT NOT NULL DEFAULT ''");
const allYears = stmt('SELECT id,name,position FROM years ORDER BY position,id').all();
if (!allYears.length) {
  const insertYear = stmt('INSERT INTO years(name,position) VALUES(?,?)');
  const insertSemester = stmt('INSERT INTO semesters(year_id,name,position) VALUES(?,?,?)');
  const insertSubject = stmt('INSERT INTO subjects(semester_id,name,position) VALUES(?,?,?)');
  const semesterNames = ['Semester 1', 'Summer Semester', 'Semester 2'];
  for (let y = 1; y <= 5; y++) {
    const year = insertYear.run(`${['First','Second','Third','Fourth','Fifth'][y-1]} Year`, y);
    for (let s = 0; s < semesterNames.length; s++) {
      const semester = insertSemester.run(Number(year.lastInsertRowid), semesterNames[s], s + 1);
      if (y === 2 && s === 0) ['H&N','H&N Lab','Pathology','Histology','Histology Lab','Oral Physiology','Dental Anatomy'].forEach((name, index) => insertSubject.run(Number(semester.lastInsertRowid), name, index + 1));
    }
  }
}

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const mimeTypes = { '.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp' };
const loginFailures = new Map();

function json(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store', ...headers });
  res.end(body);
}
function cookie(res, value, maxAge) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `studyhub_session=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`);
}
function clearCookie(res) { cookie(res, '', 0); }
function cookieValue(req, name) {
  const raw = req.headers.cookie || '';
  const part = raw.split(';').map(v => v.trim()).find(v => v.startsWith(`${name}=`));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : '';
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function sessionUser(req) {
  if(PREVIEW_MODE)return { role:'admin', email:'preview' };
  const token = cookieValue(req, 'studyhub_session');
  if (!token) return null;
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const row = stmt('SELECT expires_at,role,email FROM sessions WHERE token_hash=?').get(hash);
  if (!row || row.expires_at < Date.now()) { if (row) stmt('DELETE FROM sessions WHERE token_hash=?').run(hash); return null; }
  return { role:row.role==='admin'?'admin':'student', email:row.email||'' };
}
function authenticated(req) { return Boolean(sessionUser(req)); }
function studentWriteAllowed(route, method) {
  return (method==='POST'&&/^\/api\/quizzes\/\d+\/submit$/.test(route)) ||
    (route==='/api/study-sessions'&&method==='POST') ||
    (route==='/api/progress'&&['POST','DELETE'].includes(method));
}
async function readBody(req, limit = Math.ceil(MAX_UPLOAD_BYTES * 1.4) + 2 * 1024 * 1024) {
  const length = Number(req.headers['content-length'] || 0);
  if (length > limit) throw new HttpError(413, 'The request is larger than the upload limit.');
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'The request is larger than the upload limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function readJson(req) {
  const buffer = await readBody(req);
  if (!buffer.length) return {};
  try { return JSON.parse(buffer.toString('utf8')); } catch { throw new HttpError(400, 'Invalid JSON request.'); }
}
const int = (value, fallback = 0) => Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback;
const text = (value, max = 500) => String(value ?? '').trim().slice(0, max);
function required(value, label, max = 500) { const result = text(value, max); if (!result) throw new HttpError(400, `${label} is required.`); return result; }

function prepareUploadPayload(rawData, rawMimeType, fileName) {
  const encoded = String(rawData || '');
  const comma = encoded.indexOf(',');
  const payload = comma >= 0 ? encoded.slice(comma + 1) : encoded;
  const bytes = Buffer.from(payload, 'base64');
  if (!bytes.length) throw new HttpError(400, 'Choose a file to upload.');
  if (bytes.length > MAX_UPLOAD_BYTES) {
    throw new HttpError(413, `File exceeds ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB.`);
  }
  const mimeType = text(rawMimeType, 150) || 'application/octet-stream';
  const stored = `${crypto.randomUUID()}${path.extname(fileName).slice(0, 12)}`;
  return { bytes, mimeType, stored };
}

async function saveUploadedFile(stored, bytes, mimeType) {
  if (USE_SUPABASE_STORAGE) {
    const objectPath = encodeURIComponent(stored);
    const resp = await fetch(`${SUPABASE_URL}/storage/v1/object/${encodeURIComponent(SUPABASE_BUCKET)}/${objectPath}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        apikey: SUPABASE_SERVICE_KEY,
        'Content-Type': mimeType,
        'x-upsert': 'true'
      },
      body: bytes
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new HttpError(502, `Failed to upload file to cloud storage (${resp.status}): ${errText.slice(0, 200)}`);
    }
    return;
  }
  fs.writeFileSync(path.join(UPLOAD_DIR, stored), bytes, { flag: 'wx' });
}

async function removeStoredFile(storedName) {
  const safeName = path.basename(String(storedName || ''));
  if (!safeName) return;
  if (USE_SUPABASE_STORAGE) {
    try {
      await fetch(`${SUPABASE_URL}/storage/v1/object/${encodeURIComponent(SUPABASE_BUCKET)}/${encodeURIComponent(safeName)}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
          apikey: SUPABASE_SERVICE_KEY
        }
      });
    } catch {}
    return;
  }
  try { fs.unlinkSync(path.join(UPLOAD_DIR, safeName)); } catch {}
}

async function streamStoredFile(res, row, download) {
  const safeName = path.basename(String(row.stored_name || ''));
  const disposition = download ? 'attachment' : 'inline';
  const headers = {
    'Content-Type': row.mime_type,
    'Content-Disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(row.original_name)}`,
    'Cache-Control': 'private, max-age=300'
  };
  if (USE_SUPABASE_STORAGE) {
    const resp = await fetch(`${SUPABASE_URL}/storage/v1/object/${encodeURIComponent(SUPABASE_BUCKET)}/${encodeURIComponent(safeName)}`, {
      headers: {
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        apikey: SUPABASE_SERVICE_KEY
      }
    });
    if (!resp.ok || !resp.body) throw new HttpError(404, 'Stored file is missing.');
    if (row.size) headers['Content-Length'] = row.size;
    res.writeHead(200, headers);
    for await (const chunk of resp.body) res.write(chunk);
    res.end();
    return;
  }
  const filePath = path.join(UPLOAD_DIR, safeName);
  if (!fs.existsSync(filePath)) throw new HttpError(404, 'Stored file is missing.');
  headers['Content-Length'] = row.size;
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

function getSubject(id) { const s = stmt('SELECT s.*, sem.year_id, sem.name AS semester_name, y.name AS year_name FROM subjects s JOIN semesters sem ON sem.id=s.semester_id JOIN years y ON y.id=sem.year_id WHERE s.id=?').get(int(id)); if (!s) throw new HttpError(404, 'Subject not found.'); return s; }
async function deleteFilesForSubject(id) { for (const file of stmt('SELECT stored_name FROM resources WHERE subject_id=?').all(id)) await removeStoredFile(file.stored_name); }
async function deleteFilesForYear(id) { for (const row of stmt('SELECT s.id FROM subjects s JOIN semesters sem ON sem.id=s.semester_id WHERE sem.year_id=?').all(id)) await deleteFilesForSubject(row.id); }
async function deleteFilesForSemester(id) { for (const row of stmt('SELECT id FROM subjects WHERE semester_id=?').all(id)) await deleteFilesForSubject(row.id); }
function yearStructure() {
  return stmt('SELECT y.id AS year_id,y.name AS year_name,sem.id AS semester_id,sem.name AS semester_name,s.id AS subject_id,s.name AS subject_name,s.description AS subject_description FROM years y LEFT JOIN semesters sem ON sem.year_id=y.id LEFT JOIN subjects s ON s.semester_id=sem.id ORDER BY y.position,sem.position,s.position,s.id').all().reduce((years,row)=>{
    let year=years.at(-1); if (!year || year.id!==row.year_id) { year={id:row.year_id,name:row.year_name,semesters:[]}; years.push(year); }
    if (row.semester_id!==null) { let semester=year.semesters.at(-1); if(!semester||semester.id!==row.semester_id){semester={id:row.semester_id,name:row.semester_name,subjects:[]};year.semesters.push(semester);} if(row.subject_id!==null)semester.subjects.push({id:row.subject_id,name:row.subject_name,description:row.subject_description}); }
    return years;
  },[]);
}
function resourceInfo(row) { return { ...row, downloadUrl:`/api/resources/${row.id}/file?download=1`, previewUrl:`/api/resources/${row.id}/file` }; }
function questionsForQuiz(id, reveal = false) {
  return stmt(`SELECT id,prompt,options_json,${reveal?'correct_index,explanation':'NULL AS correct_index,NULL AS explanation'},position FROM questions WHERE quiz_id=? ORDER BY position,id`).all(id).map(q=>({ id:q.id,prompt:q.prompt,options:JSON.parse(q.options_json),correctIndex:q.correct_index,explanation:q.explanation }));
}
function addQuestions(quizId, questions) {
  if (!Array.isArray(questions)) return;
  const insert=stmt('INSERT INTO questions(quiz_id,prompt,options_json,correct_index,explanation,position) VALUES(?,?,?,?,?,?)');
  questions.forEach((q,i)=>{ const options=Array.isArray(q.options)?q.options.map(x=>text(x,500)).filter(Boolean):[]; if(!text(q.prompt,2000)||options.length<2) return; insert.run(quizId,text(q.prompt,2000),JSON.stringify(options),Math.max(0,Math.min(options.length-1,int(q.correctIndex))),text(q.explanation,2000),i+1); });
}
function validateQuizQuestions(type, questions) {
  if (!Array.isArray(questions) || !questions.length) throw new HttpError(400,'Add at least one question.');
  const requiredCount=type==='quick'?5:type==='standard'?10:0;
  if(requiredCount&&questions.length!==requiredCount)throw new HttpError(400,`${type==='quick'?'Quick quizzes need 5':'Standard quizzes need 10'} questions.`);
  for(const q of questions){const options=Array.isArray(q.options)?q.options.map(x=>text(x,500)).filter(Boolean):[];if(!text(q.prompt,2000)||options.length!==4)throw new HttpError(400,'Each multiple-choice question needs a question and four answer options.');}
}
function statsData() {
  const counts=stmt(`SELECT (SELECT COUNT(*) FROM resources) AS resources,(SELECT COUNT(*) FROM resources WHERE room='recordings') AS recordings,(SELECT COUNT(*) FROM chapters) AS chapters,(SELECT COUNT(*) FROM study_progress WHERE status='Completed') AS completed_chapters,(SELECT COUNT(*) FROM quizzes) AS quizzes,(SELECT COUNT(*) FROM study_sessions) AS sessions,(SELECT COALESCE(SUM(seconds),0) FROM study_sessions) AS study_seconds,(SELECT COUNT(*) FROM posts) AS discussions`).get();
  const top=stmt(`SELECT s.name,COUNT(r.id) AS count FROM subjects s LEFT JOIN resources r ON r.subject_id=s.id GROUP BY s.id ORDER BY count DESC,s.name LIMIT 5`).all();
  const topAccessed=stmt(`SELECT s.name,COUNT(v.id) AS count FROM subjects s LEFT JOIN subject_visits v ON v.subject_id=s.id GROUP BY s.id ORDER BY count DESC,s.name LIMIT 5`).all();
  const topUploaded=stmt(`SELECT uploader AS name,COUNT(*) AS count FROM resources WHERE TRIM(uploader)<>'' GROUP BY uploader ORDER BY count DESC,uploader LIMIT 5`).all();
  const recent=stmt(`SELECT r.id,r.title,r.room,r.original_name,r.mime_type,r.size,r.uploader,r.created_at,s.name AS subject_name FROM resources r JOIN subjects s ON s.id=r.subject_id ORDER BY r.created_at DESC LIMIT 8`).all().map(resourceInfo);
  return { counts, topSubjects:top, topAccessed, topUploaded, recent };
}

async function handleApi(req, res, url) {
  const route=url.pathname;
  if (route==='/api/me' && req.method==='GET') { const user=sessionUser(req); return json(res,200,{authenticated:Boolean(user),configured:Boolean(process.env.SHARED_EMAIL&&process.env.SHARED_PASSWORD),adminConfigured:Boolean(process.env.ADMIN_EMAIL&&process.env.ADMIN_PASSWORD),user:user?{role:user.role,email:user.email}:null,maxUploadMb:Number(process.env.MAX_UPLOAD_MB||100)}); }
  if (route==='/api/login' && req.method==='POST') {
    const input=await readJson(req);
    if((!process.env.SHARED_EMAIL||!process.env.SHARED_PASSWORD)&&(!process.env.ADMIN_EMAIL||!process.env.ADMIN_PASSWORD)) return json(res,503,{error:'Login credentials are not configured yet.'});
    const ip=req.socket.remoteAddress||'unknown';const recent=(loginFailures.get(ip)||[]).filter(t=>Date.now()-t<10*60*1000);if(recent.length>=10)return json(res,429,{error:'Too many attempts. Try again in a few minutes.'});
    const email=text(input.email,250).toLowerCase();const password=String(input.password??'');
    const isAdmin=Boolean(process.env.ADMIN_EMAIL&&process.env.ADMIN_PASSWORD&&safeEqual(email,process.env.ADMIN_EMAIL.toLowerCase())&&safeEqual(password,process.env.ADMIN_PASSWORD));
    const isStudent=Boolean(process.env.SHARED_EMAIL&&process.env.SHARED_PASSWORD&&safeEqual(email,process.env.SHARED_EMAIL.toLowerCase())&&safeEqual(password,process.env.SHARED_PASSWORD));
    if(!isAdmin&&!isStudent){recent.push(Date.now());loginFailures.set(ip,recent);return json(res,401,{error:'Email or password is incorrect.'});}
    loginFailures.delete(ip);
    const token=crypto.randomBytes(32).toString('base64url'); const hash=crypto.createHash('sha256').update(token).digest('hex'); const expires=Date.now()+SESSION_DAYS*86400000;
    const role=isAdmin?'admin':'student';
    stmt('INSERT OR REPLACE INTO sessions(token_hash,expires_at,role,email) VALUES(?,?,?,?)').run(hash,expires,role,email);
    return json(res,200,{ok:true,user:{role,email}},{'Set-Cookie':`studyhub_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS*86400}${process.env.NODE_ENV==='production'?'; Secure':''}`});
  }
  if(route==='/api/logout'&&req.method==='POST'){ const token=cookieValue(req,'studyhub_session');if(token)stmt('DELETE FROM sessions WHERE token_hash=?').run(crypto.createHash('sha256').update(token).digest('hex'));clearCookie(res);return json(res,200,{ok:true}); }
  if(!authenticated(req)) throw new HttpError(401,'Please sign in to continue.');
  const user=sessionUser(req);
  if(user.role!=='admin'&&req.method==='GET'&&/^\/api\/quizzes\/\d+\/edit$/.test(route)) throw new HttpError(403,'Only the administrator can manage shared content.');
  if(user.role!=='admin'&&!['GET','HEAD'].includes(req.method)&&!studentWriteAllowed(route,req.method)) throw new HttpError(403,'Only the administrator can manage shared content.');

  if(route==='/api/bootstrap'&&req.method==='GET') return json(res,200,{years:yearStructure(),stats:statsData(),upcomingExams:stmt(`SELECT e.*,s.name AS subject_name FROM exams e LEFT JOIN subjects s ON s.id=e.subject_id WHERE datetime(e.starts_at)>=datetime('now') ORDER BY e.starts_at LIMIT 5`).all()});
  if(route==='/api/stats'&&req.method==='GET') return json(res,200,statsData());
  if(route==='/api/saved'&&req.method==='GET'){const ids=(url.searchParams.get('ids')||'').split(',').map(Number).filter(x=>Number.isInteger(x)&&x>0).slice(0,200);if(!ids.length)return json(res,200,[]);const marks=ids.map(()=>'?').join(',');return json(res,200,stmt(`SELECT r.*,c.title AS chapter_title,s.name AS subject_name FROM resources r LEFT JOIN chapters c ON c.id=r.chapter_id JOIN subjects s ON s.id=r.subject_id WHERE r.id IN (${marks})`).all(...ids).map(resourceInfo));}

  if(route==='/api/years'&&req.method==='POST'){const d=await readJson(req);const name=required(d.name,'Year name');const max=int(stmt('SELECT COALESCE(MAX(position),0) n FROM years').get().n);const r=stmt('INSERT INTO years(name,position) VALUES(?,?)').run(name,max+1);return json(res,201,{id:Number(r.lastInsertRowid),name});}
  let m=route.match(/^\/api\/years\/(\d+)$/);
  if(m&&req.method==='PUT'){const d=await readJson(req);stmt('UPDATE years SET name=? WHERE id=?').run(required(d.name,'Year name'),int(m[1]));return json(res,200,{ok:true});}
  if(m&&req.method==='DELETE'){const id=int(m[1]);await deleteFilesForYear(id);stmt('DELETE FROM years WHERE id=?').run(id);return json(res,200,{ok:true});}
  if(route==='/api/semesters'&&req.method==='POST'){const d=await readJson(req);if(!stmt('SELECT id FROM years WHERE id=?').get(int(d.yearId)))throw new HttpError(404,'Year not found.');const max=int(stmt('SELECT COALESCE(MAX(position),0) n FROM semesters WHERE year_id=?').get(int(d.yearId)).n);const r=stmt('INSERT INTO semesters(year_id,name,position) VALUES(?,?,?)').run(int(d.yearId),required(d.name,'Semester name'),max+1);return json(res,201,{id:Number(r.lastInsertRowid)});}
  m=route.match(/^\/api\/semesters\/(\d+)$/);
  if(m&&req.method==='PUT'){const d=await readJson(req);stmt('UPDATE semesters SET name=?,year_id=? WHERE id=?').run(required(d.name,'Semester name'),int(d.yearId),int(m[1]));return json(res,200,{ok:true});}
  if(m&&req.method==='DELETE'){await deleteFilesForSemester(int(m[1]));stmt('DELETE FROM semesters WHERE id=?').run(int(m[1]));return json(res,200,{ok:true});}

  if(route==='/api/subjects'&&req.method==='POST'){const d=await readJson(req);if(!stmt('SELECT id FROM semesters WHERE id=?').get(int(d.semesterId)))throw new HttpError(404,'Semester not found.');const max=int(stmt('SELECT COALESCE(MAX(position),0) n FROM subjects WHERE semester_id=?').get(int(d.semesterId)).n);const r=stmt('INSERT INTO subjects(semester_id,name,description,position) VALUES(?,?,?,?)').run(int(d.semesterId),required(d.name,'Subject name'),text(d.description,2000),max+1);return json(res,201,{id:Number(r.lastInsertRowid)});}
  m=route.match(/^\/api\/subjects\/(\d+)$/);
  if(m&&req.method==='PUT'){const d=await readJson(req);const id=int(m[1]);getSubject(id);stmt('UPDATE subjects SET name=?,description=?,semester_id=? WHERE id=?').run(required(d.name,'Subject name'),text(d.description,2000),int(d.semesterId),id);return json(res,200,{ok:true});}
  if(m&&req.method==='DELETE'){const id=int(m[1]);await deleteFilesForSubject(id);stmt('DELETE FROM subjects WHERE id=?').run(id);return json(res,200,{ok:true});}

  m=route.match(/^\/api\/subjects\/(\d+)\/resources$/);
  if(m&&req.method==='GET'){const sid=int(m[1]);getSubject(sid);stmt('INSERT INTO subject_visits(subject_id,created_at) VALUES(?,?)').run(sid,now());const room=url.searchParams.get('room');const q=url.searchParams.get('q');const chapterId=url.searchParams.get('chapterId');let sql='SELECT r.*,c.title AS chapter_title,s.name AS subject_name FROM resources r LEFT JOIN chapters c ON c.id=r.chapter_id JOIN subjects s ON s.id=r.subject_id WHERE r.subject_id=?';const args=[sid];if(room){sql+=' AND r.room=?';args.push(room);}if(chapterId){sql+=' AND r.chapter_id=?';args.push(int(chapterId));}if(q){sql+=' AND (r.title LIKE ? OR r.original_name LIKE ? OR r.category LIKE ? OR c.title LIKE ?)';args.push(`%${q}%`,`%${q}%`,`%${q}%`,`%${q}%`);}sql+=' ORDER BY r.created_at DESC';return json(res,200,stmt(sql).all(...args).map(resourceInfo));}
  if(m&&req.method==='POST'){
    const sid=int(m[1]);getSubject(sid);const d=await readJson(req);const room=['recordings','files','scientific'].includes(d.room)?d.room:'files';const fileName=required(d.fileName||d.filename,'File name',500);
    const { bytes, mimeType, stored } = prepareUploadPayload(d.data, d.mimeType, fileName);
    await saveUploadedFile(stored, bytes, mimeType);
    const r=stmt('INSERT INTO resources(subject_id,room,title,chapter_id,category,original_name,stored_name,mime_type,size,uploader,duration,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(sid,room,text(d.title||path.parse(fileName).name,500)||fileName,d.chapterId?int(d.chapterId):null,text(d.category,100)||'Additional Resources',path.basename(fileName),stored,mimeType,bytes.length,text(d.uploader,120),text(d.duration,80),now());return json(res,201,{id:Number(r.lastInsertRowid)});
  }
  m=route.match(/^\/api\/resources\/(\d+)$/);
  if(m&&req.method==='GET'){const row=stmt('SELECT r.*,c.title AS chapter_title,s.name AS subject_name FROM resources r LEFT JOIN chapters c ON c.id=r.chapter_id JOIN subjects s ON s.id=r.subject_id WHERE r.id=?').get(int(m[1]));if(!row)throw new HttpError(404,'Resource not found.');return json(res,200,resourceInfo(row));}
  if(m&&req.method==='PUT'){const d=await readJson(req);const id=int(m[1]);if(!stmt('SELECT id FROM resources WHERE id=?').get(id))throw new HttpError(404,'Resource not found.');stmt('UPDATE resources SET title=?,category=?,uploader=?,duration=?,chapter_id=? WHERE id=?').run(required(d.title,'Title',500),text(d.category,100),text(d.uploader,120),text(d.duration,80),d.chapterId?int(d.chapterId):null,id);return json(res,200,{ok:true});}
  if(m&&req.method==='DELETE'){const id=int(m[1]);const row=stmt('SELECT stored_name FROM resources WHERE id=?').get(id);if(row){stmt('DELETE FROM resources WHERE id=?').run(id);await removeStoredFile(row.stored_name);}return json(res,200,{ok:true});}
  m=route.match(/^\/api\/resources\/(\d+)\/replace$/);
  if(m&&req.method==='POST'){const id=int(m[1]);const row=stmt('SELECT stored_name,original_name FROM resources WHERE id=?').get(id);if(!row)throw new HttpError(404,'Resource not found.');const d=await readJson(req);const name=path.basename(required(d.fileName,'File name',500));
    const { bytes, mimeType, stored } = prepareUploadPayload(d.data, d.mimeType, name);
    await saveUploadedFile(stored, bytes, mimeType);
    stmt('UPDATE resources SET original_name=?,stored_name=?,mime_type=?,size=?,created_at=? WHERE id=?').run(name,stored,mimeType,bytes.length,now(),id);
    await removeStoredFile(row.stored_name);
    return json(res,200,{ok:true});
  }
  m=route.match(/^\/api\/resources\/(\d+)\/file$/);
  if(m&&req.method==='GET'){
    const row=stmt('SELECT original_name,stored_name,mime_type,size FROM resources WHERE id=?').get(int(m[1]));if(!row)throw new HttpError(404,'File not found.');
    await streamStoredFile(res, row, url.searchParams.has('download'));
    return;
  }

  m=route.match(/^\/api\/subjects\/(\d+)\/chapters$/);
  if(m&&req.method==='GET'){getSubject(int(m[1]));return json(res,200,stmt(`SELECT c.*,(SELECT COUNT(*) FROM resources r WHERE r.chapter_id=c.id AND r.room='files') AS file_count,(SELECT COUNT(*) FROM resources r WHERE r.chapter_id=c.id AND r.room='recordings') AS recording_count FROM chapters c WHERE c.subject_id=? ORDER BY CAST(c.number AS INTEGER),c.id`).all(int(m[1])));}
  if(m&&req.method==='POST'){const d=await readJson(req);const r=stmt('INSERT INTO chapters(subject_id,number,title,description,estimated_minutes,difficulty,created_at) VALUES(?,?,?,?,?,?,?)').run(int(m[1]),text(d.number,30),required(d.title,'Chapter title'),text(d.description,3000),Math.max(0,int(d.estimatedMinutes)),text(d.difficulty,30)||'Medium',now());return json(res,201,{id:Number(r.lastInsertRowid)});}
  m=route.match(/^\/api\/chapters\/(\d+)$/);
  if(m&&req.method==='PUT'){const d=await readJson(req);stmt('UPDATE chapters SET number=?,title=?,description=?,estimated_minutes=?,difficulty=? WHERE id=?').run(text(d.number,30),required(d.title,'Chapter title'),text(d.description,3000),Math.max(0,int(d.estimatedMinutes)),text(d.difficulty,30)||'Medium',int(m[1]));return json(res,200,{ok:true});}
  if(m&&req.method==='DELETE'){stmt('DELETE FROM chapters WHERE id=?').run(int(m[1]));return json(res,200,{ok:true});}

  m=route.match(/^\/api\/subjects\/(\d+)\/quizzes$/);
  if(m&&req.method==='GET'){getSubject(int(m[1]));return json(res,200,stmt('SELECT q.*,c.title AS chapter_title,(SELECT COUNT(*) FROM questions WHERE quiz_id=q.id) AS question_count FROM quizzes q LEFT JOIN chapters c ON c.id=q.chapter_id WHERE q.subject_id=? ORDER BY q.created_at DESC').all(int(m[1])));}
  if(m&&req.method==='POST'){const d=await readJson(req);const type=text(d.quizType,30)||'quick';validateQuizQuestions(type,d.questions);const r=stmt('INSERT INTO quizzes(subject_id,chapter_id,title,quiz_type,timer_minutes,created_at) VALUES(?,?,?,?,?,?)').run(int(m[1]),d.chapterId?int(d.chapterId):null,required(d.title,'Quiz title'),type,Math.max(0,int(d.timerMinutes)),now());addQuestions(Number(r.lastInsertRowid),d.questions);return json(res,201,{id:Number(r.lastInsertRowid)});}
  m=route.match(/^\/api\/quizzes\/(\d+)\/edit$/);
  if(m&&req.method==='GET'){const quiz=stmt('SELECT q.*,c.title AS chapter_title FROM quizzes q LEFT JOIN chapters c ON c.id=q.chapter_id WHERE q.id=?').get(int(m[1]));if(!quiz)throw new HttpError(404,'Quiz not found.');return json(res,200,{...quiz,questions:questionsForQuiz(quiz.id,true)});}
  m=route.match(/^\/api\/quizzes\/(\d+)$/);
  if(m&&req.method==='GET'){const quiz=stmt('SELECT q.*,c.title AS chapter_title FROM quizzes q LEFT JOIN chapters c ON c.id=q.chapter_id WHERE q.id=?').get(int(m[1]));if(!quiz)throw new HttpError(404,'Quiz not found.');return json(res,200,{...quiz,questions:questionsForQuiz(quiz.id,false)});}
  if(m&&req.method==='PUT'){const d=await readJson(req);const id=int(m[1]);const type=text(d.quizType,30)||'quick';validateQuizQuestions(type,d.questions);stmt('UPDATE quizzes SET title=?,chapter_id=?,quiz_type=?,timer_minutes=? WHERE id=?').run(required(d.title,'Quiz title'),d.chapterId?int(d.chapterId):null,type,Math.max(0,int(d.timerMinutes)),id);stmt('DELETE FROM questions WHERE quiz_id=?').run(id);addQuestions(id,d.questions);return json(res,200,{ok:true});}
  if(m&&req.method==='DELETE'){stmt('DELETE FROM quizzes WHERE id=?').run(int(m[1]));return json(res,200,{ok:true});}
  m=route.match(/^\/api\/quizzes\/(\d+)\/submit$/);
  if(m&&req.method==='POST'){const d=await readJson(req);const answerMap=new Map((Array.isArray(d.answers)?d.answers:[]).map(a=>[int(a.questionId),int(a.answerIndex,-1)]));const questions=questionsForQuiz(int(m[1]),true);if(!questions.length)throw new HttpError(400,'This quiz has no questions.');const answers=questions.map(q=>({questionId:q.id,prompt:q.prompt,options:q.options,correctIndex:q.correctIndex,selectedIndex:answerMap.get(q.id)??-1,correct:(answerMap.get(q.id)??-1)===q.correctIndex,explanation:q.explanation}));const score=answers.filter(a=>a.correct).length;return json(res,200,{score,total:answers.length,percentage:Math.round(score/answers.length*100),answers});}

  if(route==='/api/exams'&&req.method==='GET')return json(res,200,stmt('SELECT e.*,s.name AS subject_name FROM exams e LEFT JOIN subjects s ON s.id=e.subject_id ORDER BY e.starts_at').all());
  if(route==='/api/exams'&&req.method==='POST'){const d=await readJson(req);const r=stmt('INSERT INTO exams(title,subject_id,exam_type,starts_at,notes,created_at) VALUES(?,?,?,?,?,?)').run(required(d.title,'Exam title'),d.subjectId?int(d.subjectId):null,text(d.examType,50)||'Quiz',required(d.startsAt,'Exam date and time',50),text(d.notes,2000),now());return json(res,201,{id:Number(r.lastInsertRowid)});}
  m=route.match(/^\/api\/exams\/(\d+)$/);
  if(m&&req.method==='PUT'){const d=await readJson(req);stmt('UPDATE exams SET title=?,subject_id=?,exam_type=?,starts_at=?,notes=? WHERE id=?').run(required(d.title,'Exam title'),d.subjectId?int(d.subjectId):null,text(d.examType,50),required(d.startsAt,'Exam date and time',50),text(d.notes,2000),int(m[1]));return json(res,200,{ok:true});}
  if(m&&req.method==='DELETE'){stmt('DELETE FROM exams WHERE id=?').run(int(m[1]));return json(res,200,{ok:true});}

  if(route==='/api/discussions'&&req.method==='GET'){const q=text(url.searchParams.get('q'),200);const subjectId=int(url.searchParams.get('subjectId'));const clauses=[];const args=[];if(q){clauses.push('(p.title LIKE ? OR p.body LIKE ?)');args.push(`%${q}%`,`%${q}%`);}if(subjectId){clauses.push('p.subject_id=?');args.push(subjectId);}const where=clauses.length?`WHERE ${clauses.join(' AND ')}`:'';const posts=stmt(`SELECT p.*,s.name AS subject_name,(SELECT COUNT(*) FROM replies rp WHERE rp.post_id=p.id) AS reply_count FROM posts p LEFT JOIN subjects s ON s.id=p.subject_id ${where} ORDER BY p.created_at DESC`).all(...args);return json(res,200,posts);}
  if(route==='/api/discussions'&&req.method==='POST'){const d=await readJson(req);const r=stmt('INSERT INTO posts(subject_id,title,body,author,created_at) VALUES(?,?,?,?,?)').run(d.subjectId?int(d.subjectId):null,required(d.title,'Question title'),required(d.body,'Question details',6000),text(d.author,120),now());return json(res,201,{id:Number(r.lastInsertRowid)});}
  m=route.match(/^\/api\/discussions\/(\d+)$/);
  if(m&&req.method==='GET'){const post=stmt('SELECT p.*,s.name AS subject_name FROM posts p LEFT JOIN subjects s ON s.id=p.subject_id WHERE p.id=?').get(int(m[1]));if(!post)throw new HttpError(404,'Discussion not found.');return json(res,200,{...post,replies:stmt('SELECT * FROM replies WHERE post_id=? ORDER BY useful DESC,created_at').all(post.id)});}
  if(m&&req.method==='DELETE'){stmt('DELETE FROM posts WHERE id=?').run(int(m[1]));return json(res,200,{ok:true});}
  m=route.match(/^\/api\/discussions\/(\d+)\/replies$/);
  if(m&&req.method==='POST'){const d=await readJson(req);const r=stmt('INSERT INTO replies(post_id,body,author,created_at) VALUES(?,?,?,?)').run(int(m[1]),required(d.body,'Reply',6000),text(d.author,120),now());return json(res,201,{id:Number(r.lastInsertRowid)});}
  m=route.match(/^\/api\/replies\/(\d+)\/useful$/);
  if(m&&req.method==='POST'){const reply=stmt('SELECT useful FROM replies WHERE id=?').get(int(m[1]));if(!reply)throw new HttpError(404,'Reply not found.');stmt('UPDATE replies SET useful=? WHERE id=?').run(reply.useful?0:1,int(m[1]));return json(res,200,{useful:!reply.useful});}
  m=route.match(/^\/api\/replies\/(\d+)$/);
  if(m&&req.method==='DELETE'){stmt('DELETE FROM replies WHERE id=?').run(int(m[1]));return json(res,200,{ok:true});}

  if(route==='/api/study-sessions'&&req.method==='POST'){const d=await readJson(req);const seconds=Math.max(1,Math.min(86400,int(d.seconds)));stmt('INSERT INTO study_sessions(subject_id,chapter_id,seconds,created_at) VALUES(?,?,?,?)').run(d.subjectId?int(d.subjectId):null,d.chapterId?int(d.chapterId):null,seconds,now());return json(res,201,{ok:true});}
  if(route==='/api/progress'&&req.method==='POST'){const d=await readJson(req);const deviceId=required(d.deviceId,'Device ID',80);if(!/^[A-Za-z0-9-]{16,80}$/.test(deviceId))throw new HttpError(400,'Invalid device ID.');const chapterId=int(d.chapterId);if(!stmt('SELECT id FROM chapters WHERE id=?').get(chapterId))throw new HttpError(404,'Chapter not found.');const status=['Not Started','In Progress','Completed'].includes(d.status)?d.status:'Not Started';stmt('INSERT INTO study_progress(device_id,chapter_id,status,updated_at) VALUES(?,?,?,?) ON CONFLICT(device_id,chapter_id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at').run(deviceId,chapterId,status,now());return json(res,200,{ok:true});}
  if(route==='/api/progress'&&req.method==='DELETE'){const deviceId=text(url.searchParams.get('deviceId'),80);if(deviceId)stmt('DELETE FROM study_progress WHERE device_id=?').run(deviceId);return json(res,200,{ok:true});}
  if(route==='/api/search'&&req.method==='GET'){
    const q=text(url.searchParams.get('q'),160);if(q.length<2)return json(res,200,[]);const like=`%${q}%`;const hits=[];
    for(const x of stmt('SELECT s.id,s.name,sem.name semester_name,y.name year_name FROM subjects s JOIN semesters sem ON sem.id=s.semester_id JOIN years y ON y.id=sem.year_id WHERE s.name LIKE ? LIMIT 8').all(like))hits.push({kind:'Subject',title:x.name,detail:`${x.year_name} · ${x.semester_name}`,subjectId:x.id});
    for(const x of stmt('SELECT c.id,c.title,c.subject_id,s.name subject_name FROM chapters c JOIN subjects s ON s.id=c.subject_id WHERE c.title LIKE ? OR c.description LIKE ? LIMIT 8').all(like,like))hits.push({kind:'Chapter',title:x.title,detail:x.subject_name,subjectId:x.subject_id,chapterId:x.id});
    for(const x of stmt('SELECT r.id,r.title,r.room,r.subject_id,s.name subject_name,r.original_name,r.category,c.title chapter_title FROM resources r JOIN subjects s ON s.id=r.subject_id LEFT JOIN chapters c ON c.id=r.chapter_id WHERE r.title LIKE ? OR r.original_name LIKE ? OR r.category LIKE ? OR c.title LIKE ? LIMIT 12').all(like,like,like,like))hits.push({kind:x.room==='recordings'?'Recording':'Resource',title:x.title,detail:`${x.subject_name} · ${x.category} · ${x.original_name}`,subjectId:x.subject_id,resourceId:x.id});
    for(const x of stmt('SELECT id,title,body FROM posts WHERE title LIKE ? OR body LIKE ? LIMIT 8').all(like,like))hits.push({kind:'Discussion',title:x.title,detail:x.body.slice(0,100),postId:x.id});
    return json(res,200,hits.slice(0,25));
  }
  throw new HttpError(404,'API route not found.');
}

function serveStatic(req,res,url) {
  let relative=url.pathname==='/'?'index.html':decodeURIComponent(url.pathname).replace(/^\/+/, '');
  if(!STATIC_FILES.has(relative)){res.writeHead(404,{'Content-Type':'text/plain; charset=utf-8'});res.end('Not found');return;}
  const target=path.resolve(ROOT,relative);
  fs.stat(target,(err,stat)=>{if(err||!stat.isFile()){res.writeHead(404,{'Content-Type':'text/plain; charset=utf-8'});res.end('Not found');return;}
    const ext=path.extname(target);res.writeHead(200,{'Content-Type':mimeTypes[ext]||'application/octet-stream','Cache-Control':ext==='.html'?'no-store':'public, max-age=300','X-Content-Type-Options':'nosniff','Referrer-Policy':'strict-origin-when-cross-origin','X-Frame-Options':'SAMEORIGIN'});fs.createReadStream(target).pipe(res);
  });
}

const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  try {
    if(url.pathname==='/healthz'&&req.method==='GET')return json(res,200,{ok:true});
    if(url.pathname.startsWith('/api/')) return await handleApi(req,res,url);
    if(req.method!=='GET'&&req.method!=='HEAD'){res.writeHead(405);res.end('Method not allowed');return;}
    return serveStatic(req,res,url);
  } catch(error) {
    if(res.headersSent){res.destroy();return;}
    const status=error instanceof HttpError?error.status:500;
    if(status===500)process.stderr.write(`${error.stack||error}\n`);
    json(res,status,{error:status===500?'Something went wrong. Please try again.':error.message});
  }
});
server.on('close',()=>db.close());
if(require.main===module)server.listen(PORT,'0.0.0.0',()=>process.stdout.write(`StudyHub listening on port ${PORT}\nData: ${DATA_DIR}\n`));
module.exports={handleApi,db,yearStructure,statsData,DATA_DIR,UPLOAD_DIR};
