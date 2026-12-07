import { useRef, useState } from "react";
import { localeOf, useLang, useT } from "../../i18n";
import { readLocal, writeLocal } from "../local";
import { CommunityIcon } from "./icons";

interface Note { id: string; title: string; body: string; changed: number; pinned: boolean }
const KEY = "quiera.notes";

function valid(notes: Note[]): boolean {
  return Array.isArray(notes) && notes.every((note) => note && typeof note.id === "string" && typeof note.title === "string"
    && typeof note.body === "string" && Number.isFinite(note.changed) && typeof note.pinned === "boolean");
}

export function Notes() {
  const t = useT().community;
  const locale = localeOf(useLang());
  const [notes, setNotes] = useState(() => readLocal<Note[]>(KEY, [], valid));
  const latest = useRef(notes);
  const [id, setId] = useState(notes[0]?.id);
  const [query, setQuery] = useState("");
  const [undo, setUndo] = useState<Note>();
  const [failed, setFailed] = useState(false);
  const note = notes.find((item) => item.id === id);
  const search = query.trim().toLocaleLowerCase(locale);
  const shown = notes.filter((item) => `${item.title}\n${item.body}`.toLocaleLowerCase(locale).includes(search))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.changed - a.changed);
  const date = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const save = (next: Note[]) => { latest.current = next; setNotes(next); setFailed(!writeLocal(KEY, next)); };
  const edit = (patch: Partial<Pick<Note, "title" | "body" | "pinned">>) => {
    save(latest.current.map((item) => item.id === id ? { ...item, ...patch, changed: Date.now() } : item));
  };
  const add = () => {
    const item = { id: crypto.randomUUID(), title: "", body: "", changed: Date.now(), pinned: false };
    save([item, ...notes]);
    setId(item.id);
    setQuery("");
  };
  const remove = () => {
    if (!note) return;
    const next = notes.filter((item) => item.id !== note.id);
    setUndo(note);
    save(next);
    setId(next[0]?.id);
  };
  return <section className="community notes-panel">
    <header className="community-head"><h2>{t.notes}</h2><button className="community-button" type="button" onClick={add} disabled={notes.length >= 50}>
      <CommunityIcon name="plus" size={14} />{t.newNote}
    </button></header>
    <div className="notes-body">
      <div className="notes-list">
        <input data-island-editor className="community-input" value={query} onChange={(event) => setQuery(event.target.value)} aria-label={t.searchNotes} placeholder={t.searchNotes} />
        <div className="community-list">
          {shown.map((item) => <button key={item.id} type="button" className="note-item" aria-pressed={id === item.id} onClick={() => setId(item.id)}>
            <strong>{item.title.trim() || t.untitled}</strong><small>{item.body.trim() || date.format(item.changed)}</small>
            {item.pinned && <CommunityIcon name="pin" size={13} />}
          </button>)}
          {!shown.length && <p className="community-status">{notes.length ? t.noMatches : t.noNotes}</p>}
        </div>
      </div>
      {note ? <div className="note-editor" key={note.id}>
        <div className="note-toolbar">
          <input data-island-editor className="note-title" maxLength={100} aria-label={t.noteTitle} placeholder={t.untitled} value={note.title}
            onChange={(event) => edit({ title: event.target.value })} />
          <button type="button" className="community-icon-button note-pin" title={note.pinned ? t.unpin : t.pin} aria-pressed={note.pinned}
            aria-label={note.pinned ? t.unpin : t.pin} onClick={() => edit({ pinned: !note.pinned })}><CommunityIcon name="pin" size={15} /></button>
          <button type="button" className="community-icon-button" aria-label={t.deleteNote} title={t.deleteNote} onClick={remove}><CommunityIcon name="close" size={15} /></button>
        </div>
        <textarea data-island-editor maxLength={12_000} aria-label={t.noteBody} placeholder={t.noteBody} value={note.body}
          onChange={(event) => edit({ body: event.target.value })} />
      </div> : <div className="note-editor note-editor--empty"><CommunityIcon name="notes" size={28} /><span>{t.pickNote}</span></div>}
    </div>
    <footer className="community-footer"><span role="status">{failed ? t.notesFailed : undo ? t.noteDeleted : ""}</span>
      {undo && <button type="button" onClick={() => { save([undo, ...notes]); setId(undo.id); setUndo(undefined); }}>{t.undo}</button>}
    </footer>
  </section>;
}
