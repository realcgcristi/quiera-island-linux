import { useEffect, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { localeOf, useLang, useT } from "../../i18n";
import { formatSize } from "../shelf/format";
import { beginFileDrag } from "../shelf/useFileDrop";
import { CommunityIcon } from "./icons";

interface Download { name: string; bytes: number; modified: number }

function DownloadRow({ file, date, run }: { file: Download; date: Intl.DateTimeFormat; run(task: Promise<unknown>): void }) {
  const messages = useT();
  const locale = localeOf(useLang());
  const t = messages.community;
  const pointer = useRef<{ id: number; x: number; y: number } | undefined>(undefined);
  const dragged = useRef(false);
  const open = (reveal: boolean) => run(invoke("downloads_open", { name: file.name, reveal }));

  return <div className="download-row">
    <button className="download-item" type="button" title={file.name}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        dragged.current = false;
        pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const from = pointer.current;
        if (!from || event.pointerId !== from.id || Math.hypot(event.clientX - from.x, event.clientY - from.y) < 6) return;
        pointer.current = undefined;
        dragged.current = true;
        event.currentTarget.releasePointerCapture(from.id);
        const done = beginFileDrag();
        const finished = new Channel<boolean>();
        finished.onmessage = (started) => {
          done();
          if (!started) run(Promise.reject(new Error("Could not start drag")));
        };
        run(invoke("downloads_drag", { name: file.name, finished }).catch((error) => { done(); throw error; }));
      }}
      onPointerUp={() => { pointer.current = undefined; }}
      onPointerCancel={() => { pointer.current = undefined; }}
      onLostPointerCapture={() => { pointer.current = undefined; }}
      onClick={(event) => { if (!dragged.current || event.detail === 0) open(false); }}>
      <span className="download-icon"><CommunityIcon name="file" size={20} /></span>
      <span className="download-copy"><strong>{file.name}</strong><small>{formatSize(file.bytes, locale, messages.sizeUnits)}</small></span>
      {file.modified > 0 && <time dateTime={new Date(file.modified).toISOString()}>{date.format(file.modified)}</time>}
      <span className="download-grip"><CommunityIcon name="grip" size={15} /></span>
    </button>
    <button type="button" className="community-icon-button download-reveal" aria-label={t.reveal(file.name)} title={t.reveal(file.name)} onClick={() => open(true)}>
      <CommunityIcon name="folder" size={15} />
    </button>
  </div>;
}

export function Downloads() {
  const t = useT().community;
  const locale = localeOf(useLang());
  const [files, setFiles] = useState<Download[]>();
  const [failed, setFailed] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    let running = false;
    const scan = async () => {
      if (running) return;
      running = true;
      try {
        const next = await invoke<Download[]>("downloads_list");
        if (active) {
          setFailed(false);
          setFiles((previous) => previous?.length === next.length && previous.every((row, i) =>
            row.name === next[i].name && row.modified === next[i].modified && row.bytes === next[i].bytes) ? previous : next);
        }
      } catch {
        if (active) setFailed(true);
      } finally {
        running = false;
      }
    };
    void scan();
    const timer = setInterval(scan, 3500);
    return () => { active = false; clearInterval(timer); };
  }, [refresh]);
  const run = (task: Promise<unknown>) => { setActionFailed(false); void task.catch(() => setActionFailed(true)); };
  const date = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return <section className="community downloads-panel">
    <header className="community-head"><h2>{t.downloads}</h2><div className="community-actions">
      <button type="button" className="community-icon-button" title={t.refresh} aria-label={t.refresh} onClick={() => setRefresh(refresh + 1)}><CommunityIcon name="refresh" size={15} /></button>
      <button type="button" className="community-button" onClick={() => run(invoke("downloads_open", { name: null, reveal: false }))}>
        <CommunityIcon name="folder" size={15} />{t.openFolder}
      </button>
    </div></header>
    <div className="download-list community-list">
      {files?.map((file) => <DownloadRow key={file.name} file={file} date={date} run={run} />)}
      {!files?.length && <p className="community-status" role="status">{failed ? t.downloadsFailed : files ? t.noDownloads : t.loading}</p>}
    </div>
    <span className="community-footer" role="status">{actionFailed ? t.fileFailed : failed && files?.length ? t.downloadsFailed : files?.length ? t.dragFiles : ""}</span>
  </section>;
}
