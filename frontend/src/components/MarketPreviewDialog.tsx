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

// Every labeled photo of one dataset listing, one source folder (정상 · 밀림 …) at a time.
export function MarketPreviewDialog({ target, onClose }: { target: MarketPreviewTarget; onClose: () => void }) {
  const { id, title, meta, published } = target;
  const close = useRef<HTMLButtonElement>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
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
    void browse(id, folder, offset, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setPage(result);
      for (const image of result.images) {
        void readImage(id, image.id, controller.signal).then(blob => {
          if (controller.signal.aborted) return;
          const url = URL.createObjectURL(blob);
          created.push(url);
          setUrls(current => ({ ...current, [image.id]: url }));
        }).catch(() => { /* A missing photo keeps its placeholder. */ });
      }
    }).catch(() => { if (!controller.signal.aborted) setError("미리보기를 불러오지 못했습니다."); });
    return () => { controller.abort(); created.forEach(url => URL.revokeObjectURL(url)); };
  }, [id, published, folder, offset]);
  const show = (next: string | null, from: number) => { setFolder(next); setOffset(from); };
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
      {page && page.folders.length > 1 ? <div className="market-preview-folders" role="group" aria-label="폴더">
        {page.folders.map(item => <button className="chip" type="button" key={item.name} aria-pressed={item.name === page.folder}
          onClick={() => show(item.name, 0)}>{folderLabel(item.name)} <span className="mono">{item.count.toLocaleString("ko-KR")}</span></button>)}
      </div> : null}
      {error ? <p className="error-text" role="alert">{error}</p>
        : page && !page.total ? <p className="market-preview-none">미리볼 그림이 없습니다</p>
        : <div className="market-preview-grid" aria-busy={!page}>{page?.images.map(image => urls[image.id]
          ? <div className="preview-labeled" key={image.id}>
            <img src={urls[image.id]} alt={`${title} · ${folderLabel(page.folder)}`} />
            <PreviewLabels image={image} classes={page.classes} />
          </div> : <div key={image.id} aria-hidden="true" />)}</div>}
      {page && page.total > size ? <div className="market-preview-pager">
        <button className="btn btn-ghost btn-sm" type="button" disabled={page.offset === 0}
          onClick={() => show(page.folder, Math.max(0, page.offset - page.limit))}>이전</button>
        <span className="mono">{(page.offset + 1).toLocaleString("ko-KR")}–{(page.offset + size).toLocaleString("ko-KR")} / {page.total.toLocaleString("ko-KR")}장</span>
        <button className="btn btn-ghost btn-sm" type="button" disabled={page.offset + size >= page.total}
          onClick={() => show(page.folder, page.offset + size)}>다음</button>
      </div> : null}
    </section>
  </div>;
}
