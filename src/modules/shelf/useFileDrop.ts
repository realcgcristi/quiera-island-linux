import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useEffect } from "react";
import { LINUX } from "../../ipc/capabilities";
import { sendDroppedFiles } from "../../ipc/shelf";
import type { IslandController } from "../../machine/controller";

/** how long the files may go unreported before they count as gone. */
const LEAVE_MS = 150;

let outgoing: symbol | null = null;

export function beginFileDrag(): () => void {
  const token = Symbol();
  outgoing = token;
  const expire = setTimeout(() => { if (outgoing === token) outgoing = null; }, 60_000);
  return () => {
    clearTimeout(expire);
    setTimeout(() => { if (outgoing === token) outgoing = null; }, LEAVE_MS);
  };
}

const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files") ?? false;

/**
 * files dragged from another app over the island. the page takes the drop
 * itself (see `file_drop.rs` for why) and passes the files to the backend.
 * any other drop (a link, some text) is refused, so it cannot navigate the
 * island away.
 */
export function useFileDrop(controller: IslandController): void {
  useEffect(() => {
    // dragleave also fires when moving from one element to the next, and
    // the island's content changes under the cursor as it opens: the files
    // have left only when nothing reports them back shortly after.
    let inside = false;
    let leaving: ReturnType<typeof setTimeout> | undefined;
    const still = () => {
      clearTimeout(leaving);
      if (!inside) {
        inside = true;
        controller.dragEnter();
      }
    };
    const enter = (e: DragEvent) => {
      e.preventDefault();
      if (!outgoing && hasFiles(e)) still();
    };
    const over = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = !outgoing && hasFiles(e) ? "copy" : "none";
      if (!outgoing && hasFiles(e)) still();
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e) || !inside) return;
      clearTimeout(leaving);
      leaving = setTimeout(() => {
        inside = false;
        controller.dragLeave();
      }, LEAVE_MS);
    };
    const drop = (e: DragEvent) => {
      e.preventDefault();
      clearTimeout(leaving);
      inside = false;
      if (outgoing || !hasFiles(e) || !e.dataTransfer) return;
      sendDroppedFiles(e.dataTransfer.files);
      controller.dragDrop();
    };
    let disposed = false;
    let unlisten: (() => void) | undefined;
    if (LINUX && "__TAURI_INTERNALS__" in window) {
      getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (outgoing) return;
        if (payload.type === "enter" || payload.type === "over") still();
        if (payload.type === "drop" || payload.type === "leave") {
          clearTimeout(leaving);
          inside = false;
          if (payload.type === "drop") controller.dragDrop();
          else controller.dragLeave();
        }
      }).then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      }).catch(() => {});
    }
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      disposed = true;
      unlisten?.();
      clearTimeout(leaving);
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, [controller]);
}
