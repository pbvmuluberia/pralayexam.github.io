// Requires common.js (APPS_SCRIPT_URL, fetchJson, storage helpers, theme, updateStatus, showToast, escapeHtml)

let examQuestions = [];
let currentQuestionIndex = 0;
let userAnswers = {}; // { questionIndex: 'A' | 'B' | 'C' | 'D' }
let isSubmitted = false;
let isSubmitting = false;   // a submit request is in flight
let isVerifying = false;    // a verifyStudentId request is in flight
let isStarting = false;     // a startExam request is in flight
let timeExpired = false;    // the timer reached zero: answers are locked
let examSheetId = '';
let examToken = '';         // optional session token issued by the server at startExam
let attemptClosed = false;    // the server rejected/closed this attempt: never re-save or resubmit it
let examAttemptId = '';     // identifies one attempt, so tabs can tell "mine" from "someone else's"
let pendingStudent = null;
let pendingSpecial = false; // the chosen set needs the student's special code (decided by the server)
let verifiedStudent = null;
let verifiedStudentCode = '';
let lastScoreSummary = null;
let examTimerInterval = null;
let examDeadline = 0;       // absolute timestamp (ms); immune to throttled timers
let examDurationSeconds = 0;
let remainingSeconds = 0;

const OPTION_KEYS = ['A', 'B', 'C', 'D'];

window.addEventListener('DOMContentLoaded', () => {
    initTheme();

    const idInput = document.getElementById('student-id-input');
    if (idInput) {
        idInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') verifyStudentId();
        });
    }

    const codeInput = document.getElementById('student-code-input');
    if (codeInput) {
        codeInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') verifyStudentCode();
        });
    }

    setupModalFocusTrap();
    initExamPage();
});

window.addEventListener('pagehide', () => {
    saveExamState(lastScoreSummary);
});

// Warn before leaving mid-exam: leaving and reopening the exam ends the attempt.
window.addEventListener('beforeunload', (e) => {
    if (examQuestions.length > 0 && !isSubmitted && !attemptClosed) {
        e.preventDefault();
        e.returnValue = '';
    }
});

// The same attempt was submitted from another tab: lock this tab and show the result.
window.addEventListener('storage', (e) => {
    if (e.storageArea !== window.localStorage || !examSheetId || e.key !== getExamStorageKey() || !e.newValue) return;
    if (examQuestions.length === 0 || isSubmitted || isSubmitting) return;

    let incoming;
    try { incoming = JSON.parse(e.newValue); } catch (error) { return; }
    if (!incoming || incoming.attemptId !== examAttemptId || !incoming.isSubmitted || !incoming.scoreSummary) return;

    stopExamTimer();
    examQuestions = incoming.examQuestions;
    userAnswers = incoming.userAnswers || {};
    isSubmitted = true;
    lastScoreSummary = incoming.scoreSummary;
    renderQuestionPalette();
    renderScoreSummary(lastScoreSummary);
    showToast('This exam was opened in another tab and has been submitted.');
});

// Browsers throttle timers in background tabs; re-sync the clock as soon as the tab is visible.
document.addEventListener('visibilitychange', () => {
    if (!document.hidden && examTimerInterval) tickExamTimer();
});

function setupModalFocusTrap() {
    const modal = document.getElementById('student-auth-modal');
    if (!modal) return;
    modal.addEventListener('keydown', (e) => {
        if (e.key !== 'Tab') return;
        const focusables = [...modal.querySelectorAll('a[href], button:not([disabled]), input:not([disabled])')]
            .filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
        }
    });
}

async function callAppsScript(payload) {
    const data = await fetchJson(APPS_SCRIPT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload)
    }, 25000);

    if (data.status !== 'ok') {
        const error = new Error(data.message || 'Apps Script request failed');
        error.code = data.code || ''; // e.g. INVALID_CODE, LOCKED_OUT, ALREADY_SUBMITTED
        error.data = data;            // full response (ALREADY_SUBMITTED carries the earlier result)
        throw error;
    }
    return data;
}

/* ---------- Session persistence (localStorage so every tab sees the running attempt; the code is never stored) ---------- */
function getExamStorageKey() {
    return `exam-session:${examSheetId}`;
}

function isPageReload() {
    const navEntries = typeof performance !== 'undefined' && performance.getEntriesByType
        ? performance.getEntriesByType('navigation')
        : [];
    if (navEntries.length > 0) {
        return navEntries[0].type === 'reload';
    }
    return typeof performance !== 'undefined' && performance.navigation && performance.navigation.type === 1;
}

function saveExamState(scoreSummary = null) {
    if (!examSheetId || examQuestions.length === 0 || attemptClosed) return;

    // Another tab may already have submitted this attempt; never overwrite that with stale state.
    if (!isSubmitted) {
        const existing = loadExamState();
        if (existing && existing.attemptId === examAttemptId && existing.isSubmitted) return;
    }

    const ok = storageSet('localStorage', getExamStorageKey(), JSON.stringify({
        attemptId: examAttemptId,
        examQuestions,
        userAnswers,
        verifiedStudent,
        examToken,
        isSubmitted,
        scoreSummary
    }));
    if (!ok) console.warn('Could not persist exam state.');
}

function loadExamState() {
    if (!examSheetId) return null;
    try {
        const raw = storageGet('localStorage', getExamStorageKey());
        return raw ? JSON.parse(raw) : null;
    } catch (error) {
        return null;
    }
}

function clearExamState() {
    if (!examSheetId) return;
    storageRemove('localStorage', getExamStorageKey());
}

/* ---------- Page init & auth ---------- */
function hasSavedQuestions(state) {
    return Boolean(state && Array.isArray(state.examQuestions) && state.examQuestions.length > 0);
}

function isUnfinishedAttempt(state) {
    return hasSavedQuestions(state) && !(state.isSubmitted && state.scoreSummary);
}

async function restoreSavedAttempt(savedState) {
    examQuestions = savedState.examQuestions;
    userAnswers = savedState.userAnswers || {};
    verifiedStudent = savedState.verifiedStudent || null;
    examToken = savedState.examToken || '';
    examAttemptId = savedState.attemptId || examAttemptId;
    isSubmitted = Boolean(savedState.isSubmitted);
    lastScoreSummary = savedState.scoreSummary || null;
    currentQuestionIndex = 0;

    document.getElementById('student-auth-modal').classList.add('hidden');
    updateStatus('connected', `${examQuestions.length} Questions`);
    renderQuestionPalette();

    if (isSubmitted && lastScoreSummary) {
        document.getElementById('exam-loading-view').classList.add('hidden');
        renderScoreSummary(lastScoreSummary);
        return;
    }

    // The exam was left and reopened (refresh, new tab, Back, re-clicking Start): the attempt ends here.
    isSubmitted = false;
    await submitExam({ autoSubmitted: true });
}

async function initExamPage() {
    const params = new URLSearchParams(window.location.search);
    examSheetId = (params.get('ref') || '').trim(); // opaque set reference (NOT a Google Sheet ID)
    const subject = params.get('subject') || 'Study Material';
    const setLabel = params.get('set') || 'Exam';

    document.getElementById('nav-exam-tab').textContent = `${subject} (${setLabel})`;
    document.getElementById('mobile-nav-title').textContent = setLabel;
    document.title = `${setLabel} - ${subject} | Exam`;

    if (!examSheetId) {
        showErrorState(
            'No exam set was selected. Please return to the directory and select a set.',
            { retryable: false }
        );
        return;
    }

    const savedState = loadExamState();
    if (hasSavedQuestions(savedState)) {
        const finished = Boolean(savedState.isSubmitted && savedState.scoreSummary);
        // Unfinished attempt: ALWAYS resume it (it gets submitted), however the page was opened.
        // Finished attempt: show the result on reload; opening from the directory starts a new attempt.
        if (!finished || isPageReload()) {
            await restoreSavedAttempt(savedState);
            return;
        }
    }
    clearExamState();

    openStudentAuthModal();
}

function openStudentAuthModal() {
    updateStatus('connecting', 'Verify ID');
    document.getElementById('exam-loading-view').classList.add('hidden');
    document.getElementById('student-auth-modal').classList.remove('hidden');
    resetStudentIdStep();
}

function applyCodeStepLabels(special) {
    document.getElementById('student-code-label').textContent = special ? 'Special Code' : 'Verification Code';
    document.getElementById('student-code-input').placeholder = special ? 'Enter your special code' : 'Enter your code';
}

function resetStudentIdStep() {
    pendingStudent = null;
    pendingSpecial = false;
    applyCodeStepLabels(false);
    hideAuthError();
    document.getElementById('auth-step-id').classList.remove('hidden');
    document.getElementById('auth-step-code').classList.add('hidden');
    document.getElementById('student-code-input').value = '';
    document.getElementById('student-id-input').focus();
}

function showAuthError(message) {
    const errEl = document.getElementById('auth-error-msg');
    errEl.textContent = message;
    errEl.classList.remove('hidden');
}

function hideAuthError() {
    const errEl = document.getElementById('auth-error-msg');
    errEl.textContent = '';
    errEl.classList.add('hidden');
}

async function verifyStudentId() {
    if (isVerifying) return; // Enter key can fire while a request is running

    const idInput = document.getElementById('student-id-input');
    const enteredId = idInput.value.trim();
    hideAuthError();

    if (!enteredId) {
        showAuthError('Please enter your Student ID.');
        idInput.focus();
        return;
    }

    isVerifying = true;
    const btn = document.getElementById('verify-id-btn');
    const originalHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i><span>Checking...</span>';

    try {
        const data = await callAppsScript({
            action: 'verifyStudentId',
            studentId: enteredId,
            ref: examSheetId // lets the server say whether this set needs the special code
        });

        pendingStudent = data.student;
        pendingSpecial = Boolean(data.special);
        applyCodeStepLabels(pendingSpecial);
        document.getElementById('matched-student-name').textContent = pendingStudent.name;
        document.getElementById('matched-student-class').textContent = pendingStudent.className;
        document.getElementById('auth-step-id').classList.add('hidden');
        document.getElementById('auth-step-code').classList.remove('hidden');
        document.getElementById('student-code-input').focus();
    } catch (error) {
        console.error('Failed to verify student ID:', error);
        showAuthError(error.message);
    } finally {
        isVerifying = false;
        btn.disabled = false;
        btn.innerHTML = originalHtml;
    }
}

async function verifyStudentCode() {
    if (isStarting) return;

    if (!pendingStudent) {
        resetStudentIdStep();
        return;
    }

    const codeInput = document.getElementById('student-code-input');
    const enteredCode = codeInput.value.trim();
    hideAuthError();

    if (!enteredCode) {
        showAuthError('Please enter your verification code.');
        codeInput.focus();
        return;
    }

    verifiedStudent = pendingStudent;
    verifiedStudentCode = enteredCode;
    document.getElementById('student-auth-modal').classList.add('hidden');
    await fetchExamQuestions();
}

// Used by every "Retry" / "Refresh" button so none of them can silently start a fresh attempt.
function retryExamLoad() {
    // Exam is loaded but was never submitted (failed auto-submit / time-expired submit): resubmit it.
    if (examQuestions.length > 0 && !isSubmitted) {
        submitExam({ timedOut: timeExpired, autoSubmitted: !timeExpired });
        return;
    }
    if (!examSheetId) return;

    if (verifiedStudent && verifiedStudentCode) {
        fetchExamQuestions();
        return;
    }
    // No code in memory (e.g. after a refresh): the student must verify again.
    document.getElementById('exam-error-banner').classList.add('hidden');
    document.getElementById('exam-empty-view').classList.add('hidden');
    openStudentAuthModal();
}

async function fetchExamQuestions() {
    if (isStarting) return;

    // Another tab already has an unfinished attempt for this set: end that one instead of starting a second.
    const existing = loadExamState();
    if (isUnfinishedAttempt(existing) && existing.attemptId !== examAttemptId) {
        await restoreSavedAttempt(existing);
        return;
    }

    isStarting = true;

    updateStatus('connecting', 'Loading...');
    document.getElementById('exam-loading-view').classList.remove('hidden');
    document.getElementById('exam-error-banner').classList.add('hidden');
    document.getElementById('exam-empty-view').classList.add('hidden');
    document.getElementById('exam-workspace').classList.add('hidden');
    document.getElementById('exam-result-card').classList.add('hidden');

    try {
        const data = await callAppsScript({
            action: 'startExam',
            studentId: verifiedStudent?.id || '',
            code: verifiedStudentCode,
            ref: examSheetId
        });

        showToast(`Welcome, ${verifiedStudent?.name || 'student'}!`);

        examToken = data.token || '';
        examQuestions = (data.questions || []).map((q) => ({
            ...q,
            options: { ...(q.rawOptions || {}) },
            originalToDisplay: { A: 'A', B: 'B', C: 'C', D: 'D' },
            answer: ''
        }));

        currentQuestionIndex = 0;
        userAnswers = {};
        isSubmitted = false;
        isSubmitting = false;
        timeExpired = false;
        attemptClosed = false;
        examAttemptId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

        if (examQuestions.length === 0) {
            updateStatus('demo', '0 Questions');
            document.getElementById('exam-empty-view').classList.remove('hidden');
            return;
        }

        randomizeExam();
        lastScoreSummary = null;
        saveExamState();
        updateStatus('connected', `${examQuestions.length} Questions`);
        document.getElementById('exam-workspace').classList.remove('hidden');
        renderQuestionPalette();
        renderQuestion(0);
        // The server decides the duration (and checks it again on submit).
        startExamTimer(Number(data.durationSeconds) > 0 ? Number(data.durationSeconds) : examQuestions.length * 60);
    } catch (error) {
        console.error('Failed to load exam sheet:', error);
        const code = error.code || '';
        const needsCodeAgain = code === 'INVALID_CODE' || code === 'LOCKED_OUT'
            || /verification code|invalid code|incorrect code|wrong code/i.test(error.message);

        if (code === 'ALREADY_SUBMITTED') {
            showAlreadySubmitted(error);
        } else if (code === 'ATTEMPT_IN_PROGRESS') {
            showErrorState(error.message, { title: 'Exam Already In Progress', statusText: 'In Progress' });
        } else if (code === 'SHEET_NOT_ALLOWED' || code === 'NOT_ELIGIBLE') {
            showErrorState(error.message, { retryable: false,
                title: code === 'NOT_ELIGIBLE' ? 'Not Eligible' : 'Exam Not Available',
                statusText: code === 'NOT_ELIGIBLE' ? 'Not Eligible' : 'Not Available' });
        } else if (needsCodeAgain) {
            if (pendingStudent) {
                // Stay on the code step so the student can retype it.
                const codeInput = document.getElementById('student-code-input');
                document.getElementById('student-auth-modal').classList.remove('hidden');
                document.getElementById('auth-step-id').classList.add('hidden');
                document.getElementById('auth-step-code').classList.remove('hidden');
                codeInput.value = '';
                codeInput.focus();
            } else {
                openStudentAuthModal();
            }
            verifiedStudentCode = '';
            showAuthError(error.message);
        } else {
            showErrorState(`Could not load exam (${error.message}).`);
        }
    } finally {
        isStarting = false;
        document.getElementById('exam-loading-view').classList.add('hidden');
    }
}

// The server says this student already used this set: show the earlier result (without the answer review).
function showAlreadySubmitted(error) {
    const result = error.data && error.data.result;
    if (result) {
        updateStatus('demo', 'Already Submitted');
        renderScoreSummary(result);
        document.getElementById('view-answers-btn').classList.add('hidden');
        showToast(error.message);
    } else {
        showErrorState(error.message, { retryable: false, title: 'Exam Already Attempted', statusText: 'Already Attempted' });
    }
}

function showErrorState(message, { retryable = true, title = 'Unable to Load Exam Sheet', statusText = 'Load Failed' } = {}) {
    updateStatus('error', statusText);
    document.getElementById('exam-loading-view').classList.add('hidden');
    document.getElementById('exam-error-title').textContent = title;
    document.getElementById('exam-error-msg').textContent = message;
    document.getElementById('exam-retry-btn').classList.toggle('hidden', !retryable);
    document.getElementById('exam-error-banner').classList.remove('hidden');
}

/* ---------- Answer keys & shuffling ---------- */
function normalizeAnswerKey(rawAns, options = {}) {
    // Sheet cells can arrive as numbers, so never call string methods on the raw value.
    if (rawAns === undefined || rawAns === null) return '';
    const text = String(rawAns).trim();
    if (!text) return '';

    // 1) A letter: "a" / "B"
    const upper = text.toUpperCase();
    if (OPTION_KEYS.includes(upper)) return upper;

    // 2) Exact option text (checked BEFORE 1-4 so a correct answer whose text is "2" isn't read as option B)
    const lower = text.toLowerCase();
    const matchedKey = OPTION_KEYS.find((key) => String(options[key] ?? '').trim().toLowerCase() === lower);
    if (matchedKey) return matchedKey;

    // 3) Position: 1-4
    const numMap = { '1': 'A', '2': 'B', '3': 'C', '4': 'D' };
    return numMap[text] || '';
}

function shuffleArray(list) {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

function randomizeQuestionOptions(question) {
    const raw = question.rawOptions || {};
    const entries = OPTION_KEYS.map((key) => ({
        originalKey: key,
        text: raw[key] ?? '' // ?? keeps a legitimate option of 0
    }));
    const shuffled = shuffleArray(entries);

    const options = {};
    const originalToDisplay = {};
    shuffled.forEach((entry, idx) => {
        const displayKey = OPTION_KEYS[idx];
        options[displayKey] = entry.text;
        originalToDisplay[entry.originalKey] = displayKey;
    });

    return {
        ...question,
        options,
        originalToDisplay,
        answer: ''
    };
}

function randomizeExam() {
    examQuestions = shuffleArray(examQuestions).map(randomizeQuestionOptions);
}

/* ---------- Rendering ---------- */
function isAnswerLocked() {
    return isSubmitted || isSubmitting || timeExpired;
}

function refreshQuestionView() {
    const workspace = document.getElementById('exam-workspace');
    if (examQuestions.length > 0 && workspace && !workspace.classList.contains('hidden')) {
        renderQuestion(currentQuestionIndex);
    }
}

function renderQuestionPalette() {
    const grid = document.getElementById('question-numbers-grid');
    grid.innerHTML = '';

    examQuestions.forEach((_, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'q-num-btn';
        btn.textContent = idx + 1;
        btn.setAttribute('aria-label', `Go to question ${idx + 1}`);
        btn.onclick = () => renderQuestion(idx);
        grid.appendChild(btn);
    });

    updatePaletteStates();
}

function updatePaletteStates() {
    const buttons = document.querySelectorAll('#question-numbers-grid .q-num-btn');
    let answeredCount = 0;

    buttons.forEach((btn, idx) => {
        const isAnswered = Boolean(userAnswers[idx]);
        if (isAnswered) answeredCount += 1;

        btn.classList.toggle('answered', isAnswered);
        btn.classList.toggle('current', idx === currentQuestionIndex);
    });

    document.getElementById('answered-progress').textContent = `${answeredCount} / ${examQuestions.length}`;
}

function formatMarksLabel(item) {
    const parts = [];
    const pos = parseFloat(item.correctMark);
    const neg = parseFloat(item.incorrectMark);
    if (!Number.isNaN(pos) && pos !== 0) parts.push(`+${Math.abs(pos)}`);
    if (!Number.isNaN(neg) && neg !== 0) parts.push(`-${Math.abs(neg)}`); // always shown/scored as a deduction
    return parts.length ? `Marks: ${parts.join(' / ')}` : '';
}

function renderQuestion(index) {
    if (index < 0 || index >= examQuestions.length) return;
    currentQuestionIndex = index;

    const card = document.querySelector('.question-card');
    const isVisible = card && !card.closest('.hidden') && !document.getElementById('exam-workspace')?.classList.contains('hidden');
    const startHeight = isVisible ? card.getBoundingClientRect().height : 0;

    if (card) {
        clearTimeout(card._heightResetTimer);
        card.style.height = 'auto';
    }

    const item = examQuestions[index];
    const selectedOption = userAnswers[index] || '';
    const locked = isAnswerLocked();

    document.getElementById('question-counter').textContent = `Question ${index + 1} of ${examQuestions.length}`;
    document.getElementById('question-text').textContent = item.question;

    const marksEl = document.getElementById('question-marks');
    const marksLabel = formatMarksLabel(item);
    if (marksLabel) {
        marksEl.textContent = marksLabel;
        marksEl.classList.remove('hidden');
    } else {
        marksEl.classList.add('hidden');
    }

    const clearBtn = document.getElementById('clear-answer-btn');
    clearBtn.classList.toggle('hidden', !selectedOption || locked);

    const optionsList = document.getElementById('options-list');
    optionsList.innerHTML = '';

    OPTION_KEYS.forEach((key) => {
        const optText = String(item.options[key] ?? '');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'option-choice';
        btn.disabled = locked;
        btn.setAttribute('role', 'radio');
        btn.setAttribute('aria-checked', selectedOption === key ? 'true' : 'false');

        if (selectedOption === key) {
            btn.classList.add('selected');
        }

        if (isSubmitted && item.answer) {
            if (key === item.answer) {
                btn.classList.add('correct-answer');
            } else if (selectedOption === key && selectedOption !== item.answer) {
                btn.classList.add('wrong-answer');
            }
        }

        btn.innerHTML = `
            <span class="option-key">${key}</span>
            <span class="option-value">${escapeHtml(optText !== '' ? optText : `Option ${key}`)}</span>
        `;
        btn.onclick = () => selectOption(key);
        optionsList.appendChild(btn);
    });

    document.getElementById('prev-btn').disabled = index === 0;
    document.getElementById('next-btn').disabled = index === examQuestions.length - 1;
    document.getElementById('submit-btn').classList.toggle('hidden', isSubmitted);
    document.getElementById('exam-timer-pill').classList.toggle('hidden', isSubmitted);

    updatePaletteStates();

    if (card && startHeight > 0 && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        const endHeight = card.getBoundingClientRect().height;
        if (Math.abs(endHeight - startHeight) > 1) {
            card.style.height = `${startHeight}px`;
            card.offsetHeight; // force layout before starting transition
            card.style.height = `${endHeight}px`;
            card._heightResetTimer = setTimeout(() => {
                card.style.height = 'auto';
            }, 320);
        }
    }
}

/* ---------- Timer (deadline based) ---------- */
function formatTimer(totalSeconds) {
    const safeSeconds = Math.max(0, totalSeconds);
    const hrs = Math.floor(safeSeconds / 3600);
    const mins = Math.floor((safeSeconds % 3600) / 60);
    const secs = safeSeconds % 60;
    const mm = String(mins).padStart(2, '0');
    const ss = String(secs).padStart(2, '0');
    if (hrs > 0) {
        return `${String(hrs).padStart(2, '0')}:${mm}:${ss}`;
    }
    return `${mm}:${ss}`;
}

function updateTimerDisplay() {
    const timerEl = document.getElementById('exam-timer');
    const pillEl = document.getElementById('exam-timer-pill');
    if (!timerEl || !pillEl) return;

    timerEl.textContent = formatTimer(remainingSeconds);
    // Warn in the last minute, or the last 10% for short exams (so a 1-question exam isn't red from the start).
    pillEl.classList.toggle('timer-warning', remainingSeconds <= Math.min(60, examDurationSeconds * 0.1));
}

function startExamTimer(durationSeconds) {
    stopExamTimer();
    examDurationSeconds = Math.max(0, durationSeconds);
    examDeadline = Date.now() + examDurationSeconds * 1000;
    timeExpired = false;

    const pillEl = document.getElementById('exam-timer-pill');
    if (pillEl) {
        pillEl.classList.remove('hidden');
    }

    tickExamTimer();
    examTimerInterval = setInterval(tickExamTimer, 500);
}

function tickExamTimer() {
    remainingSeconds = Math.max(0, Math.ceil((examDeadline - Date.now()) / 1000));
    updateTimerDisplay();

    if (remainingSeconds <= 0 && !timeExpired) {
        timeExpired = true;
        stopExamTimer();
        if (!isSubmitting && !isSubmitted) {
            submitExam({ timedOut: true });
        } else {
            refreshQuestionView(); // lock answers
        }
    }
}

function stopExamTimer() {
    if (examTimerInterval) {
        clearInterval(examTimerInterval);
        examTimerInterval = null;
    }
}

/* ---------- Answering & navigation ---------- */
function selectOption(optionKey) {
    if (isAnswerLocked()) return;
    userAnswers[currentQuestionIndex] = optionKey;
    saveExamState();
    renderQuestion(currentQuestionIndex);
    // renderQuestion rebuilds the buttons; put keyboard focus back on the chosen one.
    const selected = document.querySelector('#options-list .option-choice.selected');
    if (selected) selected.focus({ preventScroll: true });
}

function clearCurrentAnswer() {
    if (isAnswerLocked()) return;
    delete userAnswers[currentQuestionIndex];
    saveExamState();
    renderQuestion(currentQuestionIndex);
}

function prevQuestion() {
    if (currentQuestionIndex > 0) {
        renderQuestion(currentQuestionIndex - 1);
    }
}

function nextQuestion() {
    if (currentQuestionIndex < examQuestions.length - 1) {
        renderQuestion(currentQuestionIndex + 1);
    }
}

/* ---------- Submit & scoring ---------- */
// The browser sends only what the student chose (as ORIGINAL option letters, since options are shuffled);
// the server grades it and returns the score plus the key. Nothing is scored locally.
async function fetchAndApplyAnswers() {
    const answers = {};
    examQuestions.forEach((q, idx) => {
        const chosen = userAnswers[idx];
        if (!chosen) return;
        const original = OPTION_KEYS.find((key) => (q.originalToDisplay || {})[key] === chosen);
        if (original) answers[q.id] = original;
    });

    const data = await callAppsScript({
        action: 'submitExam',
        studentId: verifiedStudent?.id || '',
        token: examToken,
        answers
    });

    const keyById = new Map((data.answers || []).map((row) => [String(row.id), row.ans]));
    examQuestions.forEach((q) => {
        const originalKey = keyById.get(String(q.id));
        q.answer = originalKey ? ((q.originalToDisplay || {})[originalKey] || '') : '';
    });

    const r = data.result || {};
    return {
        score: Number(r.score) || 0,
        correctCount: Number(r.correctCount) || 0,
        incorrectCount: Number(r.incorrectCount) || 0,
        unansweredCount: Number(r.unansweredCount) || 0,
        ungradedCount: Number(r.ungradedCount) || 0
    };
}

function renderScoreSummary(summary) {
    document.getElementById('final-score-value').textContent = summary.score;
    document.getElementById('correct-count').textContent = summary.correctCount;
    document.getElementById('incorrect-count').textContent = summary.incorrectCount;
    document.getElementById('unanswered-count').textContent = summary.unansweredCount;

    const ungraded = summary.ungradedCount || 0;
    const note = document.getElementById('ungraded-note');
    if (note) {
        if (ungraded > 0) {
            note.textContent = `${ungraded} answered question${ungraded === 1 ? ' has' : 's have'} no valid answer key in the sheet and ${ungraded === 1 ? 'was' : 'were'} not scored.`;
            note.classList.remove('hidden');
        } else {
            note.classList.add('hidden');
        }
    }

    document.getElementById('exam-error-banner').classList.add('hidden');
    document.getElementById('exam-workspace').classList.add('hidden');
    document.getElementById('exam-result-card').classList.remove('hidden');
    document.getElementById('view-answers-btn').classList.remove('hidden');
}

async function submitExam({ autoSubmitted = false, timedOut = false } = {}) {
    if (examQuestions.length === 0 || isSubmitted || isSubmitting) return;

    // Ask before a manual submit; never before a time-out or post-refresh auto-submit.
    if (!autoSubmitted && !timedOut && !timeExpired) {
        const unanswered = examQuestions.length - Object.keys(userAnswers).length;
        const message = unanswered > 0
            ? `You have ${unanswered} unanswered question${unanswered === 1 ? '' : 's'}. Submit anyway?`
            : 'Submit your exam now? You will not be able to change your answers.';
        if (!window.confirm(message)) return;
    }

    // Lock answers immediately. The timer keeps running while we submit, so a failed
    // request can no longer be used to gain extra time.
    isSubmitting = true;
    document.getElementById('exam-error-banner').classList.add('hidden');
    refreshQuestionView();

    const submitBtn = document.getElementById('submit-btn');
    const originalBtnHtml = submitBtn.innerHTML;
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i><span>Submitting...</span>';

    if (autoSubmitted) {
        updateStatus('connecting', 'Submitting...');
        document.getElementById('exam-loading-view').classList.remove('hidden');
    }

    try {
        const summary = await fetchAndApplyAnswers();
        isSubmitted = true;
        isSubmitting = false;
        stopExamTimer();

        lastScoreSummary = summary;
        saveExamState(lastScoreSummary);
        updateStatus('connected', `${examQuestions.length} Questions`);
        renderScoreSummary(lastScoreSummary);

        if (timedOut || timeExpired) {
            showToast("Time's up! Exam auto-submitted.");
        } else if (autoSubmitted) {
            showToast('Exam was reopened — it has been auto-submitted.');
        } else {
            showToast('Exam submitted!');
        }
    } catch (error) {
        isSubmitting = false;
        console.error('Failed to fetch answers on submit:', error);

        if (['ATTEMPT_EXPIRED', 'LATE_SUBMISSION', 'INVALID_TOKEN'].includes(error.code)) {
            // The server will never accept this attempt: lock it, stop saving it, and do not offer a retry.
            attemptClosed = true;
            timeExpired = true;
            stopExamTimer();
            clearExamState();
            document.getElementById('exam-workspace').classList.add('hidden');
            showErrorState(error.message, { retryable: false, title: 'Exam Not Accepted', statusText: 'Submit Rejected' });
        } else if (autoSubmitted) {
            showErrorState(`Could not auto-submit exam after reopening (${error.message}).`,
                { title: 'Unable to Submit Exam', statusText: 'Submit Failed' });
        } else if (timedOut || timeExpired) {
            showErrorState(`Time is up, but the exam could not be submitted (${error.message}). Your answers are locked — retry to submit.`,
                { title: 'Unable to Submit Exam', statusText: 'Submit Failed' });
        } else {
            showToast('Could not fetch answers from sheet. Please try submitting again.');
        }
        refreshQuestionView(); // re-enable answering only if time hasn't run out
    } finally {
        if (autoSubmitted) {
            document.getElementById('exam-loading-view').classList.add('hidden');
        }
        submitBtn.disabled = false;
        submitBtn.innerHTML = originalBtnHtml;
    }
}

function viewQuestionAnswers() {
    document.getElementById('view-answers-btn').classList.add('hidden');
    document.getElementById('exam-workspace').classList.remove('hidden');
    const questionCard = document.getElementById('exam-workspace');
    questionCard.scrollIntoView({ behavior: 'smooth' });
    renderQuestion(0);
}
