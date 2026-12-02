"use strict";

const subjects = ["Mathematics", "IIT", "C Programming", "Digital Logic", "Physics"];
const categories = ["Question 1", "Question 2", "Important", "Very Important", "Frequently Asked", "General", "Short Notes"];
const previousDatabaseName = "studynest-browser-notes";
const apiBase = location.protocol === "file:" ? "http://localhost:3000" : "";
const state = {
  notes: [],
  subject: subjects[0],
  category: "All",
  query: "",
  activeId: null,
  editorOpen: false,
  expandedAnswer: false,
  mobileNav: false,
  theme: "dark",
  unlocked: false,
  accessToken: null,
  storageError: ""
};
let toastTimer;

async function apiRequest(url, options = {}) {
  const headers = { ...options.headers };
  if (options.body) headers["Content-Type"] = "application/json";
  if (state.accessToken) headers.Authorization = `Bearer ${state.accessToken}`;

  let response;
  try {
    response = await fetch(`${apiBase}${url}`, { ...options, headers, cache: "no-store" });
  } catch {
    throw new Error("Could not reach the StudyNest server. It must be online to sync notes.");
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("The server returned an unreadable response.");
  }
  if (!response.ok) {
    if (response.status === 401 && state.accessToken) clearClientSession();
    throw new Error(result.error || "The request could not be completed.");
  }
  return result;
}

function getAllNotes() {
  return apiRequest("/api/notes").then(result => result.notes);
}

function saveNote(note) {
  return apiRequest("/api/notes", { method: "POST", body: JSON.stringify({ note }) });
}

function saveNotes(notes) {
  if (!notes.length) return Promise.resolve({ imported: 0 });
  return apiRequest("/api/notes/import", { method: "POST", body: JSON.stringify({ notes }) });
}

function removeNote(id) {
  return apiRequest(`/api/notes/${encodeURIComponent(id)}`, { method: "DELETE" });
}

function createId() {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `note-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function normalizeNote(value, preserveId = false) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!subjects.includes(value.subject) || !categories.includes(value.category)) return null;
  if (typeof value.topic !== "string" || value.topic.length > 300) return null;
  if (typeof value.question !== "string" || !value.question.trim() || value.question.length > 10000) return null;
  if (typeof value.answer !== "string" || !value.answer.trim() || value.answer.length > 200000) return null;
  const id = preserveId && typeof value.id === "string" && value.id.trim() && value.id.length <= 128 ? value.id : createId();
  const updated = typeof value.updated_at === "string" && !Number.isNaN(Date.parse(value.updated_at))
    ? new Date(value.updated_at).toISOString()
    : new Date().toISOString();
  return {
    id,
    subject: value.subject,
    topic: value.topic,
    question: value.question,
    answer: value.answer,
    category: value.category,
    updated_at: updated
  };
}

function readPreviousIndexedDBNotes() {
  if (!("indexedDB" in window)) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(previousDatabaseName);
    let noExistingStore = false;
    request.onupgradeneeded = () => {
      noExistingStore = true;
      request.transaction.abort();
    };
    request.onsuccess = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains("notes")) {
        database.close();
        resolve([]);
        return;
      }
      const transaction = database.transaction("notes", "readonly");
      const notesRequest = transaction.objectStore("notes").getAll();
      let notes = [];
      notesRequest.onsuccess = () => { notes = notesRequest.result; };
      transaction.oncomplete = () => {
        database.close();
        resolve(notes);
      };
      transaction.onerror = () => {
        database.close();
        reject(transaction.error || new Error("Could not read notes from this browser."));
      };
      transaction.onabort = () => {
        database.close();
        reject(transaction.error || new Error("Could not read notes from this browser."));
      };
    };
    request.onerror = () => {
      if (noExistingStore) resolve([]);
      else reject(request.error || new Error("Could not read notes from this browser."));
    };
    request.onblocked = () => reject(new Error("Close older StudyNest tabs before migrating saved notes."));
  });
}

async function importOlderBrowserNotes() {
  try {
    if (localStorage.getItem("studynest-server-migration-complete") === "yes") return 0;
  } catch {
    throw new Error("Could not read the migration status from this browser.");
  }

  let saved;
  try {
    saved = localStorage.getItem("studynest-notes");
  } catch {
    throw new Error("Could not read older browser notes. They were left untouched.");
  }
  let legacyNotes = [];
  if (saved) {
    try {
      legacyNotes = JSON.parse(saved);
    } catch {
      throw new Error("Older saved notes have invalid JSON and were left untouched.");
    }
    if (!Array.isArray(legacyNotes) || legacyNotes.length > 500) {
      throw new Error("Older saved notes have an invalid format and were left untouched.");
    }
  }

  const previousNotes = await readPreviousIndexedDBNotes();
  const normalized = [...previousNotes, ...legacyNotes].map(note => normalizeNote(note, true));
  if (normalized.some(note => !note)) {
    throw new Error("Some older saved notes are invalid. Their browser copy was left untouched.");
  }
  const currentIds = new Set((await getAllNotes()).map(note => note.id));
  const seenIds = new Set();
  const notesToSave = normalized.filter(note => {
    if (currentIds.has(note.id) || seenIds.has(note.id)) return false;
    seenIds.add(note.id);
    return true;
  });
  const result = await saveNotes(notesToSave);
  try {
    localStorage.setItem("studynest-server-migration-complete", "yes");
    if (saved) localStorage.removeItem("studynest-notes");
  } catch {
    throw new Error("Notes synced, but this browser could not save the migration status.");
  }
  return result.imported;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

function renderAnswer(value) {
  const delimiters = /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\$[^$\n]+\$|\\\([\s\S]+?\\\))/g;
  let result = "";
  let cursor = 0;
  for (const match of value.matchAll(delimiters)) {
    const index = match.index;
    result += escapeHtml(value.slice(cursor, index));
    result += `<code class="math-source">${escapeHtml(match[0])}</code>`;
    cursor = index + match[0].length;
  }
  return result + escapeHtml(value.slice(cursor));
}

function getSubjectNotes(subject) {
  return state.notes.filter(note => note.subject === subject);
}

function getVisibleNotes() {
  const query = state.query.trim().toLocaleLowerCase();
  return getSubjectNotes(state.subject)
    .filter(note => {
      const inCategory = state.category === "All"
        || (state.category === "Priority" ? note.category === "Important" || note.category === "Very Important" : note.category === state.category);
      const text = `${note.topic} ${note.question} ${note.answer}`.toLocaleLowerCase();
      return inCategory && (!query || text.includes(query));
    })
    .sort((left, right) => Date.parse(right.updated_at) - Date.parse(left.updated_at));
}

function renderSubjectNavigation() {
  document.querySelector("#subject-nav").innerHTML = subjects.map((subject, index) => {
    const count = getSubjectNotes(subject).length;
    const selected = state.subject === subject && state.category !== "Priority";
    return `<button class="subject-link${selected ? " current" : ""}" data-subject="${escapeHtml(subject)}"><span class="subject-dot dot-${index}"></span><span>${escapeHtml(subject)}</span><small>${count}</small></button>`;
  }).join("");
  document.querySelector("#important-nav").innerHTML = subjects.map((subject, index) => {
    const count = getSubjectNotes(subject).filter(note => note.category === "Important" || note.category === "Very Important").length;
    const selected = state.subject === subject && state.category === "Priority";
    return `<button class="subject-link important-subject-link${selected ? " current" : ""}" data-subject="${escapeHtml(subject)}" data-priority="true"><span class="subject-dot dot-${index}"></span><span>${escapeHtml(subject)}</span><small>${count}</small></button>`;
  }).join("");
}

function renderNoteCard(note) {
  const categoryClass = note.category === "Very Important" ? " very" : note.category === "Important" ? " important" : "";
  const formattedDate = new Date(note.updated_at).toLocaleDateString();
  return `<article class="note-card" data-action="read-note" data-id="${escapeHtml(note.id)}" tabindex="0">
    <div class="note-top"><span class="category-pill${categoryClass}">${escapeHtml(note.category)}</span><button class="more-btn" data-action="edit-note" data-id="${escapeHtml(note.id)}" title="Edit note" aria-label="Edit note">•••</button></div>
    <div class="note-topic">${escapeHtml(note.topic || "General topic")}</div>
    <h3>${escapeHtml(note.question)}</h3>
    <p>${escapeHtml(note.answer)}</p>
    <div class="note-footer"><span><span aria-hidden="true">▣</span> Open note</span><span>${escapeHtml(formattedDate)}</span></div>
  </article>`;
}

function renderNotes() {
  const subjectNotes = getSubjectNotes(state.subject);
  const visibleNotes = getVisibleNotes();
  const priorityCount = state.notes.filter(note => note.category === "Important" || note.category === "Very Important").length;
  document.querySelector("#nav-count").textContent = String(state.notes.length);
  document.querySelector("#total-count").textContent = String(state.notes.length);
  document.querySelector("#subject-count").textContent = String(subjects.length);
  document.querySelector("#priority-count").textContent = String(priorityCount);
  document.querySelector("#current-subject").textContent = state.subject;
  document.querySelector("#subject-heading").textContent = state.subject;
  document.querySelector("#category-filter").value = state.category;
  document.querySelector("#search-input").value = state.query;
  const clearSearch = document.querySelector('[data-action="clear-search"]');
  clearSearch.hidden = !state.query;
  document.querySelector("#notes-meta").textContent = `${visibleNotes.length} ${visibleNotes.length === 1 ? "note" : "notes"} in ${state.subject}`;
  document.querySelector("#notes-grid").innerHTML = visibleNotes.map(renderNoteCard).join("");
  const empty = document.querySelector("#empty-state");
  empty.hidden = visibleNotes.length > 0;
  const isFiltered = Boolean(state.query) || state.category !== "All";
  document.querySelector("#empty-title").textContent = isFiltered ? "No matching notes" : `Your ${state.subject} notebook is ready`;
  document.querySelector("#empty-copy").textContent = isFiltered
    ? "Try another search or change the category filter."
    : "Start by adding a question and its answer. Your revision library grows from here.";
  empty.querySelector('[data-action="new-note"]').hidden = isFiltered;
  if (subjectNotes.length === 0 && !isFiltered) {
    document.querySelector("#empty-copy").textContent = "Start by adding a question and its answer. Your revision library grows from here.";
  }
}

function renderModal() {
  const root = document.querySelector("#modal-root");
  if (state.editorOpen) {
    const editingNote = state.activeId ? state.notes.find(note => note.id === state.activeId) : null;
    const draft = editingNote || { subject: state.subject, topic: "", question: "", answer: "", category: "Important" };
    root.innerHTML = `<div class="modal-backdrop" data-action="close-backdrop">
      <section class="modal editor-modal" role="dialog" aria-modal="true" aria-labelledby="editor-title">
        <div class="modal-head"><div><div class="eyebrow">${editingNote ? "UPDATE YOUR KNOWLEDGE" : "ADD TO YOUR LIBRARY"}</div><h2 id="editor-title">${editingNote ? "Edit note" : "Create a note"}</h2></div><button class="icon-btn" data-action="close-modal" aria-label="Close">×</button></div>
        <form id="note-form"><div class="form-grid">
          <label>Subject<select name="subject">${subjects.map(subject => `<option${subject === draft.subject ? " selected" : ""}>${escapeHtml(subject)}</option>`).join("")}</select></label>
          <label>Category<select name="category">${categories.map(category => `<option${category === draft.category ? " selected" : ""}>${escapeHtml(category)}</option>`).join("")}</select></label>
          <label class="full">Topic / chapter<input name="topic" maxlength="300" value="${escapeHtml(draft.topic)}" placeholder="e.g. Matrices, Boolean algebra, Loops..."></label>
          <label class="full">Question <span class="required">*</span><textarea name="question" rows="3" maxlength="10000" required placeholder="Write the question exactly as you want to revise it...">${escapeHtml(draft.question)}</textarea></label>
          <label class="full">Answer / notes <span class="required">*</span><textarea name="answer" rows="8" maxlength="200000" required placeholder="Paste your answer here. You can include definitions, steps, examples and key points...">${escapeHtml(draft.answer)}</textarea></label>
        </div><div class="modal-actions"><button class="secondary-btn" type="button" data-action="close-modal">Cancel</button><button class="primary-btn" type="submit">Save note</button></div></form>
      </section>
    </div>`;
    return;
  }

  const note = state.activeId ? state.notes.find(item => item.id === state.activeId) : null;
  if (!note) {
    root.innerHTML = "";
    return;
  }
  root.innerHTML = `<div class="modal-backdrop${state.expandedAnswer ? " answer-expanded-backdrop" : ""}" data-action="close-backdrop">
    <section class="modal read-modal${state.expandedAnswer ? " read-modal-expanded" : ""}" role="dialog" aria-modal="true" aria-labelledby="reader-title">
      <div class="modal-head"><div><span class="category-pill">${escapeHtml(note.category)}</span><div class="note-topic read-topic">${escapeHtml(note.subject)} / ${escapeHtml(note.topic || "General")}</div><h2 id="reader-title">${escapeHtml(note.question)}</h2></div>
        <div class="read-controls"><button class="icon-btn" data-action="expand-answer" title="${state.expandedAnswer ? "Exit full screen" : "Show answer full screen"}" aria-label="${state.expandedAnswer ? "Exit full screen" : "Show answer full screen"}">${state.expandedAnswer ? "↙" : "↗"}</button><button class="icon-btn" data-action="close-modal" aria-label="Close answer">×</button></div>
      </div>
      <div class="answer-content">${renderAnswer(note.answer)}</div>
      <div class="modal-actions"><button class="danger-btn" data-action="delete-note" data-id="${escapeHtml(note.id)}">Delete</button><div class="action-spacer"></div><button class="secondary-btn" data-action="close-modal">Close</button><button class="primary-btn" data-action="edit-note" data-id="${escapeHtml(note.id)}">Edit note</button></div>
    </section>
  </div>`;
}

function render() {
  document.querySelector("#app").classList.toggle("light", state.theme === "light");
  document.querySelector("#app").classList.toggle("dark", state.theme !== "light");
  document.querySelector("#app").inert = !state.unlocked;
  document.querySelector("#theme-icon").textContent = state.theme === "dark" ? "☼" : "☾";
  document.querySelector("#sidebar").classList.toggle("show", state.mobileNav);
  document.querySelector(".scrim").hidden = !state.mobileNav;
  document.querySelector("#storage-title").textContent = state.storageError ? "Shared vault offline" : "Shared notes";
  document.querySelector("#storage-status").textContent = state.storageError ? "Check the server connection" : "Synced across devices";
  renderSubjectNavigation();
  renderNotes();
  renderModal();
  renderAccess();
}

function renderAccess() {
  const root = document.querySelector("#access-root");
  const app = document.querySelector("#app");
  app.inert = !state.unlocked;
  if (state.unlocked) {
    root.innerHTML = "";
    return;
  }
  root.innerHTML = `<div class="access-backdrop">
    <section class="access-card" role="dialog" aria-modal="true" aria-labelledby="access-title">
      <div class="brand-icon access-mark" aria-hidden="true">✦</div>
      <div class="eyebrow">YOUR SHARED STUDY SPACE</div>
      <h1 id="access-title">Enter your code</h1>
      <p>Enter your shared code to open the same notes on every device using this StudyNest server.</p>
      <form id="access-form">
        <label for="access-code">Access code</label>
        <input id="access-code" name="code" type="password" minlength="4" maxlength="64" autocomplete="off" required>
        <p class="access-error" id="access-error" role="alert" hidden></p>
            <button class="primary-btn" type="submit">Open my notes</button>
      </form>
      <p class="access-warning">The server must be running and reachable. Short codes are easy to guess; use HTTPS and a long code for public access.</p>
    </section>
  </div>`;
  const input = document.querySelector("#access-code");
  input.focus();
}

async function unlockWithCode(event) {
  event.preventDefault();
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  const input = form.elements.namedItem("code");
  if (!(input instanceof HTMLInputElement)) return;
  const submit = form.querySelector('[type="submit"]');
  const error = document.querySelector("#access-error");
  submit.disabled = true;
  submit.textContent = "Connecting...";
  try {
    const response = await fetch(`${apiBase}/api/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: input.value }),
      cache: "no-store"
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not unlock the shared notes.");

    state.accessToken = result.token;
    state.notes = await getAllNotes();
    state.unlocked = true;
    state.storageError = "";
    let imported = 0;
    try {
      imported = await importOlderBrowserNotes();
    } catch (migrationError) {
      showToast(migrationError instanceof Error ? migrationError.message : "Could not migrate older browser notes.");
    }
    state.notes = await getAllNotes();
    try {
      sessionStorage.setItem("studynest-session-token", state.accessToken);
    } catch {
      showToast("This tab is unlocked, but the browser could not remember the session.");
    }
    render();
    showToast(imported ? `${imported} older ${imported === 1 ? "note was" : "notes were"} added to the shared vault.` : "Shared notes opened.");
  } catch (unlockError) {
    state.accessToken = null;
    state.unlocked = false;
    error.textContent = unlockError instanceof Error ? unlockError.message : "Could not connect to StudyNest.";
    error.hidden = false;
    input.select();
  } finally {
    if (submit.isConnected) {
      submit.disabled = false;
      submit.textContent = "Open my notes";
    }
  }
}

function clearClientSession() {
  state.accessToken = null;
  state.unlocked = false;
  state.activeId = null;
  state.editorOpen = false;
  state.expandedAnswer = false;
  try {
    sessionStorage.removeItem("studynest-session-token");
  } catch {
    state.storageError = "Could not clear the local session.";
  }
  renderAccess();
}

async function refreshSharedNotes() {
  if (!state.unlocked) return;
  try {
    const notes = await getAllNotes();
    if (JSON.stringify(notes) !== JSON.stringify(state.notes)) {
      state.notes = notes;
      render();
    }
  } catch (error) {
    if (state.unlocked) showToast(error instanceof Error ? error.message : "Could not refresh shared notes.");
  }
}

function showToast(message) {
  const root = document.querySelector("#toast-root");
  root.innerHTML = `<div class="toast" role="status">${escapeHtml(message)}<button data-action="dismiss-toast" aria-label="Dismiss">×</button></div>`;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { root.innerHTML = ""; }, 4200);
}

function setTheme(theme) {
  state.theme = theme;
  try {
    localStorage.setItem("studynest-theme", theme);
  } catch {
    showToast("Theme changed, but this browser could not save the preference.");
  }
  render();
}

function openEditor(note = null) {
  state.activeId = note ? note.id : null;
  state.editorOpen = true;
  state.expandedAnswer = false;
  renderModal();
  const firstField = document.querySelector("#note-form [name='subject']");
  if (firstField) firstField.focus();
}

async function handleSave(event) {
  event.preventDefault();
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  const formData = new FormData(form);
  const normalized = normalizeNote({
    id: state.activeId || createId(),
    subject: formData.get("subject"),
    topic: formData.get("topic"),
    question: formData.get("question"),
    answer: formData.get("answer"),
    category: formData.get("category"),
    updated_at: new Date().toISOString()
  }, true);
  if (!normalized) {
    showToast("Check the note fields and try again. Both question and answer are required.");
    return;
  }
  const submit = form.querySelector('[type="submit"]');
  submit.disabled = true;
  submit.textContent = "Saving...";
  try {
    await saveNote(normalized);
    state.notes = await getAllNotes();
    state.subject = normalized.subject;
    state.category = "All";
    state.query = "";
    state.activeId = null;
    state.editorOpen = false;
    render();
    showToast("Note saved in this browser.");
  } catch (error) {
    submit.disabled = false;
    submit.textContent = "Save note";
    showToast(error instanceof Error ? error.message : "Could not save this note.");
  }
}

async function handleDelete(id) {
  if (!window.confirm("Delete this note permanently from the shared vault?")) return;
  try {
    await removeNote(id);
    state.notes = await getAllNotes();
    state.activeId = null;
    state.expandedAnswer = false;
    render();
    showToast("Note deleted.");
  } catch (error) {
    showToast(error instanceof Error ? error.message : "Could not delete this note.");
  }
}

function exportNotes() {
  const file = new Blob([JSON.stringify(state.notes, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = `studynest-backup-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast("Notes backup downloaded.");
}

async function importNotesFile(event) {
  const input = event.target;
  if (!(input instanceof HTMLInputElement)) return;
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    if (file.size > 50 * 1024 * 1024) throw new Error("The backup file is too large to import.");
    const parsed = JSON.parse(await file.text());
    if (!Array.isArray(parsed) || parsed.length > 500) throw new Error("Choose a valid StudyNest backup with no more than 500 notes.");
    const normalized = parsed.map(note => normalizeNote(note, true));
    if (normalized.some(note => !note)) throw new Error("The backup contains invalid notes. Nothing was imported.");
    const existingIds = new Set(state.notes.map(note => note.id));
    const seenIds = new Set();
    const toImport = normalized.filter(note => {
      if (existingIds.has(note.id) || seenIds.has(note.id)) return false;
      seenIds.add(note.id);
      return true;
    });
    await saveNotes(toImport);
    state.notes = await getAllNotes();
    render();
    showToast(`${toImport.length} ${toImport.length === 1 ? "note" : "notes"} imported.`);
  } catch (error) {
    showToast(error instanceof Error ? error.message : "Could not import this backup.");
  } finally {
    input.value = "";
  }
}

document.addEventListener("click", async event => {
  if (!(event.target instanceof Element)) return;
  const actionElement = event.target.closest("[data-action]");
  if (actionElement) {
    const { action, id } = actionElement.dataset;
    switch (action) {
      case "new-note":
        openEditor();
        return;
      case "edit-note": {
        const note = state.notes.find(item => item.id === id);
        if (note) openEditor(note);
        return;
      }
      case "read-note":
        state.activeId = id;
        state.expandedAnswer = false;
        renderModal();
        return;
      case "delete-note":
        await handleDelete(id);
        return;
      case "close-modal":
        if (state.editorOpen) state.editorOpen = false;
        else state.activeId = null;
        state.expandedAnswer = false;
        renderModal();
        return;
      case "close-backdrop":
        if (event.target === actionElement) {
          state.editorOpen = false;
          state.activeId = null;
          state.expandedAnswer = false;
          renderModal();
        }
        return;
      case "expand-answer":
        state.expandedAnswer = !state.expandedAnswer;
        renderModal();
        return;
      case "toggle-theme":
        setTheme(state.theme === "dark" ? "light" : "dark");
        return;
      case "open-menu":
        state.mobileNav = true;
        render();
        return;
      case "close-menu":
        state.mobileNav = false;
        render();
        return;
      case "clear-search":
        state.query = "";
        document.querySelector("#search-input").value = "";
        renderNotes();
        return;
      case "dismiss-toast":
        document.querySelector("#toast-root").innerHTML = "";
        window.clearTimeout(toastTimer);
        return;
      case "export-notes":
        exportNotes();
        return;
      case "choose-import":
        document.querySelector("#backup-file").click();
        return;
      case "lock-notes":
        try {
          await apiRequest("/api/lock", { method: "POST" });
        } catch (error) {
          showToast(error instanceof Error ? error.message : "Could not end the session.");
        }
        clearClientSession();
        return;
    }
  }

  const subjectButton = event.target.closest("[data-subject]");
  if (subjectButton) {
    state.subject = subjectButton.dataset.subject;
    state.category = subjectButton.dataset.priority === "true" ? "Priority" : "All";
    state.mobileNav = false;
    render();
  }
});

document.addEventListener("input", event => {
  if (event.target && event.target.id === "search-input") {
    state.query = event.target.value;
    renderNotes();
  }
});

document.addEventListener("change", event => {
  if (event.target && event.target.id === "category-filter") {
    state.category = event.target.value;
    renderNotes();
  }
});

document.addEventListener("submit", event => {
  if (event.target && event.target.id === "note-form") void handleSave(event);
  if (event.target && event.target.id === "access-form") void unlockWithCode(event);
});

document.addEventListener("change", event => {
  if (event.target && event.target.id === "backup-file") void importNotesFile(event);
});

document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    if (state.editorOpen || state.activeId) {
      state.editorOpen = false;
      state.activeId = null;
      state.expandedAnswer = false;
      renderModal();
    } else if (state.mobileNav) {
      state.mobileNav = false;
      render();
    }
  }
  if ((event.key === "Enter" || event.key === " ") && event.target instanceof HTMLElement && event.target.matches(".note-card")) {
    event.preventDefault();
    state.activeId = event.target.dataset.id;
    renderModal();
  }
});

async function start() {
  try {
    state.accessToken = sessionStorage.getItem("studynest-session-token");
  } catch {
    state.accessToken = null;
  }

  try {
    const savedTheme = localStorage.getItem("studynest-theme");
    if (savedTheme === "light" || savedTheme === "dark") state.theme = savedTheme;
  } catch {
    showToast("Theme preference could not be loaded.");
  }

  if (state.accessToken) {
    try {
      state.notes = await getAllNotes();
      state.unlocked = true;
      const imported = await importOlderBrowserNotes();
      if (imported) showToast(`${imported} older ${imported === 1 ? "note was" : "notes were"} added to the shared vault.`);
      state.notes = await getAllNotes();
    } catch (error) {
      clearClientSession();
      state.storageError = error instanceof Error ? error.message : "Could not reach the shared vault.";
    }
  }
  render();
  if (state.storageError) showToast(state.storageError);
}

window.addEventListener("focus", () => { void refreshSharedNotes(); });
window.setInterval(() => { void refreshSharedNotes(); }, 30000);

void start();
