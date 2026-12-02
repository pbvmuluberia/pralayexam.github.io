// Requires common.js (APPS_SCRIPT_URL, fetchJson, initTheme, setTheme, updateStatus, showToast, escapeHtml)

const SAMPLE_ROWS = [
    // Placeholder refs only: real sheet IDs must never appear in client code.
    { subject: 'Physics', chapter: 'One', setNo: '1', setId: 'sample-physics-one-1' },
    { subject: 'Physics', chapter: 'Two', setNo: '1', setId: 'sample-physics-two-1' },
    { subject: 'Physics', chapter: 'Two', setNo: '2', setId: 'sample-physics-two-2' },
    { subject: 'Chemistry', chapter: 'One', setNo: '1', setId: 'sample-chemistry-one-1' }
];

// Maps keep sheet order (plain objects re-order numeric-looking keys) and are safe for odd names.
// structuredData: Map<subjectKey, { name, chapters: Map<chapterKey, { name, sets: [{ setNo, link }] }> }>
// Keys are lower-cased/trimmed so "Physics" and "physics " land in the same folder.
let structuredData = new Map();
let currentView = 'subjects';
let activeSubject = null; // subject key
let dataLoaded = false;

const normalizeName = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const keyOf = (value) => normalizeName(value).toLowerCase();
const formatSetLabel = (setNo) => (/^\d+$/.test(setNo) ? `Set ${setNo}` : setNo);

window.addEventListener('DOMContentLoaded', () => {
    initTheme();
    fetchSheetData();
});

// Back/forward (e.g. returning from exam.html) restores the folder you were in.
window.addEventListener('hashchange', () => {
    if (dataLoaded) syncFromHash();
});

function getHashSubject() {
    const match = location.hash.match(/^#subject=(.+)$/);
    if (!match) return null;
    try {
        return decodeURIComponent(match[1]);
    } catch (error) {
        return null;
    }
}

function syncFromHash() {
    const key = getHashSubject();
    if (key && structuredData.has(key)) {
        renderChapters(key);
    } else {
        renderSubjects();
    }
}

async function fetchSheetData() {
    dataLoaded = false;
    updateStatus('connecting', 'Syncing...');

    document.getElementById('loading-view').classList.remove('hidden');
    document.getElementById('subjects-view').classList.add('hidden');
    document.getElementById('chapters-view').classList.add('hidden');
    document.getElementById('fallback-banner').classList.add('hidden');

    try {
        const data = await fetchJson(`${APPS_SCRIPT_URL}?action=getDirectory`, {}, 20000);
        if (data.status !== 'ok') {
            throw new Error(data.message || 'Apps Script error');
        }

        const parsedRows = data.rows || [];
        if (parsedRows.length === 0) {
            throw new Error('No rows found in the Google Sheet.');
        }

        buildHierarchy(parsedRows);
        updateStatus('connected', 'Live Sheet');
    } catch (error) {
        console.warn('Apps Script fetch failed, loading sample folders:', error);
        buildHierarchy(SAMPLE_ROWS);
        updateStatus('demo', 'Sample Mode');

        const reasonEl = document.getElementById('fallback-reason');
        reasonEl.innerHTML = `Could not reach Apps Script (${escapeHtml(error.message)}).`;
        document.getElementById('fallback-banner').classList.remove('hidden');
    } finally {
        document.getElementById('loading-view').classList.add('hidden');
        dataLoaded = true;
        syncFromHash();
    }
}

function buildHierarchy(rows) {
    structuredData = new Map();

    rows.forEach((row) => {
        const subject = normalizeName(row.subject);
        if (!subject) return;
        const chapter = normalizeName(row.chapter) || 'General Chapter';
        const setNo = normalizeName(row.setNo) || '1';
        const link = String(row.setId ?? '').trim(); // opaque set reference from the server

        const subjectKey = keyOf(subject);
        const chapterKey = keyOf(chapter);

        if (!structuredData.has(subjectKey)) {
            structuredData.set(subjectKey, { name: subject, chapters: new Map() });
        }
        const subjectEntry = structuredData.get(subjectKey);

        if (!subjectEntry.chapters.has(chapterKey)) {
            subjectEntry.chapters.set(chapterKey, { name: chapter, sets: [] });
        }
        const sets = subjectEntry.chapters.get(chapterKey).sets;

        const existing = sets.find((item) => keyOf(item.setNo) === keyOf(setNo));
        if (!existing) {
            sets.push({ setNo, link });
        } else if (!existing.link && link) {
            existing.link = link; // fill a missing link from a later duplicate row
        } else if (link && existing.link !== link) {
            console.warn(`Duplicate set "${setNo}" in ${subject} / ${chapter} with a different link was ignored.`);
        }
    });
}

function renderCurrentView() {
    if (currentView === 'chapters' && activeSubject) {
        renderChapters(activeSubject);
    } else {
        renderSubjects();
    }
}

function renderSubjects() {
    currentView = 'subjects';
    activeSubject = null;

    document.getElementById('subjects-view').classList.remove('hidden');
    document.getElementById('chapters-view').classList.add('hidden');

    document.getElementById('nav-tab-subjects').classList.add('active-tab');
    document.getElementById('nav-tab-chapters').classList.add('hidden');
    document.getElementById('mobile-nav-title').textContent = 'Subject Folders';

    const grid = document.getElementById('subjects-grid');
    const emptyState = document.getElementById('subjects-empty');
    grid.innerHTML = '';

    const allSubjects = [...structuredData.entries()];

    document.getElementById('subject-count').textContent = allSubjects.length;

    if (allSubjects.length === 0) {
        emptyState.classList.remove('hidden');
        return;
    }
    emptyState.classList.add('hidden');

    allSubjects.forEach(([subjectKey, subjectEntry], idx) => {
        const chapterCount = subjectEntry.chapters.size;
        const totalSets = [...subjectEntry.chapters.values()].reduce((acc, chapter) => acc + chapter.sets.length, 0);

        const card = document.createElement('div');
        card.className = 'folder-card';
        card.style.animationDelay = `${idx * 0.05}s`;
        // Keyboard accessible: focusable, announced as a button, Enter/Space open it.
        card.tabIndex = 0;
        card.setAttribute('role', 'button');
        card.setAttribute('aria-label', `Open ${subjectEntry.name} folder, ${chapterCount} ${chapterCount === 1 ? 'chapter' : 'chapters'}`);
        card.onclick = () => openSubjectFolder(subjectKey);
        card.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                openSubjectFolder(subjectKey);
            }
        });

        card.innerHTML = `
            <span class="role-badge">${chapterCount} ${chapterCount === 1 ? 'Chapter' : 'Chapters'}</span>
            <div class="folder-icon-wrap">
                <i class="fa-solid fa-folder"></i>
            </div>
            <h3>${escapeHtml(subjectEntry.name)}</h3>
            <span class="folder-meta">${totalSets} Available ${totalSets === 1 ? 'Set' : 'Sets'} &rarr;</span>
        `;

        grid.appendChild(card);
    });
}

function openSubjectFolder(subjectKey) {
    // Changing the hash fires "hashchange", which renders the chapters view
    // and makes the browser Back button return to the subject list.
    location.hash = `subject=${encodeURIComponent(subjectKey)}`;
}

function renderChapters(subjectKey) {
    const subjectEntry = structuredData.get(subjectKey);
    if (!subjectEntry) {
        renderSubjects();
        return;
    }

    currentView = 'chapters';
    activeSubject = subjectKey;

    document.getElementById('subjects-view').classList.add('hidden');
    document.getElementById('chapters-view').classList.remove('hidden');

    document.getElementById('active-subject-title').textContent = subjectEntry.name;

    document.getElementById('nav-tab-subjects').classList.remove('active-tab');
    const chapTab = document.getElementById('nav-tab-chapters');
    chapTab.textContent = subjectEntry.name;
    chapTab.classList.remove('hidden');
    chapTab.classList.add('active-tab');
    document.getElementById('mobile-nav-title').textContent = subjectEntry.name;

    const listContainer = document.getElementById('chapters-list');
    const emptyState = document.getElementById('chapters-empty');
    listContainer.innerHTML = '';

    const allChapters = [...subjectEntry.chapters.entries()];

    document.getElementById('chapter-count').textContent = allChapters.length;

    if (allChapters.length === 0) {
        emptyState.classList.remove('hidden');
        return;
    }
    emptyState.classList.add('hidden');

    allChapters.forEach(([chapterKey, chapterEntry], idx) => {
        const sets = chapterEntry.sets;
        const rowId = `chapter-row-${idx}`;

        const optionsHtml = sets.map((item, sIdx) =>
            `<option value="${sIdx}">${escapeHtml(formatSetLabel(item.setNo))}</option>`
        ).join('');

        const firstExamUrl = sets[0]
            ? buildExamUrl(subjectEntry.name, chapterEntry.name, sets[0].setNo, sets[0].link)
            : '';

        const row = document.createElement('div');
        row.className = 'chapter-card';
        row.style.animationDelay = `${idx * 0.05}s`;

        row.innerHTML = `
            <div class="chapter-info">
                <div class="chapter-number">${idx + 1}</div>
                <div class="chapter-title-wrap">
                    <h4>${escapeHtml(chapterEntry.name)}</h4>
                    <p>${sets.length} available ${sets.length === 1 ? 'set' : 'sets'}</p>
                </div>
            </div>

            <div class="chapter-controls">
                <label class="set-label" for="select-${rowId}">Set No:</label>
                <select id="select-${rowId}">
                    ${optionsHtml}
                </select>

                <a id="btn-${rowId}"
                   href="${firstExamUrl ? escapeHtml(firstExamUrl) : '#'}"
                   class="action-btn ${firstExamUrl ? '' : 'hidden'}">
                    <i class="fa-solid fa-play"></i>
                    <span>Start Exam</span>
                </a>
            </div>
        `;

        // Listener instead of an inline onchange="..." string, so names containing
        // quotes/HTML can't break the markup or inject script.
        const select = row.querySelector('select');
        select.addEventListener('change', () => {
            handleSetChange(subjectKey, chapterKey, select.value, `btn-${rowId}`);
        });

        listContainer.appendChild(row);
    });
}

function buildExamUrl(subject, chapter, setNo, setRef) {
    const ref = String(setRef ?? '').trim();
    if (!ref || ref === '#') return '';
    const params = new URLSearchParams({
        ref, // opaque reference; the real Google Sheet ID never reaches the browser
        subject,
        chapter,
        set: formatSetLabel(setNo)
    });
    return `exam.html?${params.toString()}`;
}

function handleSetChange(subjectKey, chapterKey, setIndex, btnId) {
    const subjectEntry = structuredData.get(subjectKey);
    const chapterEntry = subjectEntry && subjectEntry.chapters.get(chapterKey);
    const selectedItem = chapterEntry && chapterEntry.sets[Number(setIndex)];
    if (!selectedItem) return;

    const examUrl = buildExamUrl(subjectEntry.name, chapterEntry.name, selectedItem.setNo, selectedItem.link);

    const actionBtn = document.getElementById(btnId);
    if (actionBtn) {
        if (examUrl) {
            actionBtn.href = examUrl;
            actionBtn.classList.remove('hidden');
        } else {
            actionBtn.href = '#';
            actionBtn.classList.add('hidden');
        }
    }

    showToast(`Selected ${formatSetLabel(selectedItem.setNo)} for Chapter "${chapterEntry.name}"`);
}

function navigateToSubjects() {
    if (location.hash) {
        location.hash = ''; // fires "hashchange" -> renderSubjects()
    } else {
        renderSubjects();
    }
}
