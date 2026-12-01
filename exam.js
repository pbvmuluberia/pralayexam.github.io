const STUDENT_SHEET_ID = '1R-w_oHVtzlObNdUqs2qDuYdylbxu2HKM29YXD_Q-BH0';

let examQuestions = [];
let currentQuestionIndex = 0;
let userAnswers = {}; // { questionIndex: 'A' | 'B' | 'C' | 'D' }
let isSubmitted = false;
let examSheetId = '';
let sheetColumns = null; // Stores column IDs resolved from sheet headers
let studentColumns = null;
let pendingStudent = null;
let verifiedStudent = null;
let lastScoreSummary = null;
let examTimerInterval = null;
let remainingSeconds = 0;

const OPTION_KEYS = ['A', 'B', 'C', 'D'];

window.addEventListener('DOMContentLoaded', () => {
    const savedTheme = localStorage.getItem('preferred-theme') || 'system';
    const radio = document.getElementById(savedTheme);
    if (radio) radio.checked = true;
    applyThemeAttribute(savedTheme);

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

    initExamPage();
});

window.addEventListener('pagehide', () => {
    saveExamState(lastScoreSummary);
});

function setTheme(theme) {
    localStorage.setItem('preferred-theme', theme);
    const radio = document.getElementById(theme);
    if (radio) radio.checked = true;

    const menuToggle = document.getElementById('menu-toggle');
    if (menuToggle) menuToggle.checked = false;

    if (document.startViewTransition) {
        document.startViewTransition(() => applyThemeAttribute(theme));
    } else {
        applyThemeAttribute(theme);
    }
}

function applyThemeAttribute(theme) {
    const validTheme = ['light', 'dark', 'system'].includes(theme) ? theme : 'system';
    const container = document.querySelector('.theme-container');
    if (container) {
        container.setAttribute('data-active-theme', validTheme);
    }

    if (validTheme === 'system') {
        document.documentElement.removeAttribute('data-theme');
        document.documentElement.style.colorScheme = '';
    } else {
        document.documentElement.setAttribute('data-theme', validTheme);
        document.documentElement.style.colorScheme = validTheme;
    }
}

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
    if (!examSheetId || examQuestions.length === 0) return;
    try {
        sessionStorage.setItem(getExamStorageKey(), JSON.stringify({
            examQuestions,
            userAnswers,
            sheetColumns,
            verifiedStudent,
            isSubmitted,
            scoreSummary
        }));
    } catch (error) {
        console.warn('Could not persist exam state:', error);
    }
}

function loadExamState() {
    if (!examSheetId) return null;
    try {
        const raw = sessionStorage.getItem(getExamStorageKey());
        return raw ? JSON.parse(raw) : null;
    } catch (error) {
        return null;
    }
}

function clearExamState() {
    if (!examSheetId) return;
    try {
        sessionStorage.removeItem(getExamStorageKey());
    } catch (error) {
        // Ignore storage errors
    }
}

async function initExamPage() {
    const params = new URLSearchParams(window.location.search);
    examSheetId = (params.get('sheetId') || '').trim();
    const subject = params.get('subject') || 'Study Material';
    const setLabel = params.get('set') || 'Exam';

    document.getElementById('nav-exam-tab').textContent = `${subject} (${setLabel})`;
    document.getElementById('mobile-nav-title').textContent = setLabel;
    document.title = `${setLabel} - ${subject} | Exam`;

    if (!examSheetId) {
        showErrorState('No Google Sheet ID was provided for this set. Please return to the directory and select a set.');
        return;
    }

    if (isPageReload()) {
        const savedState = loadExamState();
        if (savedState && Array.isArray(savedState.examQuestions) && savedState.examQuestions.length > 0) {
            examQuestions = savedState.examQuestions;
            userAnswers = savedState.userAnswers || {};
            sheetColumns = savedState.sheetColumns || null;
            verifiedStudent = savedState.verifiedStudent || null;
            isSubmitted = Boolean(savedState.isSubmitted);
            lastScoreSummary = savedState.scoreSummary || null;
            currentQuestionIndex = 0;

            updateStatus('connected', `${examQuestions.length} Questions`);
            renderQuestionPalette();

            if (isSubmitted && lastScoreSummary) {
                document.getElementById('exam-loading-view').classList.add('hidden');
                renderScoreSummary(lastScoreSummary);
                return;
            }

            await submitExam({ autoSubmitted: true });
            return;
        }
    } else {
        clearExamState();
    }

    openStudentAuthModal();
}

function openStudentAuthModal() {
    updateStatus('connecting', 'Verify ID');
    document.getElementById('exam-loading-view').classList.add('hidden');
    document.getElementById('student-auth-modal').classList.remove('hidden');
    resetStudentIdStep();
}

function resetStudentIdStep() {
    pendingStudent = null;
    hideAuthError();
    document.getElementById('auth-step-id').classList.remove('hidden');
    document.getElementById('auth-step-code').classList.add('hidden');
    document.getElementById('student-code-input').value = '';
    const idInput = document.getElementById('student-id-input');
    idInput.focus();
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

async function resolveStudentColumns() {
    if (studentColumns) return studentColumns;

    let table = await fetchGvizTable('limit 0', STUDENT_SHEET_ID);
    let cols = table.cols || [];
    let labels = cols.map(col => (col.label || '').trim().toLowerCase());

    if (labels.every(h => h === '')) {
        table = await fetchGvizTable('limit 1', STUDENT_SHEET_ID);
        cols = table.cols || [];
        const firstRow = table.rows && table.rows[0] && table.rows[0].c ? table.rows[0].c : [];
        labels = cols.map((_, idx) => {
            const cell = firstRow[idx];
            return cell && cell.v !== null && cell.v !== undefined ? String(cell.v).trim().toLowerCase() : '';
        });
    }

    const usedColIds = new Set();
    const findColId = (matcher, fallbackId) => {
        const idx = labels.findIndex((h, i) => cols[i] && !usedColIds.has(cols[i].id) && matcher(h));
        if (idx !== -1 && cols[idx]) {
            usedColIds.add(cols[idx].id);
            return cols[idx].id;
        }
        if (!usedColIds.has(fallbackId) && cols.some(c => c.id === fallbackId)) {
            usedColIds.add(fallbackId);
            return fallbackId;
        }
        return null;
    };

    studentColumns = {
        idCol: findColId(h => h === 'id' || h === 'student id' || h === 'student_id' || h.includes('roll'), 'A'),
        nameCol: findColId(h => h === 'name' || h.includes('student name') || h.includes('name'), 'B'),
        classCol: findColId(h => h === 'class' || h.includes('class') || h.includes('grade') || h.includes('std'), 'C'),
        codeCol: findColId(h => h === 'code' || h.includes('code') || h.includes('pass') || h.includes('pin'), 'D')
    };

    return studentColumns;
}

function parseTableRowsWithLabels(table) {
    if (!table || !table.rows) return { labels: [], rows: [] };

    let labels = (table.cols || []).map(col => (col.label || '').trim().toLowerCase());
    let dataRows = table.rows;

    if (labels.every(h => h === '') && dataRows.length > 0 && dataRows[0].c) {
        labels = dataRows[0].c.map(cell => (cell && cell.v !== null && cell.v !== undefined ? String(cell.v).trim().toLowerCase() : ''));
        dataRows = dataRows.slice(1);
    }

    return { labels, rows: dataRows };
}

function getRowCellValue(row, idx) {
    if (!row || !row.c || idx < 0 || idx >= row.c.length || !row.c[idx]) return '';
    const cell = row.c[idx];
    const val = cell.f !== undefined && cell.f !== null ? cell.f : cell.v;
    return val !== null && val !== undefined ? String(val).trim() : '';
}

async function verifyStudentId() {
    const idInput = document.getElementById('student-id-input');
    const enteredId = idInput.value.trim();
    hideAuthError();

    if (!enteredId) {
        showAuthError('Please enter your Student ID.');
        idInput.focus();
        return;
    }

    const btn = document.getElementById('verify-id-btn');
    const originalHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i><span>Checking...</span>';

    try {
        const cols = await resolveStudentColumns();
        const selectCols = [...new Set([cols.idCol, cols.nameCol, cols.classCol].filter(Boolean))];
        const table = await fetchGvizTable(`select ${selectCols.join(', ')}`, STUDENT_SHEET_ID);
        const { rows } = parseTableRowsWithLabels(table);

        const idIdx = selectCols.indexOf(cols.idCol);
        const nameIdx = selectCols.indexOf(cols.nameCol);
        const classIdx = selectCols.indexOf(cols.classCol);

        const normalizedTarget = enteredId.toLowerCase();
        const matchedRow = rows.find(row => {
            const rowId = getRowCellValue(row, idIdx);
            return rowId && rowId.toLowerCase() === normalizedTarget;
        });

        if (!matchedRow) {
            showAuthError('Student ID not found. Please check and try again.');
            return;
        }

        const matchedId = getRowCellValue(matchedRow, idIdx);
        const matchedName = nameIdx !== -1 ? (getRowCellValue(matchedRow, nameIdx) || 'Student') : 'Student';
        const matchedClass = classIdx !== -1 ? (getRowCellValue(matchedRow, classIdx) || '-') : '-';

        pendingStudent = {
            id: matchedId,
            name: matchedName,
            className: matchedClass
        };

        document.getElementById('matched-student-name').textContent = matchedName;
        document.getElementById('matched-student-class').textContent = matchedClass;
        document.getElementById('auth-step-id').classList.add('hidden');
        document.getElementById('auth-step-code').classList.remove('hidden');
        document.getElementById('student-code-input').focus();
    } catch (error) {
        console.error('Failed to verify student ID:', error);
        showAuthError(`Could not verify ID (${error.message}). Ensure the student sheet is shared as "Anyone with the link can view".`);
    } finally {
        btn.disabled = false;
        btn.innerHTML = originalHtml;
    }
}

async function verifyStudentCode() {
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

    const btn = document.getElementById('verify-code-btn');
    const originalHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i><span>Verifying...</span>';

    try {
        const cols = await resolveStudentColumns();
        if (!cols.codeCol) {
            throw new Error('Code column not found in student sheet.');
        }

        const selectCols = [...new Set([cols.idCol, cols.codeCol].filter(Boolean))];
        const table = await fetchGvizTable(`select ${selectCols.join(', ')}`, STUDENT_SHEET_ID);
        const { rows } = parseTableRowsWithLabels(table);

        const idIdx = selectCols.indexOf(cols.idCol);
        const codeIdx = selectCols.indexOf(cols.codeCol);

        const targetId = pendingStudent.id.toLowerCase();
        const isValid = rows.some(row => {
            const rowId = getRowCellValue(row, idIdx);
            const rowCode = getRowCellValue(row, codeIdx);
            return rowId && rowId.toLowerCase() === targetId && rowCode === enteredCode;
        });

        if (!isValid) {
            showAuthError('Invalid verification code for this Student ID.');
            codeInput.select();
            return;
        }

        verifiedStudent = pendingStudent;
        document.getElementById('student-auth-modal').classList.add('hidden');
        showToast(`Welcome, ${verifiedStudent.name}!`);
        fetchExamQuestions();
    } catch (error) {
        console.error('Failed to verify student code:', error);
        showAuthError(`Could not verify code (${error.message}).`);
    } finally {
        btn.disabled = false;
        btn.innerHTML = originalHtml;
    }
}

async function fetchGvizTable(tqQuery, targetSheetId = examSheetId) {
    const queryParam = tqQuery ? `&tq=${encodeURIComponent(tqQuery)}` : '';
    const gvizUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(targetSheetId)}/gviz/tq?tqx=out:json${queryParam}`;

    const response = await fetch(gvizUrl);
    if (!response.ok) {
        throw new Error(`HTTP error! Status: ${response.status}`);
    }

    const rawText = await response.text();
    const jsonStart = rawText.indexOf('{');
    const jsonEnd = rawText.lastIndexOf('}') + 1;
    if (jsonStart === -1 || jsonEnd === 0) {
        throw new Error('Invalid response format. Sheet may be private.');
    }

    const data = JSON.parse(rawText.substring(jsonStart, jsonEnd));
    if (data.status === 'error') {
        throw new Error(data.errors?.[0]?.detailed_message || 'Google Sheet query error');
    }

    return data.table;
}

async function resolveSheetColumns() {
    let table = await fetchGvizTable('limit 0');
    let cols = table.cols || [];
    let labels = cols.map(col => (col.label || '').trim().toLowerCase());

    if (labels.every(h => h === '')) {
        table = await fetchGvizTable('limit 1');
        cols = table.cols || [];
        const firstRow = table.rows && table.rows[0] && table.rows[0].c ? table.rows[0].c : [];
        labels = cols.map((_, idx) => {
            const cell = firstRow[idx];
            return cell && cell.v !== null && cell.v !== undefined ? String(cell.v).trim().toLowerCase() : '';
        });
    }

    const usedColIds = new Set();
    const findColId = (matcher, fallbackId) => {
        const idx = labels.findIndex((h, i) => cols[i] && !usedColIds.has(cols[i].id) && matcher(h));
        if (idx !== -1 && cols[idx]) {
            usedColIds.add(cols[idx].id);
            return cols[idx].id;
        }
        if (!usedColIds.has(fallbackId) && cols.some(c => c.id === fallbackId)) {
            usedColIds.add(fallbackId);
            return fallbackId;
        }
        return null;
    };

    const qIdCol = findColId(h => h === 'qid' || h === 'id', 'A');
    const questionCol = findColId(h => h.includes('question') || h === 'q', 'B');
    const optACol = findColId(h => h === 'a' || h === 'option a' || h === 'option 1', 'C');
    const optBCol = findColId(h => h === 'b' || h === 'option b' || h === 'option 2', 'D');
    const optCCol = findColId(h => h === 'c' || h === 'option c' || h === 'option 3', 'E');
    const optDCol = findColId(h => h === 'd' || h === 'option d' || h === 'option 4', 'F');
    const ansCol = findColId(h => h === 'ans' || h.includes('answer') || h.includes('correct option'), 'G');
    const correctCol = findColId(h => h === 'correct' || h.includes('positive'), 'H');
    const incorrectCol = findColId(h => h === 'incorrect' || h.includes('negative'), 'I');

    return {
        qIdCol,
        questionCol,
        optACol,
        optBCol,
        optCCol,
        optDCol,
        ansCol,
        correctCol,
        incorrectCol
    };
}

async function fetchExamQuestions() {
    updateStatus('connecting', 'Loading...');
    document.getElementById('exam-loading-view').classList.remove('hidden');
    document.getElementById('exam-error-banner').classList.add('hidden');
    document.getElementById('exam-empty-view').classList.add('hidden');
    document.getElementById('exam-workspace').classList.add('hidden');
    document.getElementById('exam-result-card').classList.add('hidden');

    try {
        sheetColumns = await resolveSheetColumns();

        // Fetch only question, option, and marking columns (exclude answer column before submission)
        const selectCols = [...new Set([
            sheetColumns.qIdCol,
            sheetColumns.questionCol,
            sheetColumns.optACol,
            sheetColumns.optBCol,
            sheetColumns.optCCol,
            sheetColumns.optDCol,
            sheetColumns.correctCol,
            sheetColumns.incorrectCol
        ].filter(Boolean))];

        const table = await fetchGvizTable(`select ${selectCols.join(', ')}`);
        examQuestions = parseExamQuestionsTable(table);
        currentQuestionIndex = 0;
        userAnswers = {};
        isSubmitted = false;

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
        startExamTimer(examQuestions.length * 60);
    } catch (error) {
        console.error('Failed to load exam sheet:', error);
        showErrorState(`Could not read set sheet (${error.message}). Ensure sharing is set to "Anyone with the link can view".`);
    } finally {
        document.getElementById('exam-loading-view').classList.add('hidden');
    }
}

function showErrorState(message) {
    updateStatus('error', 'Load Failed');
    document.getElementById('exam-loading-view').classList.add('hidden');
    document.getElementById('exam-error-msg').textContent = message;
    document.getElementById('exam-error-banner').classList.remove('hidden');
}

function parseExamQuestionsTable(table) {
    if (!table || !table.rows) return [];

    let headers = (table.cols || []).map(col => (col.label || '').trim().toLowerCase());
    let dataRows = table.rows;

    if (headers.every(h => h === '') && dataRows.length > 0 && dataRows[0].c) {
        headers = dataRows[0].c.map(cell => (cell && cell.v !== null && cell.v !== undefined ? String(cell.v).trim().toLowerCase() : ''));
        dataRows = dataRows.slice(1);
    }

    const findCol = (matcher, fallback) => {
        const idx = headers.findIndex(matcher);
        return idx !== -1 ? idx : fallback;
    };

    const qIdIdx = findCol(h => h === 'qid' || h === 'id', 0);
    const questionIdx = findCol(h => h.includes('question') || h === 'q', 1);
    const optAIdx = findCol(h => h === 'a' || h === 'option a' || h === 'option 1', 2);
    const optBIdx = findCol(h => h === 'b' || h === 'option b' || h === 'option 2', 3);
    const optCIdx = findCol(h => h === 'c' || h === 'option c' || h === 'option 3', 4);
    const optDIdx = findCol(h => h === 'd' || h === 'option d' || h === 'option 4', 5);
    const correctIdx = findCol(h => h === 'correct' || h.includes('positive'), 6);
    const incorrectIdx = findCol(h => h === 'incorrect' || h.includes('negative'), 7);

    let defaultCorrectMark = '';
    let defaultIncorrectMark = '';
    const questions = [];

    dataRows.forEach(row => {
        if (!row.c) return;

        const getCell = (idx) => {
            if (idx < 0 || idx >= row.c.length || !row.c[idx]) return '';
            const cell = row.c[idx];
            const val = cell.f !== undefined && cell.f !== null ? cell.f : cell.v;
            return val !== null && val !== undefined ? String(val).trim() : '';
        };

        const rowCorrect = getCell(correctIdx);
        const rowIncorrect = getCell(incorrectIdx);
        if (!defaultCorrectMark && rowCorrect) defaultCorrectMark = rowCorrect;
        if (!defaultIncorrectMark && rowIncorrect) defaultIncorrectMark = rowIncorrect;

        const qId = getCell(qIdIdx);
        const questionText = getCell(questionIdx);
        if (!questionText || questionText.toLowerCase() === 'question' || qId.toLowerCase() === 'qid') {
            return;
        }

        const rawOptions = {
            A: getCell(optAIdx),
            B: getCell(optBIdx),
            C: getCell(optCIdx),
            D: getCell(optDIdx)
        };

        questions.push({
            id: qId || String(questions.length + 1),
            question: questionText,
            rawOptions,
            options: { ...rawOptions },
            originalToDisplay: { A: 'A', B: 'B', C: 'C', D: 'D' },
            answer: '',
            correctMark: rowCorrect || defaultCorrectMark,
            incorrectMark: rowIncorrect || defaultIncorrectMark
        });
    });

    return questions;
}

function normalizeAnswerKey(rawAns, options) {
    if (!rawAns) return '';
    const upper = rawAns.trim().toUpperCase();
    if (OPTION_KEYS.includes(upper)) return upper;

    const numMap = { '1': 'A', '2': 'B', '3': 'C', '4': 'D' };
    if (numMap[upper]) return numMap[upper];

    const lower = rawAns.trim().toLowerCase();
    const matchedKey = OPTION_KEYS.find(key => (options[key] || '').trim().toLowerCase() === lower);
    return matchedKey || '';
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
    const entries = OPTION_KEYS.map(key => ({
        originalKey: key,
        text: question.rawOptions[key] || ''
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

function renderQuestion(index) {
    if (index < 0 || index >= examQuestions.length) return;
    currentQuestionIndex = index;

    const item = examQuestions[index];
    const selectedOption = userAnswers[index] || '';

    document.getElementById('question-counter').textContent = `Question ${index + 1} of ${examQuestions.length}`;
    document.getElementById('question-text').textContent = item.question;

    const marksEl = document.getElementById('question-marks');
    if (item.correctMark || item.incorrectMark) {
        const parts = [];
        if (item.correctMark) parts.push(`+${item.correctMark}`);
        if (item.incorrectMark) parts.push(`${item.incorrectMark}`);
        marksEl.textContent = `Marks: ${parts.join(' / ')}`;
        marksEl.classList.remove('hidden');
    } else {
        marksEl.classList.add('hidden');
    }

    const clearBtn = document.getElementById('clear-answer-btn');
    clearBtn.classList.toggle('hidden', !selectedOption || isSubmitted);

    const optionsList = document.getElementById('options-list');
    optionsList.innerHTML = '';

    OPTION_KEYS.forEach(key => {
        const optText = item.options[key] || '';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'option-choice';
        btn.disabled = isSubmitted;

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
            <span class="option-value">${escapeHtml(optText || `Option ${key}`)}</span>
        `;
        btn.onclick = () => selectOption(key);
        optionsList.appendChild(btn);
    });

    document.getElementById('prev-btn').disabled = index === 0;
    document.getElementById('next-btn').disabled = index === examQuestions.length - 1;
    document.getElementById('submit-btn').classList.toggle('hidden', isSubmitted);
    document.getElementById('exam-timer-pill').classList.toggle('hidden', isSubmitted);

    updatePaletteStates();
}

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
    pillEl.classList.toggle('timer-warning', remainingSeconds <= 60);
}

function startExamTimer(durationSeconds) {
    stopExamTimer();
    remainingSeconds = Math.max(0, durationSeconds);

    const pillEl = document.getElementById('exam-timer-pill');
    if (pillEl) {
        pillEl.classList.remove('hidden');
    }
    updateTimerDisplay();

    examTimerInterval = setInterval(() => {
        remainingSeconds -= 1;
        updateTimerDisplay();

        if (remainingSeconds <= 0) {
            stopExamTimer();
            submitExam({ timedOut: true });
        }
    }, 1000);
}

function stopExamTimer() {
    if (examTimerInterval) {
        clearInterval(examTimerInterval);
        examTimerInterval = null;
    }
}

function selectOption(optionKey) {
    if (isSubmitted) return;
    userAnswers[currentQuestionIndex] = optionKey;
    saveExamState();
    renderQuestion(currentQuestionIndex);
}

function clearCurrentAnswer() {
    if (isSubmitted) return;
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

async function fetchAndApplyAnswers() {
    if (!sheetColumns || !sheetColumns.ansCol) {
        throw new Error('Answer column not found in sheet.');
    }

    const selectCols = [...new Set([sheetColumns.qIdCol, sheetColumns.questionCol, sheetColumns.ansCol].filter(Boolean))];
    const table = await fetchGvizTable(`select ${selectCols.join(', ')}`);
    if (!table || !table.rows) return;

    let headers = (table.cols || []).map(col => (col.label || '').trim().toLowerCase());
    let dataRows = table.rows;

    if (headers.every(h => h === '') && dataRows.length > 0 && dataRows[0].c) {
        headers = dataRows[0].c.map(cell => (cell && cell.v !== null && cell.v !== undefined ? String(cell.v).trim().toLowerCase() : ''));
        dataRows = dataRows.slice(1);
    }

    const findCol = (matcher, fallback) => {
        const idx = headers.findIndex(matcher);
        return idx !== -1 ? idx : fallback;
    };

    const qIdIdx = sheetColumns.qIdCol ? findCol(h => h === 'qid' || h === 'id', 0) : -1;
    const questionIdx = sheetColumns.questionCol ? findCol(h => h.includes('question') || h === 'q', qIdIdx === -1 ? 0 : 1) : -1;
    const ansIdx = findCol(h => h === 'ans' || h.includes('answer') || h.includes('correct option'), selectCols.length - 1);

    const answerByIdAndQuestion = new Map();
    const answerByQuestion = new Map();

    dataRows.forEach(row => {
        if (!row.c) return;
        const getCell = (idx) => {
            if (idx < 0 || idx >= row.c.length || !row.c[idx]) return '';
            const cell = row.c[idx];
            const val = cell.f !== undefined && cell.f !== null ? cell.f : cell.v;
            return val !== null && val !== undefined ? String(val).trim() : '';
        };

        const qId = getCell(qIdIdx);
        const questionText = getCell(questionIdx);
        const rawAns = getCell(ansIdx);
        if (!questionText || questionText.toLowerCase() === 'question' || qId.toLowerCase() === 'qid') {
            return;
        }

        if (qId) {
            answerByIdAndQuestion.set(`${qId}||${questionText}`, rawAns);
        }
        answerByQuestion.set(questionText, rawAns);
    });

    examQuestions.forEach(q => {
        const rawAns = answerByIdAndQuestion.get(`${q.id}||${q.question}`) ?? answerByQuestion.get(q.question) ?? '';
        const originalAnswerKey = normalizeAnswerKey(rawAns, q.rawOptions);
        q.answer = originalAnswerKey ? (q.originalToDisplay[originalAnswerKey] || '') : '';
    });
}

function renderScoreSummary(summary) {
    document.getElementById('final-score-value').textContent = summary.score;
    document.getElementById('correct-count').textContent = summary.correctCount;
    document.getElementById('incorrect-count').textContent = summary.incorrectCount;
    document.getElementById('unanswered-count').textContent = summary.unansweredCount;
    document.getElementById('exam-workspace').classList.add('hidden');
    document.getElementById('exam-result-card').classList.remove('hidden');
    document.getElementById('view-answers-btn').classList.remove('hidden');
}

async function submitExam({ autoSubmitted = false, timedOut = false } = {}) {
    if (examQuestions.length === 0 || isSubmitted) return;

    stopExamTimer();

    const submitBtn = document.getElementById('submit-btn');
    const originalBtnHtml = submitBtn.innerHTML;
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i><span>Submitting...</span>';

    if (autoSubmitted) {
        updateStatus('connecting', 'Submitting...');
        document.getElementById('exam-loading-view').classList.remove('hidden');
    }

    try {
        await fetchAndApplyAnswers();
        isSubmitted = true;

        let totalScore = 0;
        let correctCount = 0;
        let incorrectCount = 0;
        let unansweredCount = 0;

        examQuestions.forEach((q, idx) => {
            const chosen = userAnswers[idx];
            if (!chosen) {
                unansweredCount += 1;
                return;
            }

            if (q.answer) {
                const pos = parseFloat(q.correctMark);
                const neg = parseFloat(q.incorrectMark);
                if (chosen === q.answer) {
                    correctCount += 1;
                    totalScore += Number.isNaN(pos) ? 1 : pos;
                } else {
                    incorrectCount += 1;
                    totalScore += Number.isNaN(neg) ? 0 : neg;
                }
            }
        });

        lastScoreSummary = {
            score: Number(totalScore.toFixed(2)),
            correctCount,
            incorrectCount,
            unansweredCount
        };
        saveExamState(lastScoreSummary);
        updateStatus('connected', `${examQuestions.length} Questions`);
        renderScoreSummary(lastScoreSummary);

        if (timedOut) {
            showToast("Time's up! Exam auto-submitted.");
        } else if (autoSubmitted) {
            showToast('Page refreshed — exam auto-submitted!');
        } else {
            showToast('Exam submitted!');
        }
    } catch (error) {
        console.error('Failed to fetch answers on submit:', error);
        if (autoSubmitted) {
            showErrorState(`Could not auto-submit exam after refresh (${error.message}).`);
        } else {
            showToast('Could not fetch answers from sheet. Please try submitting again.');
        }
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
    renderQuestion(0);
}

function updateStatus(state, text) {
    const dot = document.getElementById('status-dot');
    const statusText = document.getElementById('status-text');
    statusText.textContent = text;

    dot.className = 'status-dot';
    if (state === 'connected') {
        dot.classList.add('connected');
    } else if (state === 'connecting') {
        dot.classList.add('pulse');
    } else if (state === 'demo') {
        dot.classList.add('demo');
    } else if (state === 'error') {
        dot.classList.add('error');
    }
}

let toastTimeout;
function showToast(message) {
    const box = document.getElementById('messageBox');
    document.getElementById('message').textContent = message;

    box.classList.add('show');
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => {
        box.classList.remove('show');
    }, 3000);
}

function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}
