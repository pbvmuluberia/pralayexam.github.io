/**
 * Study Material Explorer - Apps Script backend
 *
 * Deploy as a Web app: Execute as "Me", access "Anyone".
 * After pasting this file, create a NEW deployment version (Deploy > Manage deployments > Edit > New version).
 *
 * Security model
 *  - doGet serves ONLY the public directory. Everything else needs POST (codes never end up in URLs / logs).
 *  - Real sheet IDs never leave the server. The browser only sees an opaque per-set reference ("ref"),
 *    a keyed hash that cannot be reversed. Exam sheets therefore do NOT need to be shared with students.
 *  - Only sheets listed in the directory can be opened as exams.
 *  - CLASS: add a "class" column to the directory sheet. A student can only open sets whose class matches their own
 *    class in the student sheet ("X", "Class X", "10th" and "Grade 10" are treated alike; list several as "9, 10";
 *    blank or "All" = every class). Checked when the ID is verified and again when the exam starts.
 *  - SPECIAL exams: set the "special" column to 1 in the directory sheet. Such a set can only be opened with the
 *    student's "special code" (student sheet column); the normal code does not work for it, and students with an
 *    empty special code are not eligible.
 *  - startExam verifies ID + code (with lockout), then issues a server-side attempt token.
 *  - submitExam needs that token. Grading happens HERE; the browser never receives the key before submitting.
 *  - Every attempt is logged in a "Results" tab (created automatically in the student spreadsheet).
 *  - The server remembers when each attempt started and flags (or rejects) late submissions.
 *
 * AUTO-SUBMIT AT TIME-UP: the browser submits when its timer hits zero. As a safety net (closed tab, dead battery, lost
 *   connection) the browser also autosaves answers every AUTOSAVE_SECONDS, and the server auto-submits any attempt that is
 *   past its deadline + GRACE_SECONDS using the last saved answers (status "Submitted (auto)"). That runs when the
 *   student or teacher next touches the system, and every minute if you run installAutoSubmitTrigger() once.
 *
 * TEACHER RESET: open admin.html, enter the admin key, find the attempt and press Reset. The attempt is kept in the
 *   Results tab with status "Reset" (audit trail) and the student can start the set again. You can also reset by
 *   typing Reset in the Status cell of that row. One-time setup: run generateAdminKey() in the editor and read the
 *   key from View > Logs (or Project Settings > Script properties > ADMIN_KEY).
 *
 * STUDENT REVIEW: a student who reopens a set they already submitted (ID + code still required) gets their own answers
 *   with the answer key, so they can review the attempt. Unsubmitted, expired or reset attempts never reveal the key.
 *
 * TEACHER REVIEW: in admin.html press "View answers" on any attempt to see every question with the student's chosen
 *   option, the correct option, marks awarded and the totals. Needs the admin key; students can never reach it.
 */

/* ===================== CONFIG ===================== */
const DIRECTORY_SHEET_ID = '1hXchhsi9Imzb5p-171e4veAXdneLSUD39ovCCC0GPRA';
const STUDENT_SHEET_ID   = '1R-w_oHVtzlObNdUqs2qDuYdylbxu2HKM29YXD_Q-BH0';

const RESULTS_TAB_NAME       = 'Results';
const SECONDS_PER_QUESTION   = 60;     // must match what you tell students; sent to the browser as the timer
const GRACE_SECONDS          = 90;     // network slack before a submission counts as late
const REJECT_LATE_SUBMISSIONS = false; // false: grade + flag "Submitted (late)"; true: refuse late submissions
const ALLOW_RETAKE           = false;  // false: one attempt per student per set
const AUTOSAVE_SECONDS       = 45;     // browser saves answers to the server this often (0 = off). Lower = safer, but uses more Apps Script run time
const MAX_CODE_ATTEMPTS      = 5;      // wrong codes per student ID ...
const LOCKOUT_SECONDS        = 900;    // ... before a 15 minute lockout
const DIRECTORY_CACHE_SECONDS = 120;
const EXAM_CACHE_SECONDS      = 300;   // question sheets are cached briefly to survive a class starting together

const OPTION_KEYS = ['A', 'B', 'C', 'D'];

/* ===================== ENTRY POINTS ===================== */
function doGet(e) {
  const params = (e && e.parameter) || {};
  if (String(params.action || '').trim() !== 'getDirectory') {
    return jsonResponse(fail('POST_REQUIRED', 'This action must be sent with POST.'));
  }
  return handleRequest(params);
}

function doPost(e) {
  let payload = {};
  try {
    payload = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return jsonResponse(fail('BAD_JSON', 'Invalid JSON payload'));
  }
  return handleRequest(payload);
}

function handleRequest(params) {
  const action = String(params.action || '').trim();
  try {
    switch (action) {
      case 'getDirectory':   return jsonResponse({ status: 'ok', rows: getDirectoryRows(false) });
      case 'verifyStudentId': return jsonResponse(verifyStudentId(params.studentId, params.ref));
      case 'startExam':      return jsonResponse(startExam(params));
      case 'saveProgress':   return jsonResponse(saveProgress(params));
      case 'submitExam':     return jsonResponse(submitExam(params));
      case 'adminListAttempts': return jsonResponse(adminListAttempts(params));
      case 'adminResetAttempt': return jsonResponse(adminResetAttempt(params));
      case 'adminGetAttemptDetail': return jsonResponse(adminGetAttemptDetail(params));
      default:               return jsonResponse(fail('UNKNOWN_ACTION', 'Unknown action: ' + action));
    }
  } catch (err) {
    const message = (err && err.message) || String(err);
    if (/lock/i.test(message)) {
      return jsonResponse(fail('BUSY', 'The server is busy right now. Please try again in a moment.'));
    }
    return jsonResponse(fail('SERVER_ERROR', message));
  }
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function fail(code, message, extra) {
  return Object.assign({ status: 'error', code: code, message: message }, extra || {});
}

/* ===================== SHEET HELPERS ===================== */
function normHeader(h) {
  return String(h == null ? '' : h).toLowerCase()
    .replace(/[_\-]+/g, ' ').replace(/[.:]/g, '').replace(/\s+/g, ' ').trim();
}

function headerTokens(h) {
  return h.split(/[^a-z0-9]+/).filter(Boolean);
}

function cell(row, idx) {
  if (idx < 0) return '';
  const v = row[idx];
  return v === undefined || v === null ? '' : String(v).trim();
}

// Opens the preferred tab if it exists, otherwise the first tab that is not the Results log.
function getSheetData(sheetId, preferredTabs) {
  let ss;
  try {
    ss = SpreadsheetApp.openById(sheetId);
  } catch (err) {
    throw new Error('Could not open the Google Sheet. Check the ID and that the script owner can access it.');
  }
  let sheet = null;
  (preferredTabs || []).forEach(function (name) {
    if (!sheet) sheet = ss.getSheetByName(name);
  });
  if (!sheet) {
    sheet = ss.getSheets().filter(function (s) { return s.getName() !== RESULTS_TAB_NAME; })[0] || ss.getSheets()[0];
  }
  const values = sheet.getDataRange().getDisplayValues();
  if (!values || values.length === 0) return { headers: [], rows: [] };
  return { headers: values[0].map(normHeader), rows: values.slice(1) };
}

// Two passes: exact header names first, then whole-word matches. A column can only be claimed once,
// and nothing falls back to a fixed position, so a wrong/missing header fails loudly instead of misreading data.
function resolveColumns(headers, spec, label, required) {
  const col = {};
  const claimed = {};
  spec.forEach(function (s) { col[s.key] = -1; });

  spec.forEach(function (s) {
    const i = headers.findIndex(function (h, idx) { return !claimed[idx] && s.exact.indexOf(h) !== -1; });
    if (i !== -1) { col[s.key] = i; claimed[i] = true; }
  });
  spec.forEach(function (s) {
    if (col[s.key] !== -1 || !s.tokens) return;
    const i = headers.findIndex(function (h, idx) {
      return !claimed[idx] && headerTokens(h).some(function (t) { return s.tokens.indexOf(t) !== -1; });
    });
    if (i !== -1) { col[s.key] = i; claimed[i] = true; }
  });

  const missing = (required || []).filter(function (k) { return col[k] === -1; });
  if (missing.length) {
    throw new Error('Missing column(s) in the ' + label + ': ' + missing.join(', ') +
      '. Headers found: ' + (headers.filter(Boolean).join(', ') || '(none)') + '.');
  }
  return col;
}

const STUDENT_COLUMNS = [
  { key: 'id',    exact: ['id', 'student id', 'studentid', 'stdid', 'std id', 'stud id', 'sid', 'student no', 'roll', 'roll no', 'roll number', 'rollno'], tokens: ['id', 'roll', 'stdid', 'sid'] },
  { key: 'specialCode', exact: ['special code', 'specialcode', 'special exam code', 'special pass', 'special password', 'special pin'], tokens: ['special'] },
  { key: 'code',  exact: ['code', 'verification code', 'access code', 'passcode', 'password', 'pass', 'pin'], tokens: ['code', 'pass', 'password', 'passcode', 'pin'] },
  { key: 'name',  exact: ['name', 'student name', 'full name'], tokens: ['name'] },
  { key: 'class', exact: ['class', 'class name', 'grade', 'std', 'standard'], tokens: ['class', 'grade', 'std', 'standard'] }
];

const DIRECTORY_COLUMNS = [
  { key: 'subject', exact: ['subject', 'subject name'], tokens: ['subject'] },
  { key: 'class',   exact: ['class', 'class name', 'grade', 'std', 'standard'], tokens: ['class', 'grade', 'std', 'standard'] },
  { key: 'chapter', exact: ['chapter', 'chapter name', 'topic', 'unit'], tokens: ['chapter', 'topic', 'unit'] },
  { key: 'set',     exact: ['set', 'set no', 'set number', 'setno', 'set name', 'no', 'number'], tokens: ['set', 'no', 'number'] },
  { key: 'special', exact: ['special', 'is special', 'special exam'], tokens: ['special'] },
  { key: 'link',    exact: ['sheet id', 'sheetid', 'sheet link', 'sheet url', 'link', 'url', 'drive link', 'file', 'file id', 'sheet', 'id'], tokens: ['sheet', 'link', 'url', 'drive', 'file', 'id'] }
];

const EXAM_COLUMNS = [
  { key: 'question',  exact: ['question', 'questions', 'question text', 'q'], tokens: ['question'] },
  { key: 'ans',       exact: ['ans', 'answer', 'correct answer', 'correct option', 'correct ans', 'right answer', 'key', 'answer key'], tokens: ['ans', 'answer', 'key'] },
  { key: 'correct',   exact: ['correct', 'positive', 'positive marks', 'correct marks', 'right marks', 'marks', 'mark'], tokens: ['correct', 'positive'] },
  { key: 'incorrect', exact: ['incorrect', 'negative', 'negative marks', 'incorrect marks', 'wrong marks', 'wrong'], tokens: ['incorrect', 'negative', 'wrong'] },
  { key: 'a',         exact: ['a', 'option a', 'option 1', 'opt a', 'opt 1', '1'] },
  { key: 'b',         exact: ['b', 'option b', 'option 2', 'opt b', 'opt 2', '2'] },
  { key: 'c',         exact: ['c', 'option c', 'option 3', 'opt c', 'opt 3', '3'] },
  { key: 'd',         exact: ['d', 'option d', 'option 4', 'opt d', 'opt 4', '4'] },
  { key: 'qid',       exact: ['qid', 'q id', 'id', 'q no', 'qno', 'sr no', 'sl no', 's no', 'serial', 'serial no', 'no'], tokens: ['qid'] }
];

/* ===================== SHEET ID / DIRECTORY ===================== */
function extractSheetId(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text || text === '#') return '';
  let m = text.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (m) return m[1];
  m = text.match(/[?&]id=([a-zA-Z0-9-_]+)/);
  if (m) return m[1];
  return /^[a-zA-Z0-9-_]{20,}$/.test(text) ? text : '';
}

// Secret used to derive opaque set references. Generated once and kept in Script Properties.
// "Class X", "X", "10th", "Grade 10" all compare alike. Sections ("10-A") are NOT stripped: list them explicitly.
function normClass(value) {
  return String(value == null ? '' : value).toLowerCase()
    .replace(/\b(class|grade|std|standard)\b\.?/g, '')
    .replace(/(\d+)(st|nd|rd|th)\b/g, '$1')
    .replace(/[^a-z0-9]+/g, '');
}

// A set's class cell may list several classes ("9, 10"); blank / "all" / "*" means every class.
function classAllowed(setClass, studentClass) {
  const raw = String(setClass == null ? '' : setClass).trim();
  if (!raw) return true;
  const allowed = raw.split(/[,;\/&|]+/).map(normClass).filter(Boolean);
  if (allowed.length === 0 || allowed.indexOf('all') !== -1 || /^\s*\*\s*$/.test(raw)) return true;
  return allowed.indexOf(normClass(studentClass)) !== -1;
}

function wrongClassError(entry, studentClass) {
  return fail('WRONG_CLASS', 'This set is for Class ' + String(entry.className).replace(/^\s*class\s*/i, '') +
    '. Your class is ' + (studentClass && studentClass !== '-' ? studentClass : 'not set') + '.');
}

// "special" column: 1 / true / yes / y mean special.
function isTruthyFlag(value) {
  return ['1', 'true', 'yes', 'y'].indexOf(String(value == null ? '' : value).trim().toLowerCase()) !== -1;
}

function getRefSecret() {
  const props = PropertiesService.getScriptProperties();
  let secret = props.getProperty('SET_REF_SECRET');
  if (!secret) {
    secret = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty('SET_REF_SECRET', secret);
  }
  return secret;
}

// Stable, non-reversible reference for a sheet ID (what the browser sees instead of the ID).
function makeRef(sheetId) {
  if (!sheetId) return '';
  return bytesToHex(Utilities.computeHmacSha256Signature(sheetId, getRefSecret())).slice(0, 24);
}

// Internal entries (with the real sheetId). Never sent to the browser.
function getDirectoryEntries(forceRefresh) {
  const cache = CacheService.getScriptCache();
  if (!forceRefresh) {
    const cached = cache.get('directory:v5');
    if (cached) {
      try { return JSON.parse(cached); } catch (err) { /* rebuild below */ }
    }
  }

  const data = getSheetData(DIRECTORY_SHEET_ID, ['Directory']);
  const col = resolveColumns(data.headers, DIRECTORY_COLUMNS, 'directory sheet', ['subject', 'link']);

  const entries = [];
  data.rows.forEach(function (row) {
    const subject = cell(row, col.subject);
    if (!subject || subject.toLowerCase() === 'subject') return;
    const sheetId = extractSheetId(cell(row, col.link));
    entries.push({
      special: isTruthyFlag(cell(row, col.special)),
      className: cell(row, col.class),
      subject: subject,
      chapter: cell(row, col.chapter) || 'General Chapter',
      setNo: cell(row, col.set) || 'Set 1',
      sheetId: sheetId,
      ref: makeRef(sheetId)
    });
  });

  try { cache.put('directory:v5', JSON.stringify(entries), DIRECTORY_CACHE_SECONDS); } catch (err) { /* too big: skip */ }
  return entries;
}

// Public view of the directory: no sheet IDs, only the opaque setId.
function getDirectoryRows(forceRefresh) {
  return getDirectoryEntries(forceRefresh).map(function (e) {
    return { subject: e.subject, chapter: e.chapter, setNo: e.setNo, className: e.className || '', setId: e.ref };
  });
}

// Resolves an opaque ref to a directory entry. Only listed sets can ever be opened.
// A miss re-reads the directory once (it may have just been edited).
function findDirectoryEntry(ref) {
  if (!ref) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const hit = getDirectoryEntries(attempt === 1).find(function (e) { return e.ref && e.ref === ref; });
    if (hit) return hit;
  }
  return null;
}

/* ===================== STUDENTS ===================== */
function bytesToHex(bytes) {
  return bytes.map(function (b) { return ('0' + (b < 0 ? b + 256 : b).toString(16)).slice(-2); }).join('');
}

function md5Hex(text) {
  return bytesToHex(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, text));
}

function failKey(studentId) {
  return 'codefail:' + md5Hex(String(studentId).trim().toLowerCase());
}

function loadStudents(requiredKeys) {
  const data = getSheetData(STUDENT_SHEET_ID, ['Students', 'Student']);
  const col = resolveColumns(data.headers, STUDENT_COLUMNS, 'student sheet', requiredKeys);
  return { rows: data.rows, col: col };
}

// Step 1 of login: returns name + class (never a code) and whether the chosen set needs the special code.
function verifyStudentId(rawId, rawRef) {
  const enteredId = String(rawId || '').trim().toLowerCase();
  if (!enteredId) return fail('MISSING_FIELDS', 'Please enter your Student ID.');

  let special = false;
  let entry = null;
  const ref = String(rawRef || '').trim();
  if (ref) {
    entry = findDirectoryEntry(ref);
    if (!entry || !entry.sheetId) return fail('SHEET_NOT_ALLOWED', 'This exam set is not available.');
    special = entry.special;
  }

  const students = loadStudents(special ? ['id', 'specialCode'] : ['id']);
  const col = students.col;
  const match = students.rows.find(function (r) { return cell(r, col.id).toLowerCase() === enteredId; });
  if (!match) return fail('ID_NOT_FOUND', 'Student ID not found. Please check and try again.');

  if (entry && !classAllowed(entry.className, cell(match, col.class))) {
    return wrongClassError(entry, cell(match, col.class));
  }

  if (special && !cell(match, col.specialCode)) {
    return fail('NOT_ELIGIBLE', 'You are not enrolled for this special exam.');
  }

  return {
    status: 'ok',
    special: special,
    student: {
      id: cell(match, col.id),
      name: cell(match, col.name) || 'Student',
      className: cell(match, col.class) || '-'
    }
  };
}

// Verifies ID + code with a per-ID lockout against guessing.
// Special exams are checked against the "special code" column ONLY; normal exams against "code" ONLY.
function authenticateStudent(studentId, code, special) {
  const cache = CacheService.getScriptCache();
  const key = failKey(studentId);
  const fails = Number(cache.get(key) || 0);
  if (fails >= MAX_CODE_ATTEMPTS) {
    return { error: fail('LOCKED_OUT', 'Too many incorrect codes. Please wait ' + Math.ceil(LOCKOUT_SECONDS / 60) + ' minutes and try again.') };
  }

  const students = loadStudents(special ? ['id', 'specialCode'] : ['id', 'code']);
  const col = students.col;
  const codeCol = special ? col.specialCode : col.code;
  const wanted = String(studentId).trim().toLowerCase();

  const idRow = students.rows.find(function (r) { return cell(r, col.id).toLowerCase() === wanted; });
  if (idRow && special && !cell(idRow, codeCol)) {
    return { error: fail('NOT_ELIGIBLE', 'You are not enrolled for this special exam.') };
  }

  const match = idRow && cell(idRow, codeCol) !== '' && cell(idRow, codeCol) === code ? idRow : null;
  if (!match) {
    cache.put(key, String(fails + 1), LOCKOUT_SECONDS);
    return { error: fail('INVALID_CODE', special
      ? 'Invalid special code for this Student ID.'
      : 'Invalid verification code for this Student ID.') };
  }
  cache.remove(key);
  return {
    student: {
      id: cell(match, col.id),
      name: cell(match, col.name) || 'Student',
      className: cell(match, col.class) || '-'
    }
  };
}

/* ===================== EXAM SHEET ===================== */
// Accepts "A", "(b)", "C)", "d.", "Option B", "Ans: C", exact option text, or 1-4.
function normalizeAnswerKey(raw, options) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return '';
  options = options || {};

  let digit = '';
  const m = text.match(/^(?:(?:option|opt|ans(?:wer)?)\s*[:\-]?\s*)?\(?\s*([A-Da-d1-4])\s*[\).:]?$/i);
  if (m) {
    if (/[a-d]/i.test(m[1])) return m[1].toUpperCase();
    digit = m[1];
  }

  // Exact option text is checked BEFORE 1-4 so a correct answer whose text is "2" is not read as option B.
  const lower = text.toLowerCase();
  const key = OPTION_KEYS.find(function (k) { return String(options[k] == null ? '' : options[k]).trim().toLowerCase() === lower; });
  if (key) return key;

  return digit ? ({ '1': 'A', '2': 'B', '3': 'C', '4': 'D' })[digit] : '';
}

function normalizeChoice(value) {
  const s = String(value == null ? '' : value).trim().toUpperCase();
  return OPTION_KEYS.indexOf(s) !== -1 ? s : '';
}

// Parses an exam sheet once, for BOTH startExam and submitExam, so ids always agree.
function parseExam(sheetId) {
  const data = getSheetData(sheetId, ['Questions', 'Exam']);
  const col = resolveColumns(data.headers, EXAM_COLUMNS, 'exam sheet', ['question', 'a', 'b', 'c', 'd', 'ans']);

  // Default marks come from the first row that has them (pre-pass, so rows ABOVE it get them too).
  let defaultCorrect = '';
  let defaultIncorrect = '';
  data.rows.forEach(function (row) {
    if (!defaultCorrect) defaultCorrect = cell(row, col.correct);
    if (!defaultIncorrect) defaultIncorrect = cell(row, col.incorrect);
  });

  const questions = [];
  const seen = {};
  data.rows.forEach(function (row, i) {
    const text = cell(row, col.question);
    const rawId = cell(row, col.qid);
    if (!text || text.toLowerCase() === 'question' || rawId.toLowerCase() === 'qid') return;

    let id = rawId || String(i + 1);
    if (seen[id]) id = id + '#' + (i + 2); // duplicate ids stay unique (sheet row number)
    seen[id] = true;

    const rawOptions = { A: cell(row, col.a), B: cell(row, col.b), C: cell(row, col.c), D: cell(row, col.d) };
    questions.push({
      id: id,
      question: text,
      rawOptions: rawOptions,
      ans: normalizeAnswerKey(cell(row, col.ans), rawOptions),
      correctMark: cell(row, col.correct) || defaultCorrect,
      incorrectMark: cell(row, col.incorrect) || defaultIncorrect
    });
  });
  return questions;
}

// Cached copy (includes the key, never sent to the browser as-is) to survive a whole class starting at once.
function loadExam(sheetId) {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'exam:v2:' + sheetId;
  const cached = cache.get(cacheKey);
  if (cached) {
    try { return JSON.parse(cached); } catch (err) { /* reparse */ }
  }
  const questions = parseExam(sheetId);
  try { cache.put(cacheKey, JSON.stringify(questions), EXAM_CACHE_SECONDS); } catch (err) { /* too big: skip */ }
  return questions;
}

// Marks for ONE question. Shared by grading and the teacher review so both always agree.
// verdict: correct | incorrect | unanswered | ungraded (answered, but the sheet has no usable key).
function markOutcome(q, chosen) {
  if (!chosen) return { verdict: 'unanswered', marks: 0 };
  if (!q.ans) return { verdict: 'ungraded', marks: 0 };

  if (chosen === q.ans) {
    const pos = parseFloat(q.correctMark);
    return { verdict: 'correct', marks: isNaN(pos) ? 1 : pos };
  }
  const neg = parseFloat(q.incorrectMark);
  return { verdict: 'incorrect', marks: isNaN(neg) ? 0 : -Math.abs(neg) }; // a deduction whether written 0.25 or -0.25
}

function gradeAnswers(questions, answers) {
  const given = answers && typeof answers === 'object' ? answers : {};
  let total = 0, correctCount = 0, incorrectCount = 0, unansweredCount = 0, ungradedCount = 0;
  const kept = {};

  questions.forEach(function (q) {
    const chosen = normalizeChoice(given[q.id]);
    if (chosen) kept[q.id] = chosen;

    const outcome = markOutcome(q, chosen);
    total += outcome.marks;
    if (outcome.verdict === 'correct') correctCount++;
    else if (outcome.verdict === 'incorrect') incorrectCount++;
    else if (outcome.verdict === 'ungraded') ungradedCount++;
    else unansweredCount++;
  });

  return {
    result: {
      score: Number(total.toFixed(2)) + 0, // "+ 0" turns -0 into 0
      correctCount: correctCount,
      incorrectCount: incorrectCount,
      unansweredCount: unansweredCount,
      ungradedCount: ungradedCount
    },
    kept: kept
  };
}

/* ===================== RESULTS LOG ===================== */
const RESULT_HEADERS = ['Student ID', 'Name', 'Class', 'Subject', 'Chapter', 'Set', 'Sheet ID', 'Token',
  'Started At', 'Deadline', 'Submitted At', 'Status', 'Score', 'Correct', 'Incorrect', 'Unanswered',
  'Ungraded', 'Seconds Late', 'Answers'];
const R = { ID: 0, NAME: 1, CLASS: 2, SUBJECT: 3, CHAPTER: 4, SET: 5, SHEET: 6, TOKEN: 7, STARTED: 8, DEADLINE: 9,
  SUBMITTED: 10, STATUS: 11, SCORE: 12, CORRECT: 13, INCORRECT: 14, UNANSWERED: 15, UNGRADED: 16, LATE: 17, ANSWERS: 18 };

const STATUS_IN_PROGRESS = 'In progress';
const STATUS_RESET = 'Reset';

function isReset(status) {
  return String(status == null ? '' : status).trim().toLowerCase() === 'reset';
}

function getResultsSheet() {
  const ss = SpreadsheetApp.openById(STUDENT_SHEET_ID);
  let sheet = ss.getSheetByName(RESULTS_TAB_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(RESULTS_TAB_NAME);
    sheet.getRange(1, 1, 1, RESULT_HEADERS.length).setValues([RESULT_HEADERS]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    // Plain-text columns so IDs like "007" and long tokens are not turned into numbers.
    [R.ID, R.SHEET, R.TOKEN].forEach(function (i) {
      sheet.getRange(1, i + 1, sheet.getMaxRows(), 1).setNumberFormat('@');
    });
  }
  return sheet;
}

function readResults(sheet) {
  const last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, RESULT_HEADERS.length).getValues()
    .map(function (v, i) { return { rowNum: i + 2, v: v }; });
}

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  const t = new Date(value).getTime();
  return isNaN(t) ? 0 : t;
}

function sameText(a, b) {
  return String(a == null ? '' : a).trim().toLowerCase() === String(b == null ? '' : b).trim().toLowerCase();
}

// Writes the outcome of an attempt (used by manual submit and by server-side auto-submit).
function writeFinalRow(sheet, rowNum, nowMs, status, graded, lateSeconds) {
  const r = graded.result;
  sheet.getRange(rowNum, R.SUBMITTED + 1, 1, R.ANSWERS - R.SUBMITTED + 1).setValues([[
    new Date(nowMs), status,
    r.score, r.correctCount, r.incorrectCount, r.unansweredCount, r.ungradedCount,
    lateSeconds, JSON.stringify(graded.kept).slice(0, 49000)
  ]]);
}

// Answers autosaved by the browser while the attempt is in progress (stored in the Answers column).
function parseSavedAnswers(cellValue) {
  try {
    const parsed = JSON.parse(String(cellValue || '{}'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    return {};
  }
}

// Fast single-row lookup: reads only the token column, then just that row.
function findRowByToken(sheet, token) {
  const last = sheet.getLastRow();
  if (last < 2) return null;
  const tokens = sheet.getRange(2, R.TOKEN + 1, last - 1, 1).getValues();
  for (let i = 0; i < tokens.length; i++) {
    if (String(tokens[i][0]).trim() === token) {
      const rowNum = i + 2;
      return { rowNum: rowNum, v: sheet.getRange(rowNum, 1, 1, RESULT_HEADERS.length).getValues()[0] };
    }
  }
  return null;
}

function findAttemptByToken(sheet, token) {
  return readResults(sheet).find(function (r) { return String(r.v[R.TOKEN]).trim() === token; }) || null;
}

function resultFromRow(v) {
  return {
    score: Number(v[R.SCORE]) || 0,
    correctCount: Number(v[R.CORRECT]) || 0,
    incorrectCount: Number(v[R.INCORRECT]) || 0,
    unansweredCount: Number(v[R.UNANSWERED]) || 0,
    ungradedCount: Number(v[R.UNGRADED]) || 0
  };
}

// What a student gets when reopening a finished set: questions, their saved answers and the key.
function reviewFromAttempt(questions, v) {
  const saved = parseSavedAnswers(v[R.ANSWERS]);
  return {
    status: String(v[R.STATUS]),            // "Submitted", "Submitted (auto)" or "Submitted (late)"
    submittedAt: isoOrEmpty(v[R.SUBMITTED]),
    questions: questions.map(function (q) {
      return {
        id: q.id,
        question: q.question,
        rawOptions: q.rawOptions,
        correctMark: q.correctMark,
        incorrectMark: q.incorrectMark,
        ans: q.ans,
        chosen: normalizeChoice(saved[q.id])
      };
    })
  };
}

function answerKeyOf(questions) {
  return questions.map(function (q) { return { id: q.id, ans: q.ans }; });
}

/* ===================== START / SUBMIT ===================== */
function startExam(p) {
  const studentId = String(p.studentId || '').trim();
  const code = String(p.code || '').trim();
  if (!studentId || !code) return fail('MISSING_FIELDS', 'Student ID and verification code are required.');

  const ref = String(p.ref || '').trim();
  if (!ref) return fail('NO_SHEET', 'No exam set was selected.');

  const entry = findDirectoryEntry(ref);
  if (!entry || !entry.sheetId) return fail('SHEET_NOT_ALLOWED', 'This exam set is not available.');
  const sheetId = entry.sheetId;

  const auth = authenticateStudent(studentId, code, entry.special);
  if (auth.error) return auth.error;
  const student = auth.student;

  if (!classAllowed(entry.className, student.className)) return wrongClassError(entry, student.className);

  const questions = loadExam(sheetId); // throws a clear message if a required column is missing
  if (questions.length === 0) {
    return { status: 'ok', token: '', durationSeconds: 0, questions: [] };
  }

  // An earlier attempt that ran out of time is auto-submitted from its saved answers before we decide anything.
  finalizeExpiredAttempts(student.id);

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = getResultsSheet();
    const now = Date.now();
    const mine = readResults(sheet).filter(function (r) {
      return sameText(r.v[R.ID], student.id) && String(r.v[R.SHEET]).trim() === sheetId && !isReset(r.v[R.STATUS]);
    });

    // An in-progress attempt that ran out of time (plus grace) is closed as Expired.
    mine.forEach(function (r) {
      if (r.v[R.STATUS] === STATUS_IN_PROGRESS && now > toMs(r.v[R.DEADLINE]) + GRACE_SECONDS * 1000) {
        sheet.getRange(r.rowNum, R.STATUS + 1).setValue('Expired');
        r.v[R.STATUS] = 'Expired';
      }
    });

    const active = mine.find(function (r) { return r.v[R.STATUS] === STATUS_IN_PROGRESS; });
    if (active) {
      const minutes = Math.max(1, Math.ceil((toMs(active.v[R.DEADLINE]) + GRACE_SECONDS * 1000 - now) / 60000));
      return fail('ATTEMPT_IN_PROGRESS',
        'An attempt for this set is already in progress. Finish it, or try again in about ' + minutes + ' minute(s).');
    }

    if (!ALLOW_RETAKE && mine.length > 0) {
      const done = mine.find(function (r) { return String(r.v[R.STATUS]).indexOf('Submitted') === 0; });
      return fail('ALREADY_SUBMITTED',
        done ? 'You have already submitted this set.' : 'Your attempt for this set has already been used. Ask your teacher to reset it.',
        // The student proved who they are with ID + code above, so a finished attempt may be reviewed:
        // their own answers next to the key (the same thing they saw right after submitting).
        done ? { result: resultFromRow(done.v), review: reviewFromAttempt(questions, done.v) } : {});
    }

    const durationSeconds = questions.length * SECONDS_PER_QUESTION;
    const token = Utilities.getUuid();
    sheet.appendRow([
      student.id, student.name, student.className, entry.subject, entry.chapter, entry.setNo, sheetId, token,
      new Date(now), new Date(now + durationSeconds * 1000), '', STATUS_IN_PROGRESS, '', '', '', '', '', '', ''
    ]);

    return {
      status: 'ok',
      token: token,
      durationSeconds: durationSeconds,
      autosaveSeconds: AUTOSAVE_SECONDS,
      questions: questions.map(function (q) {
        return { id: q.id, question: q.question, rawOptions: q.rawOptions, correctMark: q.correctMark, incorrectMark: q.incorrectMark };
      })
    };
  } finally {
    lock.releaseLock();
  }
}

function submitExam(p) {
  const token = String(p.token || '').trim();
  const studentId = String(p.studentId || '').trim();
  const invalid = fail('INVALID_TOKEN', 'This exam session was not found. Please reopen the exam from the directory.');
  if (!token || !studentId) return invalid;

  // Slow work (reading + grading) happens OUTSIDE the lock; the lock only covers the quick check-and-write.
  const sheet = getResultsSheet();
  const first = findAttemptByToken(sheet, token);
  if (!first || !sameText(first.v[R.ID], studentId)) return invalid;

  const sheetId = String(first.v[R.SHEET]).trim();
  const questions = loadExam(sheetId);
  const graded = gradeAnswers(questions, p.answers);

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const rec = findAttemptByToken(sheet, token); // re-read: rows may have moved or changed
    if (!rec || !sameText(rec.v[R.ID], studentId)) return invalid;

    const status = String(rec.v[R.STATUS]);
    if (isReset(status)) {
      return fail('ATTEMPT_RESET', 'Your teacher reset this attempt. Open the exam again from the directory to start fresh.');
    }
    if (status !== STATUS_IN_PROGRESS) {
      if (status.indexOf('Submitted') === 0) {
        // Idempotent: a retry or a second tab gets the stored result.
        return { status: 'ok', alreadySubmitted: true, result: resultFromRow(rec.v), answers: answerKeyOf(questions) };
      }
      return fail('ATTEMPT_EXPIRED', 'This attempt is no longer accepting answers (it expired or was rejected as late).');
    }

    const now = Date.now();
    const lateSeconds = Math.max(0, Math.round((now - toMs(rec.v[R.DEADLINE])) / 1000));
    const isLate = lateSeconds > GRACE_SECONDS;

    if (isLate && REJECT_LATE_SUBMISSIONS) {
      sheet.getRange(rec.rowNum, R.SUBMITTED + 1, 1, R.LATE - R.SUBMITTED + 1)
        .setValues([[new Date(now), 'Late - rejected', '', '', '', '', '', lateSeconds]]);
      return fail('LATE_SUBMISSION', 'Time was up before your answers reached the server, so this attempt was not accepted.');
    }

    // Past deadline + grace the browser's payload is NOT trusted (the time limit would otherwise be optional: a student
    // could keep answering after time-up and submit later). The server's last autosave is graded instead, exactly like
    // the auto-submit does. Within the grace window the payload is used so a normal time-up submit loses nothing.
    const finalGraded = isLate ? gradeAnswers(questions, parseSavedAnswers(rec.v[R.ANSWERS])) : graded;
    writeFinalRow(sheet, rec.rowNum, now, isLate ? 'Submitted (late)' : 'Submitted', finalGraded, lateSeconds);

    return { status: 'ok', result: finalGraded.result, answers: answerKeyOf(questions) };
  } finally {
    lock.releaseLock();
  }
}

/* ===================== AUTOSAVE & AUTO-SUBMIT ===================== */
// Called by the browser every AUTOSAVE_SECONDS (only when answers changed) and when the page is closed.
// Also returns the server's remaining time so the browser timer cannot be stretched by changing the device clock.
function saveProgress(p) {
  const token = String(p.token || '').trim();
  const studentId = String(p.studentId || '').trim();
  const invalid = fail('INVALID_TOKEN', 'This exam session was not found.');
  if (!token || !studentId) return invalid;

  const answers = p.answers && typeof p.answers === 'object' ? p.answers : {};
  const clean = {};
  Object.keys(answers).forEach(function (id) {
    const letter = normalizeChoice(answers[id]);
    if (letter) clean[id] = letter;
  });

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = getResultsSheet();
    const rec = findRowByToken(sheet, token);
    if (!rec || !sameText(rec.v[R.ID], studentId)) return invalid;

    const status = String(rec.v[R.STATUS]);
    if (isReset(status)) return fail('ATTEMPT_RESET', 'Your teacher reset this attempt.');
    if (status.indexOf('Submitted') === 0) return fail('ALREADY_SUBMITTED', 'This attempt was already submitted.');
    if (status !== STATUS_IN_PROGRESS) return fail('ATTEMPT_EXPIRED', 'This attempt is no longer accepting answers.');

    const now = Date.now();
    const deadline = toMs(rec.v[R.DEADLINE]);
    if (now > deadline + GRACE_SECONDS * 1000) {
      return fail('ATTEMPT_EXPIRED', 'Time is up.'); // not saved: it will be auto-submitted from the previous save
    }

    sheet.getRange(rec.rowNum, R.ANSWERS + 1).setValue(JSON.stringify(clean).slice(0, 49000));
    return { status: 'ok', remainingSeconds: Math.max(0, Math.round((deadline - now) / 1000)) };
  } finally {
    lock.releaseLock();
  }
}

// Auto-submits every in-progress attempt that is past deadline + grace, grading the last saved answers.
// Pass a student ID to handle just that student. Safe to run any time (idempotent).
function finalizeExpiredAttempts(onlyStudentId) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = getResultsSheet();
    const now = Date.now();
    let count = 0;

    readResults(sheet).forEach(function (rec) {
      if (rec.v[R.STATUS] !== STATUS_IN_PROGRESS) return;
      if (onlyStudentId && !sameText(rec.v[R.ID], onlyStudentId)) return;
      if (now <= toMs(rec.v[R.DEADLINE]) + GRACE_SECONDS * 1000) return;

      try {
        const questions = loadExam(String(rec.v[R.SHEET]).trim());
        const graded = gradeAnswers(questions, parseSavedAnswers(rec.v[R.ANSWERS]));
        writeFinalRow(sheet, rec.rowNum, now, 'Submitted (auto)', graded, 0);
        count++;
      } catch (err) {
        // e.g. the exam sheet is temporarily unreadable: leave it in progress, the next run retries.
      }
    });
    return count;
  } finally {
    lock.releaseLock();
  }
}

// Target of the time-driven trigger (a trigger passes an event object, so it gets its own wrapper).
function autoSubmitTick() {
  finalizeExpiredAttempts();
}

// One-time setup: run in the editor to auto-submit overdue attempts every minute, even if nobody is online.
function installAutoSubmitTrigger() {
  removeAutoSubmitTrigger();
  ScriptApp.newTrigger('autoSubmitTick').timeBased().everyMinutes(1).create();
  Logger.log('Auto-submit trigger installed: overdue attempts are submitted every minute.');
}

function removeAutoSubmitTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'autoSubmitTick') ScriptApp.deleteTrigger(t);
  });
}

/* ===================== TEACHER ADMIN ===================== */
// One-time setup: run this in the Apps Script editor, then read the key in View > Logs.
function generateAdminKey() {
  const key = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  PropertiesService.getScriptProperties().setProperty('ADMIN_KEY', key);
  Logger.log('ADMIN KEY (keep it private): ' + key);
  return key;
}

function safeEqual(a, b) {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

// Returns an error object, or null when the key is valid. Wrong keys trigger a lockout.
function requireAdmin(key) {
  const stored = PropertiesService.getScriptProperties().getProperty('ADMIN_KEY');
  if (!stored) {
    return fail('ADMIN_DISABLED', 'Teacher access is not set up yet. Run generateAdminKey() in the Apps Script editor.');
  }
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('adminfail') || 0);
  if (fails >= MAX_CODE_ATTEMPTS) {
    return fail('LOCKED_OUT', 'Too many incorrect admin keys. Please wait ' + Math.ceil(LOCKOUT_SECONDS / 60) + ' minutes.');
  }
  if (!safeEqual(String(key || ''), stored)) {
    cache.put('adminfail', String(fails + 1), LOCKOUT_SECONDS);
    return fail('ADMIN_DENIED', 'Incorrect admin key.');
  }
  cache.remove('adminfail');
  return null;
}

// Public handle for an attempt (the real token is never sent to the browser).
function attemptIdOf(token) {
  return md5Hex(String(token)).slice(0, 12);
}

function isoOrEmpty(value) {
  const ms = toMs(value);
  return ms ? new Date(ms).toISOString() : '';
}

// "Set 1", "set1", " 1 " all become "1".
function normSetLabel(value) {
  return String(value == null ? '' : value).toLowerCase().replace(/^\s*set\s*/, '').trim();
}

function adminListAttempts(p) {
  const denied = requireAdmin(p.adminKey);
  if (denied) return denied;

  // All filters are optional and combine (AND). Student ID and subject match partial text; set matches "1" or "Set 1".
  finalizeExpiredAttempts(); // show up-to-date statuses

  const studentFilter = String(p.studentId || '').trim().toLowerCase();
  const subjectFilter = String(p.subject || '').trim().toLowerCase();
  const setFilter = normSetLabel(p.setNo);
  const rows = readResults(getResultsSheet())
    .filter(function (r) {
      if (!r.v[R.TOKEN]) return false;
      if (studentFilter && String(r.v[R.ID]).toLowerCase().indexOf(studentFilter) === -1) return false;
      if (subjectFilter && String(r.v[R.SUBJECT]).toLowerCase().indexOf(subjectFilter) === -1) return false;
      if (setFilter && normSetLabel(r.v[R.SET]) !== setFilter) return false;
      return true;
    })
    .sort(function (a, b) { return toMs(b.v[R.STARTED]) - toMs(a.v[R.STARTED]); })
    .slice(0, 300);

  return {
    status: 'ok',
    attempts: rows.map(function (r) {
      return {
        attemptId: attemptIdOf(r.v[R.TOKEN]),
        studentId: String(r.v[R.ID]),
        name: String(r.v[R.NAME]),
        className: String(r.v[R.CLASS]),
        subject: String(r.v[R.SUBJECT]),
        chapter: String(r.v[R.CHAPTER]),
        setNo: String(r.v[R.SET]),
        status: String(r.v[R.STATUS]),
        score: r.v[R.SCORE] === '' ? '' : Number(r.v[R.SCORE]),
        startedAt: isoOrEmpty(r.v[R.STARTED]),
        submittedAt: isoOrEmpty(r.v[R.SUBMITTED]),
        secondsLate: Number(r.v[R.LATE]) || 0
      };
    })
  };
}

// Full review of one attempt: every question with the student's choice, the correct option and the marks awarded.
// Answers come from the Answers column (final answers once submitted, the last autosave while in progress).
function adminGetAttemptDetail(p) {
  const denied = requireAdmin(p.adminKey);
  if (denied) return denied;

  const attemptId = String(p.attemptId || '').trim();
  if (!attemptId) return fail('MISSING_FIELDS', 'No attempt selected.');

  const rec = readResults(getResultsSheet()).find(function (r) {
    return r.v[R.TOKEN] && attemptIdOf(r.v[R.TOKEN]) === attemptId;
  });
  if (!rec) return fail('NOT_FOUND', 'That attempt was not found. Reload the list and try again.');

  const v = rec.v;
  let questions;
  try {
    questions = loadExam(String(v[R.SHEET]).trim());
  } catch (err) {
    return fail('EXAM_UNREADABLE', 'Could not read the question sheet for this set: ' + ((err && err.message) || err));
  }

  const saved = parseSavedAnswers(v[R.ANSWERS]);
  const known = {};
  let total = 0;

  const items = questions.map(function (q, i) {
    known[q.id] = true;
    const chosen = normalizeChoice(saved[q.id]);
    const outcome = markOutcome(q, chosen);
    total += outcome.marks;
    return {
      no: i + 1,
      id: q.id,
      question: q.question,
      options: q.rawOptions,
      chosen: chosen,
      correct: q.ans,
      verdict: outcome.verdict,
      marks: outcome.marks
    };
  });

  // Saved answers whose question id no longer exists means the question sheet was edited after this attempt.
  const orphaned = Object.keys(saved).filter(function (id) { return !known[id]; }).length;
  const finished = String(v[R.STATUS]).indexOf('Submitted') === 0;

  return {
    status: 'ok',
    attempt: {
      attemptId: attemptId,
      studentId: String(v[R.ID]),
      name: String(v[R.NAME]),
      className: String(v[R.CLASS]),
      subject: String(v[R.SUBJECT]),
      chapter: String(v[R.CHAPTER]),
      setNo: String(v[R.SET]),
      status: String(v[R.STATUS]),
      startedAt: isoOrEmpty(v[R.STARTED]),
      submittedAt: isoOrEmpty(v[R.SUBMITTED]),
      secondsLate: Number(v[R.LATE]) || 0,
      // The score recorded at submit time; "recalculated" is what today's key gives (differs if the sheet was edited).
      score: v[R.SCORE] === '' ? '' : Number(v[R.SCORE]),
      recalculatedScore: Number(total.toFixed(2)) + 0,
      correctCount: finished ? Number(v[R.CORRECT]) || 0 : null,
      incorrectCount: finished ? Number(v[R.INCORRECT]) || 0 : null,
      unansweredCount: finished ? Number(v[R.UNANSWERED]) || 0 : null,
      ungradedCount: finished ? Number(v[R.UNGRADED]) || 0 : null
    },
    questions: items,
    orphanedAnswers: orphaned
  };
}

// Marks the attempt "Reset": the row stays as an audit trail, but it no longer counts as used,
// and a student still holding its token can no longer submit it.
function adminResetAttempt(p) {
  const denied = requireAdmin(p.adminKey);
  if (denied) return denied;

  const attemptId = String(p.attemptId || '').trim();
  if (!attemptId) return fail('MISSING_FIELDS', 'No attempt selected.');

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = getResultsSheet();
    const rec = readResults(sheet).find(function (r) {
      return r.v[R.TOKEN] && attemptIdOf(r.v[R.TOKEN]) === attemptId;
    });
    if (!rec) return fail('NOT_FOUND', 'That attempt was not found. Reload the list and try again.');

    const previous = String(rec.v[R.STATUS]);
    if (!isReset(previous)) {
      sheet.getRange(rec.rowNum, R.STATUS + 1).setValue(STATUS_RESET);
    }
    return { status: 'ok', previousStatus: previous, studentId: String(rec.v[R.ID]) };
  } finally {
    lock.releaseLock();
  }
}
