import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import {
  getAdminMarketBrowse,
  getAdminMarketImage,
  getMarketBrowse,
  getMarketImage,
  type MarketBrowsePage,
} from "../api/client";
import { Icon } from "./Icon";
import { PreviewLabels } from "./PreviewLabels";

export interface MarketPreviewTarget {
  id: number;
  title: string;
  meta: string;
  /** Published listings use the public preview; drafts (admins only) use the admin one. */
  published: boolean;
}

const folderLabel = (name: string) => name.replace(/^\[\d+\]_/, "") || "전체";

// The labeled preview photos of one dataset listing: the first twelve of each source folder (정상 · 밀림 …).
export function MarketPreviewDialog({ target, onClose }: { target: MarketPreviewTarget; onClose: () => void }) {
  const { id, title, meta, published } = target;
  const close = useRef<HTMLButtonElement>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const [folders, setFolders] = useState<MarketBrowsePage["folders"]>([]);
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState<MarketBrowsePage | null>(null);
  const [urls, setUrls] = useState<Record<number, string>>({});
  const [error, setError] = useState("");
  useEffect(() => { close.current?.focus(); }, []);
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); onClose(); } };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);
  useEffect(() => {
    const controller = new AbortController();
    const created: string[] = [];
    const browse = published ? getMarketBrowse : getAdminMarketBrowse;
    const readImage = published ? getMarketImage : getAdminMarketImage;
    setError("");
    setUrls({});
    setPage(null);
    void browse(id, folder, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setFolders(result.folders);
      setPage(result);
      const images = result.images.values();
      const loadNext = async () => {
        for (const image of images) {
          if (controller.signal.aborted) return;
          try {
            const blob = await readImage(id, image.id, controller.signal);
            if (controller.signal.aborted) return;
            const url = URL.createObjectURL(blob);
            created.push(url);
            setUrls(current => ({ ...current, [image.id]: url }));
          } catch { /* A missing photo keeps its placeholder. */ }
        }
      };
      for (let i = 0; i < Math.min(4, result.images.length); i++) void loadNext();
    }).catch(() => { if (!controller.signal.aborted) setError("미리보기를 불러오지 못했습니다."); });
    return () => { controller.abort(); created.forEach(url => URL.revokeObjectURL(url)); };
  }, [id, published, folder, attempt]);
  const trapTab = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Tab") return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    const edge = event.shiftKey ? buttons[0] : buttons.at(-1);
    if (document.activeElement === edge) { event.preventDefault(); (event.shiftKey ? buttons.at(-1) : buttons[0])?.focus(); }
  };
  const size = page?.images.length ?? 0;
  return <div className="dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="dialog market-preview-dialog" role="dialog" aria-modal="true" aria-labelledby="market-preview-title" onKeyDown={trapTab}>
      <button ref={close} className="btn btn-ghost btn-sm dialog-close" type="button" aria-label="닫기" onClick={onClose}><Icon name="x" size={16} /></button>
      <h2 className="dialog-title" id="market-preview-title">{title}</h2>
      <p className="market-preview-meta">{meta}</p>
      {folders.length > 1 ? <div className="market-preview-folders" role="group" aria-label="폴더">
        {folders.map(item => <button className="chip" type="button" key={item.name} aria-pressed={item.name === (folder ?? page?.folder)}
          onClick={() => {
            if (item.name === (folder ?? page?.folder)) return;
            setPage(null);
            setFolder(item.name);
          }}>{folderLabel(item.name)} <span className="mono">{item.count.toLocaleString("ko-KR")}</span></button>)}
      </div> : null}
      {error ? <p className="error-text" role="alert">{error} <button className="btn btn-ghost btn-sm" type="button"
        onClick={() => setAttempt(current => current + 1)}>다시 시도</button></p>
        : page && !page.total ? <p className="market-preview-none">미리볼 그림이 없습니다</p>
        : <div className="market-preview-grid" aria-busy={!page}>{page?.images.map(image => urls[image.id]
          ? <div className="preview-labeled" key={image.id}>
            <img src={urls[image.id]} alt={`${title} · ${folderLabel(page.folder)}`} />
            <PreviewLabels image={image} classes={page.classes} />
          </div> : <div key={image.id} aria-hidden="true" />)}</div>}
      {page && page.total > size ? <p className="market-preview-note">{page.total.toLocaleString("ko-KR")}장 중 {size}장 미리보기</p> : null}
    </section>
  </div>;
}
