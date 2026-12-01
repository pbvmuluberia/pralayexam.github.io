        const SHEET_ID = '1hXchhsi9Imzb5p-171e4veAXdneLSUD39ovCCC0GPRA';
        const GVIZ_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:json`;

        const SAMPLE_ROWS = [
            { subject: 'Physics', chapter: 'One', setNo: '1', link: '1pRqGHDjY5P3VG_1ccAig7iS827u4dHl0FuqKneEPCG0' },
            { subject: 'Physics', chapter: 'Two', setNo: '1', link: '1JvWixO8XA-2EWQPO88xKPEiubr2LrwqHqnV83WUJbKs' },
            { subject: 'Physics', chapter: 'Two', setNo: '2', link: '1q4siYDZn7Tkk8R0Wes4ZG369w2iNaJ4bJr0g-k3tFT0' },
            { subject: 'Chemistry', chapter: 'One', setNo: '1', link: '10gEFvO9Jc6-bjchVo19iEDAkfFQEg5_-MQKHBjYJGaU' }
        ];

        let structuredData = {}; // { "Subject": { "Chapter": [ { setNo: "Set 1", link: "..." } ] } }
        let currentView = 'subjects';
        let activeSubject = null;

        window.addEventListener('DOMContentLoaded', () => {
            const savedTheme = localStorage.getItem('preferred-theme') || 'system';
            const radio = document.getElementById(savedTheme);
            if (radio) radio.checked = true;
            applyThemeAttribute(savedTheme);

            fetchSheetData();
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

        async function fetchSheetData() {
            updateStatus('connecting', 'Syncing...');

            document.getElementById('loading-view').classList.remove('hidden');
            document.getElementById('subjects-view').classList.add('hidden');
            document.getElementById('chapters-view').classList.add('hidden');
            document.getElementById('fallback-banner').classList.add('hidden');

            try {
                const response = await fetch(GVIZ_URL);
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

                const parsedRows = parseGvizTable(data.table);
                if (parsedRows.length === 0) {
                    throw new Error('No rows found in the Google Sheet.');
                }

                buildHierarchy(parsedRows);
                updateStatus('connected', 'Live Sheet');
                renderCurrentView();

            } catch (error) {
                console.warn('Google Sheet fetch failed, loading sample folders:', error);
                buildHierarchy(SAMPLE_ROWS);
                updateStatus('demo', 'Sample Mode');

                const reasonEl = document.getElementById('fallback-reason');
                reasonEl.innerHTML = `Could not read live sheet (${escapeHtml(error.message)}). Ensure sharing is set to <strong>"Anyone with the link can view"</strong>.`;
                document.getElementById('fallback-banner').classList.remove('hidden');

                renderCurrentView();
            } finally {
                document.getElementById('loading-view').classList.add('hidden');
            }
        }

        function parseGvizTable(table) {
            if (!table || !table.rows) return [];

            let headers = table.cols.map(col => (col.label || '').trim().toLowerCase());
            let dataRows = table.rows;

            if (headers.every(h => h === '') && dataRows.length > 0) {
                headers = dataRows[0].c.map(cell => (cell && cell.v ? String(cell.v).trim().toLowerCase() : ''));
                dataRows = dataRows.slice(1);
            }

            let subIdx = headers.findIndex(h => h.includes('subject'));
            let chapIdx = headers.findIndex(h => h.includes('chapter') || h.includes('topic') || h.includes('unit'));
            let setIdx = headers.findIndex(h => h.includes('set') || h.includes('no'));
            let linkIdx = headers.findIndex(h =>
                h.includes('sheet') || h.includes('id') || h.includes('link') || h.includes('url') || h.includes('drive') || h.includes('file')
            );

            if (subIdx === -1) subIdx = 0;
            if (chapIdx === -1) chapIdx = 1;
            if (setIdx === -1) setIdx = 2;

            const results = [];

            dataRows.forEach(row => {
                if (!row.c) return;

                const getCellValue = (idx) => {
                    if (idx < 0 || idx >= row.c.length || !row.c[idx]) return '';
                    const val = row.c[idx].f !== undefined && row.c[idx].f !== null ? row.c[idx].f : row.c[idx].v;
                    return val !== null && val !== undefined ? String(val).trim() : '';
                };

                const subject = getCellValue(subIdx);
                const chapter = getCellValue(chapIdx) || 'General Chapter';
                const setNo = getCellValue(setIdx) || 'Set 1';
                const link = linkIdx !== -1 ? getCellValue(linkIdx) : '';

                if (subject && subject.toLowerCase() !== 'subject') {
                    results.push({ subject, chapter, setNo, link });
                }
            });

            return results;
        }

        function buildHierarchy(rows) {
            structuredData = {};

            rows.forEach(({ subject, chapter, setNo, link }) => {
                if (!structuredData[subject]) {
                    structuredData[subject] = {};
                }
                if (!structuredData[subject][chapter]) {
                    structuredData[subject][chapter] = [];
                }

                const exists = structuredData[subject][chapter].some(item => item.setNo === setNo);
                if (!exists) {
                    structuredData[subject][chapter].push({ setNo, link });
                }
            });
        }

        function renderCurrentView() {
            if (currentView === 'subjects') {
                renderSubjects();
            } else if (currentView === 'chapters' && activeSubject) {
                renderChapters(activeSubject);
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

            const allSubjects = Object.keys(structuredData);

            document.getElementById('subject-count').textContent = allSubjects.length;

            if (allSubjects.length === 0) {
                emptyState.classList.remove('hidden');
                return;
            } else {
                emptyState.classList.add('hidden');
            }

            allSubjects.forEach((subject, idx) => {
                const chaptersObj = structuredData[subject];
                const chapterCount = Object.keys(chaptersObj).length;
                const totalSets = Object.values(chaptersObj).reduce((acc, sets) => acc + sets.length, 0);

                const card = document.createElement('div');
                card.className = 'folder-card';
                card.style.animationDelay = `${idx * 0.05}s`;
                card.onclick = () => openSubjectFolder(subject);

                card.innerHTML = `
                    <span class="role-badge">${chapterCount} ${chapterCount === 1 ? 'Chapter' : 'Chapters'}</span>
                    <div class="folder-icon-wrap">
                        <i class="fa-solid fa-folder"></i>
                    </div>
                    <h3>${escapeHtml(subject)}</h3>
                    <span class="folder-meta">${totalSets} Available ${totalSets === 1 ? 'Set' : 'Sets'} &rarr;</span>
                `;

                grid.appendChild(card);
            });
        }

        function openSubjectFolder(subject) {
            activeSubject = subject;
            renderChapters(subject);
        }

        function renderChapters(subject) {
            currentView = 'chapters';

            document.getElementById('subjects-view').classList.add('hidden');
            document.getElementById('chapters-view').classList.remove('hidden');

            document.getElementById('active-subject-title').textContent = subject;

            document.getElementById('nav-tab-subjects').classList.remove('active-tab');
            const chapTab = document.getElementById('nav-tab-chapters');
            chapTab.textContent = subject;
            chapTab.classList.remove('hidden');
            chapTab.classList.add('active-tab');
            document.getElementById('mobile-nav-title').textContent = subject;

            const listContainer = document.getElementById('chapters-list');
            const emptyState = document.getElementById('chapters-empty');
            listContainer.innerHTML = '';

            const chaptersObj = structuredData[subject] || {};
            const allChapters = Object.keys(chaptersObj);

            document.getElementById('chapter-count').textContent = allChapters.length;

            if (allChapters.length === 0) {
                emptyState.classList.remove('hidden');
                return;
            } else {
                emptyState.classList.add('hidden');
            }

            allChapters.forEach((chapter, idx) => {
                const sets = chaptersObj[chapter];
                const rowId = `chapter-row-${idx}`;

                const optionsHtml = sets.map((item, sIdx) => {
                    const displayLabel = /^\d+$/.test(item.setNo) ? `Set ${item.setNo}` : item.setNo;
                    return `<option value="${sIdx}">${escapeHtml(displayLabel)}</option>`;
                }).join('');

                const firstExamUrl = sets[0] ? buildExamUrl(subject, chapter, sets[0].setNo, sets[0].link) : '';

                const row = document.createElement('div');
                row.className = 'chapter-card';
                row.style.animationDelay = `${idx * 0.05}s`;

                row.innerHTML = `
                    <div class="chapter-info">
                        <div class="chapter-number">${idx + 1}</div>
                        <div class="chapter-title-wrap">
                            <h4>${escapeHtml(chapter)}</h4>
                            <p>${sets.length} available ${sets.length === 1 ? 'set' : 'sets'}</p>
                        </div>
                    </div>

                    <div class="chapter-controls">
                        <label class="set-label" for="select-${rowId}">Set No:</label>
                        <select id="select-${rowId}"
                            onchange="handleSetChange('${escapeQuotes(subject)}', '${escapeQuotes(chapter)}', this.value, 'btn-${rowId}')">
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

                listContainer.appendChild(row);
            });
        }

        function extractSheetId(rawValue) {
            if (!rawValue) return '';
            const trimmed = String(rawValue).trim();
            if (!trimmed || trimmed === '#') return '';
            const urlMatch = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
            return urlMatch ? urlMatch[1] : trimmed;
        }

        function buildExamUrl(subject, chapter, setNo, rawLink) {
            const sheetId = extractSheetId(rawLink);
            if (!sheetId) return '';
            const displaySet = /^\d+$/.test(setNo) ? `Set ${setNo}` : setNo;
            const params = new URLSearchParams({
                sheetId,
                subject,
                chapter,
                set: displaySet
            });
            return `exam.html?${params.toString()}`;
        }

        function handleSetChange(subject, chapter, setIndex, btnId) {
            const sets = structuredData[subject]?.[chapter];
            if (!sets || !sets[setIndex]) return;

            const selectedItem = sets[setIndex];
            const displayLabel = /^\d+$/.test(selectedItem.setNo) ? `Set ${selectedItem.setNo}` : selectedItem.setNo;
            const examUrl = buildExamUrl(subject, chapter, selectedItem.setNo, selectedItem.link);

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

            showToast(`Selected ${displayLabel} for Chapter "${chapter}"`);
        }

        function navigateToSubjects() {
            renderSubjects();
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

        function escapeQuotes(str) {
            return String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        }